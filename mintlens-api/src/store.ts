import type { Env } from './env.ts'

/** A small JSON record stored next to a value (Cloudflare KV metadata, at most 1 KB). */
export type StoreMetadata = Record<string, unknown>

/** Tiny key-value surface: Cloudflare KV in production, an in-memory map for local development and tests. */
export interface Store {
  kind: 'kv' | 'memory'
  get(key: string): Promise<string | null>
  /** The value with its metadata, for the price of one read. */
  getWithMetadata<M extends StoreMetadata = StoreMetadata>(key: string): Promise<{ value: string | null; metadata: M | null }>
  put(key: string, value: string, ttlSeconds?: number, metadata?: StoreMetadata): Promise<void>
  delete(key: string): Promise<void>
  list(prefix: string, limit?: number): Promise<string[]>
  /** Key names with their metadata: one list operation per 1,000 keys, no value reads. */
  listWithMetadata<M extends StoreMetadata = StoreMetadata>(prefix: string, limit?: number): Promise<Array<{ name: string; metadata: M | null }>>
}

interface MemoryEntry {
  value: string
  expires: number | null
  metadata: StoreMetadata | null
}

const memory = new Map<string, MemoryEntry>()

function live(key: string): MemoryEntry | null {
  const hit = memory.get(key)
  if (!hit) return null
  if (hit.expires !== null && hit.expires <= Date.now()) {
    memory.delete(key)
    return null
  }
  return hit
}

/** Every write the in-memory store took, for tests that hold the KV write budget to account. */
let memoryWrites = 0

const memoryStore: Store = {
  kind: 'memory',
  async get(key) {
    return live(key)?.value ?? null
  },
  async getWithMetadata<M extends StoreMetadata>(key: string) {
    const hit = live(key)
    return { value: hit?.value ?? null, metadata: (hit?.metadata ?? null) as M | null }
  },
  async put(key, value, ttlSeconds, metadata) {
    memoryWrites++
    memory.set(key, { value, expires: ttlSeconds ? Date.now() + ttlSeconds * 1000 : null, metadata: metadata ? structuredClone(metadata) : null })
  },
  async delete(key) {
    memoryWrites++
    memory.delete(key)
  },
  async list(prefix, limit = 1000) {
    return (await memoryStore.listWithMetadata(prefix, limit)).map((entry) => entry.name)
  },
  async listWithMetadata<M extends StoreMetadata>(prefix: string, limit = 1000) {
    const now = Date.now()
    const out: Array<{ name: string; metadata: M | null }> = []
    for (const [key, entry] of memory) {
      if (!key.startsWith(prefix)) continue
      if (entry.expires !== null && entry.expires <= now) continue
      out.push({ name: key, metadata: (entry.metadata ?? null) as M | null })
      if (out.length >= limit) break
    }
    return out
  },
}

export function getStore(env: Env): Store {
  const kv = env.ALERTS_KV
  if (!kv) return memoryStore
  const listPage = async <M>(prefix: string, limit: number) => {
    const out: Array<{ name: string; metadata: M | null }> = []
    let cursor: string | undefined
    do {
      const page = await kv.list<M>({ prefix, cursor, limit: Math.min(1000, limit - out.length) })
      for (const key of page.keys) out.push({ name: key.name, metadata: key.metadata ?? null })
      cursor = page.list_complete === false ? page.cursor : undefined
    } while (cursor && out.length < limit)
    return out
  }
  return {
    kind: 'kv',
    get: (key) => kv.get(key),
    async getWithMetadata<M extends StoreMetadata>(key: string) {
      const result = await kv.getWithMetadata<M>(key)
      return { value: result.value, metadata: result.metadata ?? null }
    },
    // Cloudflare KV rejects TTLs under 60 seconds. A put replaces the metadata too, so callers pass it every time.
    put: (key, value, ttlSeconds, metadata) =>
      kv.put(key, value, ttlSeconds || metadata ? { ...(ttlSeconds ? { expirationTtl: Math.max(60, Math.floor(ttlSeconds)) } : {}), ...(metadata ? { metadata } : {}) } : undefined),
    delete: (key) => kv.delete(key),
    async list(prefix, limit = 1000) {
      return (await listPage(prefix, limit)).map((entry) => entry.name)
    },
    listWithMetadata: <M extends StoreMetadata>(prefix: string, limit = 1000) => listPage<M>(prefix, limit),
  }
}

export async function getJson<T>(store: Store, key: string, fallback: T): Promise<T> {
  const raw = await store.get(key)
  if (raw === null) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function resetMemoryStoreForTests(): void {
  memory.clear()
  memoryWrites = 0
}

export function memoryStoreWritesForTests(): number {
  return memoryWrites
}
