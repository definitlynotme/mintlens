import type { Env } from './env.ts'

/** Tiny key-value surface: Cloudflare KV in production, an in-memory map for local development and tests. */
export interface Store {
  kind: 'kv' | 'memory'
  get(key: string): Promise<string | null>
  put(key: string, value: string, ttlSeconds?: number): Promise<void>
  delete(key: string): Promise<void>
  list(prefix: string, limit?: number): Promise<string[]>
}

interface MemoryEntry {
  value: string
  expires: number | null
}

const memory = new Map<string, MemoryEntry>()

const memoryStore: Store = {
  kind: 'memory',
  async get(key) {
    const hit = memory.get(key)
    if (!hit) return null
    if (hit.expires !== null && hit.expires <= Date.now()) {
      memory.delete(key)
      return null
    }
    return hit.value
  },
  async put(key, value, ttlSeconds) {
    memory.set(key, { value, expires: ttlSeconds ? Date.now() + ttlSeconds * 1000 : null })
  },
  async delete(key) {
    memory.delete(key)
  },
  async list(prefix, limit = 1000) {
    const now = Date.now()
    const out: string[] = []
    for (const [key, entry] of memory) {
      if (!key.startsWith(prefix)) continue
      if (entry.expires !== null && entry.expires <= now) continue
      out.push(key)
      if (out.length >= limit) break
    }
    return out
  },
}

export function getStore(env: Env): Store {
  const kv = env.ALERTS_KV
  if (!kv) return memoryStore
  return {
    kind: 'kv',
    get: (key) => kv.get(key),
    // Cloudflare KV rejects TTLs under 60 seconds.
    put: (key, value, ttlSeconds) => kv.put(key, value, ttlSeconds ? { expirationTtl: Math.max(60, Math.floor(ttlSeconds)) } : undefined),
    delete: (key) => kv.delete(key),
    async list(prefix, limit = 1000) {
      const out: string[] = []
      let cursor: string | undefined
      do {
        const page = await kv.list({ prefix, cursor, limit: Math.min(1000, limit - out.length) })
        for (const key of page.keys) out.push(key.name)
        cursor = page.list_complete === false ? page.cursor : undefined
      } while (cursor && out.length < limit)
      return out
    },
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
}
