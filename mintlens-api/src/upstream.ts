import type { DataTier, SourceState } from './contract.ts'
import type { Env } from './env.ts'

export type FetchLike = typeof fetch

const PRO_BASE = 'https://pro-api.coingecko.com/api/v3'
const PUBLIC_BASE = 'https://api.coingecko.com/api/v3'
/** GeckoTerminal's public API serves the same on-chain schema; used only for keyless local development. */
const GT_PUBLIC_BASE = 'https://api.geckoterminal.com/api/v2'

export type UpstreamFailState = Exclude<SourceState, 'ok' | 'skipped'>

export type UpstreamResult<T> =
  /** `stale` is set when the upstream call failed and an expired cached copy was served instead. */
  | { ok: true; data: T; cached: boolean; stale?: boolean }
  | { ok: false; state: UpstreamFailState; status: number }

export interface GetOptions {
  query?: Record<string, string | number | boolean | undefined | null>
  /** Seconds the response may be served from cache. */
  ttl: number
  /** Endpoint needs CoinGecko Analyst plan or above — skipped without spending rate limit otherwise. */
  analystOnly?: boolean
  timeoutMs?: number
}

interface CacheEntry {
  body: string
  freshUntil: number
  staleUntil: number
}

interface CacheHit {
  body: string
  fresh: boolean
}

const MEMORY_CACHE_MAX = 600
/** How long an expired response may still be served when CoinGecko is rate limiting or unreachable. */
const STALE_WINDOW_SECONDS = 900
const memoryCache = new Map<string, CacheEntry>()
/**
 * Calls in progress, shared by everyone asking for the same thing. A call older than INFLIGHT_MAX_MS is
 * no longer waited for: on Workers a request that has ended can leave a promise behind that never settles.
 */
const inflight = new Map<string, { work: Promise<UpstreamResult<unknown>>; started: number }>()
const INFLIGHT_MAX_MS = 25_000

/** Per-isolate memory of "this key is a Demo key" / "keyless CoinGecko is refusing us" / "CoinGecko said slow down". */
const learned = {
  keyIsDemo: null as boolean | null,
  keylessBlockedUntil: 0,
  cooldownUntil: 0,
}

/** After a 429, requests that have a cached copy are answered from it for this long instead of asking again. */
const RATE_LIMIT_COOLDOWN_MS = 15_000
/** "No such token" / "not tracked" answers are remembered this long, so repeated scans of junk cost nothing. */
const NEGATIVE_TTL_MS = 60_000
const NEGATIVE_MAX = 1000
const negative = new Map<string, { state: UpstreamFailState; status: number; until: number }>()

/**
 * Per-isolate token bucket in front of CoinGecko (the Analyst plan allows 500 calls a minute per key, shared by
 * every isolate). A call waits up to BUCKET_MAX_WAIT_MS for a token; past that it is answered from cache or
 * reported as rate limited, without spending upstream quota.
 */
const ANALYST_CALLS_PER_MINUTE = 250
const BUCKET_MAX_WAIT_MS = 1500
const bucket = { tokens: Number.NaN, updated: 0 }

export function resetUpstreamStateForTests(): void {
  memoryCache.clear()
  inflight.clear()
  negative.clear()
  learned.keyIsDemo = null
  learned.keylessBlockedUntil = 0
  learned.cooldownUntil = 0
  bucket.tokens = Number.NaN
  bucket.updated = 0
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function memoryGet(key: string): CacheHit | null {
  const hit = memoryCache.get(key)
  if (!hit) return null
  const now = Date.now()
  if (hit.staleUntil <= now) {
    memoryCache.delete(key)
    return null
  }
  return { body: hit.body, fresh: hit.freshUntil > now }
}

function memoryPut(key: string, body: string, ttl: number): void {
  if (ttl <= 0) return
  if (memoryCache.size >= MEMORY_CACHE_MAX && !memoryCache.has(key)) {
    const oldest = memoryCache.keys().next().value
    if (oldest !== undefined) memoryCache.delete(oldest)
  }
  const now = Date.now()
  memoryCache.set(key, { body, freshUntil: now + ttl * 1000, staleUntil: now + (ttl + STALE_WINDOW_SECONDS) * 1000 })
}

function edgeCache(): Cache | null {
  try {
    const c = (globalThis as { caches?: { default?: Cache } }).caches
    return c?.default ?? null
  } catch {
    return null
  }
}

function edgeKey(key: string): Request {
  return new Request(`https://cache.mintlens.invalid/${encodeURIComponent(key)}`)
}

async function edgeGet(key: string): Promise<CacheHit | null> {
  const cache = edgeCache()
  if (!cache) return null
  try {
    const res = await cache.match(edgeKey(key))
    if (!res) return null
    const freshUntil = Number(res.headers.get('X-Fresh-Until') ?? 0)
    return { body: await res.text(), fresh: freshUntil > Date.now() }
  } catch {
    return null
  }
}

async function edgePut(key: string, body: string, ttl: number): Promise<void> {
  const cache = edgeCache()
  if (!cache || ttl <= 0) return
  try {
    await cache.put(
      edgeKey(key),
      new Response(body, {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': `public, max-age=${Math.floor(ttl) + STALE_WINDOW_SECONDS}`,
          'X-Fresh-Until': String(Date.now() + ttl * 1000),
        },
      }),
    )
  } catch {
    // The edge cache is an optimisation; never fail a request over it.
  }
}

function cacheKeyOf(path: string, query: GetOptions['query']): string {
  const parts = Object.entries(query ?? {})
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${String(v)}`)
    .sort()
  return `${path}?${parts.join('&')}`
}

function classifyFailure(status: number, body: string): UpstreamFailState {
  let code: number | null = null
  let message = ''
  try {
    const parsed = JSON.parse(body) as { status?: { error_code?: number; error_message?: string }; error?: string }
    code = parsed?.status?.error_code ?? null
    message = String(parsed?.status?.error_message ?? parsed?.error ?? '')
  } catch {
    message = body.slice(0, 200)
  }
  if (status === 429 || /rate limit/i.test(message)) return 'rate_limited'
  if (code === 10005 || code === 10006 || /exclusive|subscriber|not allowed for this endpoint|upgrade|your plan/i.test(message)) {
    return 'plan_restricted'
  }
  if (status === 404) return 'not_found'
  if (/not tracked/i.test(message)) return 'not_tracked'
  return 'unavailable'
}

function wrongKeyType(body: string): 'use_demo' | 'use_pro' | null {
  try {
    const code = (JSON.parse(body) as { status?: { error_code?: number } })?.status?.error_code
    // 10011: a Demo key was sent to the Pro root URL. 10010: a Pro key was sent to the public root URL.
    if (code === 10011) return 'use_demo'
    if (code === 10010) return 'use_pro'
  } catch {
    // not JSON
  }
  return null
}

export class CoinGeckoClient {
  private readonly apiKey: string | null
  private readonly baseOverride: string | null
  private readonly declaredTier: string
  private readonly allowPublicFallback: boolean
  private readonly configuredRate: number | null
  private readonly fetchFn: FetchLike
  private readonly keepAlive: (work: Promise<unknown>) => void

  /**
   * `keepAlive` is the runtime's `waitUntil`. Every upstream call is registered with it, so a call that
   * outlives the response it was started for (a slow optional source) still finishes and fills the cache.
   */
  constructor(env: Env, fetchFn?: FetchLike, keepAlive?: (work: Promise<unknown>) => void) {
    this.apiKey = env.COINGECKO_API_KEY?.trim() || null
    this.baseOverride = env.COINGECKO_BASE_URL?.trim().replace(/\/+$/, '') || null
    this.declaredTier = (env.COINGECKO_API_TIER || '').trim().toLowerCase()
    this.allowPublicFallback = (env.ALLOW_PUBLIC_FALLBACK ?? 'true').toLowerCase() !== 'false'
    const rate = Number(env.COINGECKO_RATE_PER_MIN)
    this.configuredRate = Number.isFinite(rate) && rate > 0 ? rate : null
    this.fetchFn = fetchFn ?? fetch
    this.keepAlive = keepAlive ?? (() => undefined)
  }

  private usesDemoKey(): boolean {
    if (!this.apiKey) return false
    if (learned.keyIsDemo !== null) return learned.keyIsDemo
    if (this.declaredTier === 'demo') return true
    if (this.baseOverride) return !this.baseOverride.includes('pro-api.')
    return false
  }

  get tier(): DataTier {
    if (!this.apiKey) return 'keyless'
    return this.usesDemoKey() ? 'demo' : 'analyst'
  }

  private baseUrl(): string {
    if (!this.apiKey) return this.baseOverride ?? PUBLIC_BASE
    if (learned.keyIsDemo === true) return PUBLIC_BASE
    if (learned.keyIsDemo === false) return PRO_BASE
    return this.baseOverride ?? (this.usesDemoKey() ? PUBLIC_BASE : PRO_BASE)
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'mintlens-api/1.0' }
    if (this.apiKey) headers[this.usesDemoKey() ? 'x-cg-demo-api-key' : 'x-cg-pro-api-key'] = this.apiKey
    return headers
  }

  private buildUrl(base: string, path: string, query: GetOptions['query']): string {
    const url = new URL(`${base}${path.startsWith('/') ? path : `/${path}`}`)
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v))
    }
    return url.toString()
  }

  /** Calls per minute this isolate allows itself: the Analyst default, any tier when COINGECKO_RATE_PER_MIN is set. */
  private ratePerMinute(): number | null {
    return this.configuredRate ?? (this.tier === 'analyst' ? ANALYST_CALLS_PER_MINUTE : null)
  }

  /** Takes a token from the bucket, waiting briefly if needed. False when the wait would be too long. */
  private async takeToken(): Promise<boolean> {
    const perMinute = this.ratePerMinute()
    if (perMinute === null) return true
    const capacity = Math.max(5, perMinute / 4)
    const now = Date.now()
    if (!Number.isFinite(bucket.tokens)) {
      bucket.tokens = capacity
      bucket.updated = now
    }
    bucket.tokens = Math.min(capacity, bucket.tokens + (Math.max(0, now - bucket.updated) * perMinute) / 60_000)
    bucket.updated = now
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1
      return true
    }
    const waitMs = ((1 - bucket.tokens) * 60_000) / perMinute
    if (waitMs > BUCKET_MAX_WAIT_MS) return false
    bucket.tokens -= 1
    await sleep(waitMs)
    return true
  }

  private async rawFetch(url: string, headers: Record<string, string>, timeoutMs: number): Promise<{ status: number; body: string }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      // Under Node (tests, local dev) a pending timeout must not keep the process alive by itself.
      ;(timer as { unref?: () => void }).unref?.()
      try {
        const res = await this.fetchFn(url, { method: 'GET', headers, signal: controller.signal })
        const body = await res.text()
        if (res.status >= 500 && attempt === 0) continue
        return { status: res.status, body }
      } catch {
        // Timeout or network error: tried once more, then reported as unavailable.
      } finally {
        clearTimeout(timer)
      }
    }
    return { status: 0, body: '' }
  }

  async get<T = Record<string, any>>(path: string, opts: GetOptions): Promise<UpstreamResult<T>> {
    if (opts.analystOnly && this.tier !== 'analyst') {
      return { ok: false, state: 'plan_restricted', status: 0 }
    }

    // The cache key never contains the API key, only the logical request.
    const cacheKey = cacheKeyOf(path, opts.query)
    const fromMemory = memoryGet(cacheKey)
    if (fromMemory?.fresh) return { ok: true, data: JSON.parse(fromMemory.body) as T, cached: true }
    const miss = negative.get(cacheKey)
    if (miss && miss.until > Date.now()) return { ok: false, state: miss.state, status: miss.status }

    const pending = inflight.get(cacheKey)
    if (pending && Date.now() - pending.started < INFLIGHT_MAX_MS) return pending.work as Promise<UpstreamResult<T>>

    const work: Promise<UpstreamResult<T>> = this.load<T>(path, opts, cacheKey, fromMemory?.body ?? null).finally(() => {
      if (inflight.get(cacheKey)?.work === work) inflight.delete(cacheKey)
    })
    inflight.set(cacheKey, { work: work as Promise<UpstreamResult<unknown>>, started: Date.now() })
    this.keepAlive(work)
    return work
  }

  /**
   * The last answer to this request, fresh or not, while it is still inside the stale window.
   * Lets a caller that cannot wait for a slow endpoint fall back on what it said a few minutes ago.
   */
  async cached<T = Record<string, any>>(path: string, query?: GetOptions['query']): Promise<T | null> {
    const cacheKey = cacheKeyOf(path, query)
    const hit = memoryGet(cacheKey) ?? (await edgeGet(cacheKey))
    if (!hit) return null
    try {
      return JSON.parse(hit.body) as T
    } catch {
      return null
    }
  }

  private async load<T>(path: string, opts: GetOptions, cacheKey: string, staleMemory: string | null): Promise<UpstreamResult<T>> {
    const fromEdge = await edgeGet(cacheKey)
    if (fromEdge?.fresh) {
      memoryPut(cacheKey, fromEdge.body, Math.min(opts.ttl, 30))
      return { ok: true, data: JSON.parse(fromEdge.body) as T, cached: true }
    }
    // Served only if the live call fails for a transient reason (rate limit, timeout, 5xx).
    const staleBody = staleMemory ?? fromEdge?.body ?? null
    const serveStale = (): UpstreamResult<T> | null => {
      if (staleBody === null) return null
      try {
        return { ok: true, data: JSON.parse(staleBody) as T, cached: true, stale: true }
      } catch {
        return null
      }
    }

    // CoinGecko said "slow down" a moment ago: what is already cached is served instead of asking again.
    if (learned.cooldownUntil > Date.now()) {
      const stale = serveStale()
      if (stale) return stale
    }
    if (!(await this.takeToken())) return serveStale() ?? { ok: false, state: 'rate_limited', status: 0 }

    const timeoutMs = opts.timeoutMs ?? 9000
    const isOnchain = path.startsWith('/onchain/')
    const keylessOnchainFallback = !this.apiKey && this.allowPublicFallback && isOnchain && !this.baseOverride

    let outcome: { status: number; body: string } | null = null
    const skipKeylessCg = keylessOnchainFallback && learned.keylessBlockedUntil > Date.now()

    if (!skipKeylessCg) {
      outcome = await this.rawFetch(this.buildUrl(this.baseUrl(), path, opts.query), this.headers(), timeoutMs)

      const swap = this.apiKey ? wrongKeyType(outcome.body) : null
      if (swap) {
        learned.keyIsDemo = swap === 'use_demo'
        if (opts.analystOnly && learned.keyIsDemo) return { ok: false, state: 'plan_restricted', status: outcome.status }
        outcome = await this.rawFetch(this.buildUrl(this.baseUrl(), path, opts.query), this.headers(), timeoutMs)
      }
    }

    if (keylessOnchainFallback && (outcome === null || outcome.status !== 200)) {
      if (outcome && (outcome.status === 401 || outcome.status === 429 || outcome.status === 0)) {
        learned.keylessBlockedUntil = Date.now() + 60_000
      }
      const gtPath = path.replace(/^\/onchain/, '')
      outcome = await this.rawFetch(this.buildUrl(GT_PUBLIC_BASE, gtPath, opts.query), { Accept: 'application/json' }, timeoutMs)
    }

    if (!outcome || outcome.status === 0) return serveStale() ?? { ok: false, state: 'unavailable', status: 0 }
    if (outcome.status !== 200) {
      // Upstream bodies are classified and dropped — they are never forwarded to clients.
      const state = classifyFailure(outcome.status, outcome.body)
      if (state === 'rate_limited') learned.cooldownUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS
      if (state === 'not_found' || state === 'not_tracked') {
        if (negative.size >= NEGATIVE_MAX) negative.clear()
        negative.set(cacheKey, { state, status: outcome.status, until: Date.now() + NEGATIVE_TTL_MS })
      }
      const transient = state === 'rate_limited' || state === 'unavailable'
      return (transient ? serveStale() : null) ?? { ok: false, state, status: outcome.status }
    }

    let data: T
    try {
      data = JSON.parse(outcome.body) as T
    } catch {
      return serveStale() ?? { ok: false, state: 'unavailable', status: outcome.status }
    }
    memoryPut(cacheKey, outcome.body, opts.ttl)
    await edgePut(cacheKey, outcome.body, opts.ttl)
    return { ok: true, data, cached: false }
  }
}

export function stateOf(result: UpstreamResult<unknown>): SourceState {
  return result.ok ? 'ok' : result.state
}
