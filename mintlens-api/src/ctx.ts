import type { Env } from './env.ts'
import { CoinGeckoClient, type FetchLike } from './upstream.ts'

/** Per-request context shared by every handler. */
export interface Ctx {
  env: Env
  cg: CoinGeckoClient
  fetchFn: FetchLike
  /** Keeps background work alive after the response is sent (no-op outside Workers). */
  waitUntil(work: Promise<unknown>): void
  /** How long optional data sources may take before the response goes out without them. */
  sourceTimeoutMs: number
}

export function createCtx(env: Env, fetchFn?: FetchLike, waitUntil?: (work: Promise<unknown>) => void): Ctx {
  const fn: FetchLike = fetchFn ?? ((input, init) => fetch(input, init))
  const configured = Number(env.SOURCE_TIMEOUT_MS)
  const keepAlive = waitUntil ?? ((work: Promise<unknown>) => void work.catch(() => undefined))
  return {
    env,
    cg: new CoinGeckoClient(env, fn, keepAlive),
    fetchFn: fn,
    waitUntil: keepAlive,
    sourceTimeoutMs: Number.isFinite(configured) && configured >= 500 ? configured : 4500,
  }
}

interface MemoEntry {
  value: unknown
  expires: number
}

/**
 * In-flight work is shared between requests. On Workers a request that has already answered can leave
 * a promise behind that never settles, so shared work older than this is abandoned rather than awaited.
 */
export const INFLIGHT_MAX_MS = 25_000

const memoStore = new Map<string, MemoEntry>()
const memoInflight = new Map<string, { work: Promise<unknown>; started: number }>()

/** Small per-isolate memo for non-CoinGecko work (RPC reads, composed responses). */
export async function memo<T>(key: string, ttlMs: number, load: () => Promise<T>, keep: (value: T) => boolean = () => true): Promise<T> {
  const hit = memoStore.get(key)
  if (hit && hit.expires > Date.now()) return hit.value as T
  const pending = memoInflight.get(key)
  if (pending && Date.now() - pending.started < INFLIGHT_MAX_MS) return pending.work as Promise<T>
  const work: Promise<T> = (async () => {
    const value = await load()
    if (keep(value)) {
      if (memoStore.size >= 500) {
        const oldest = memoStore.keys().next().value
        if (oldest !== undefined) memoStore.delete(oldest)
      }
      memoStore.set(key, { value, expires: Date.now() + ttlMs })
    }
    return value
  })().finally(() => {
    if (memoInflight.get(key)?.work === work) memoInflight.delete(key)
  })
  memoInflight.set(key, { work, started: Date.now() })
  return work
}

/** Reads a memoised value without loading it. */
export function recall<T>(key: string): T | undefined {
  const hit = memoStore.get(key)
  return hit && hit.expires > Date.now() ? (hit.value as T) : undefined
}

/** Stores a value another code path can `recall` for a while. */
export function remember(key: string, value: unknown, ttlMs: number): void {
  if (ttlMs <= 0) return
  memoStore.delete(key)
  if (memoStore.size >= 500) {
    const oldest = memoStore.keys().next().value
    if (oldest !== undefined) memoStore.delete(oldest)
  }
  memoStore.set(key, { value, expires: Date.now() + ttlMs })
}

export function resetMemoForTests(): void {
  memoStore.clear()
  memoInflight.clear()
}
