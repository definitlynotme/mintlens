import { whenForeground } from '@/lib/app-state'
import { apiBase } from '@/lib/config'
import { forgetToken } from '@/lib/storage'

import type {
  AlertCheckResponse,
  AlertType,
  AlertsResponse,
  AuthNonceResponse,
  AuthSessionResponse,
  ChartRange,
  HealthResponse,
  OhlcvResponse,
  RadarResponse,
  ResolvePostResponse,
  RwaDetailResponse,
  SearchResponse,
  SeekerProfileResponse,
  StampPrepareResponse,
  StampSubmitResponse,
  SwapBuildResponse,
  SwapQuoteResponse,
  TrackCard,
  WalletAuditResponse,
  XRayExtraResponse,
  XRayResponse,
} from './contract'

export class ApiError extends Error {
  readonly status: number
  readonly code: string | null
  /** A 404 from the X-Ray for a pool address names the token that pool trades. */
  readonly pool: { mint: string; symbol: string } | null

  constructor(
    status: number,
    message: string,
    code: string | null = null,
    pool: { mint: string; symbol: string } | null = null,
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.pool = pool
  }

  get isNotFound(): boolean {
    return this.status === 404
  }

  get isUnauthorized(): boolean {
    return this.status === 401
  }

  /** Worth retrying automatically (rate limit, upstream hiccup, flaky network). */
  get isTransient(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  body?: unknown
  token?: string | null
  timeoutMs?: number
  signal?: AbortSignal
  /**
   * Sending the request twice does no harm, so it may be sent again when no response came back.
   * True for every GET; writes opt in only when the API makes a repeat harmless.
   */
  resend?: boolean
}

/**
 * Pauses before resending a request that got no response at all. A wallet round trip leaves the
 * app in the background long enough for Android to destroy its open sockets, so the first request
 * afterwards often dies on a dead or half-open connection; the next one opens a fresh connection.
 * React Native reports every such failure as the same "Network request failed", so there is no way
 * to tell a request that never left the phone from one whose answer was lost: only requests that
 * are harmless to repeat are resent.
 */
const RESEND_DELAYS_MS = [400, 1200]
/** No resend starts this long after the first try, so the total wait stays bounded. */
const RESEND_WINDOW_MS = 8_000

/** Waits `ms`, or less when `signal` aborts first. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal?.addEventListener('abort', finish)
  })
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const resendable = options.resend ?? (options.method ?? 'GET') === 'GET'
  const startedAt = Date.now()
  for (let attempt = 0; ; attempt += 1) {
    // After a wallet round trip Android has not resumed the app yet, and background apps have no network.
    await whenForeground()
    try {
      return await send<T>(path, options)
    } catch (error) {
      // A response (any status), a timeout and a caller's abort are final; only "no response at all" is resent.
      const noResponse = error instanceof ApiError && error.code === 'network'
      if (
        !noResponse ||
        !resendable ||
        attempt >= RESEND_DELAYS_MS.length ||
        Date.now() - startedAt > RESEND_WINDOW_MS ||
        options.signal?.aborted
      ) {
        throw error
      }
      await pause(RESEND_DELAYS_MS[attempt], options.signal)
      if (options.signal?.aborted) throw error
    }
  }
}

/** Words for a failed response whose body did not say what went wrong (a proxy error page, say). */
function statusMessage(status: number): string {
  if (status === 429) return 'Too many requests right now. Wait a few seconds and try again.'
  if (status >= 500) return 'The MintLens API is having trouble right now. Try again in a moment.'
  return 'MintLens could not complete that request.'
}

async function send<T>(path: string, options: RequestOptions): Promise<T> {
  const base = apiBase()
  if (!base) throw new ApiError(0, 'MintLens API endpoint is not configured.', 'not_configured')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 25_000)
  const onAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onAbort)
  // A caller that gave up while this request waited for the foreground or a resend never sends it.
  if (options.signal?.aborted) controller.abort()

  try {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (options.body !== undefined) headers['Content-Type'] = 'application/json'
    if (options.token) headers.Authorization = `Bearer ${options.token}`
    const res = await fetch(`${base}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    })
    const text = await res.text()
    let parsed: unknown = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = null
    }
    if (!res.ok) {
      const err = parsed as { error?: unknown; code?: unknown; pool?: { mint?: unknown; symbol?: unknown } } | null
      if (res.status === 401 && options.token) forgetToken(options.token)
      const pool =
        typeof err?.pool?.mint === 'string' && err.pool.mint
          ? { mint: err.pool.mint, symbol: typeof err.pool.symbol === 'string' ? err.pool.symbol : '' }
          : null
      throw new ApiError(
        res.status,
        typeof err?.error === 'string' && err.error ? err.error : statusMessage(res.status),
        typeof err?.code === 'string' ? err.code : null,
        pool,
      )
    }
    if (parsed === null) throw new ApiError(res.status, 'Unexpected response from the MintLens API.', 'bad_response')
    return parsed as T
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (options.signal?.aborted) throw error
    if (controller.signal.aborted)
      throw new ApiError(0, 'The request timed out. Check your connection and try again.', 'timeout')
    throw new ApiError(0, 'Could not reach the MintLens API. Check your connection.', 'network')
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

const enc = encodeURIComponent

export const api = {
  health: (signal?: AbortSignal) => request<HealthResponse>('/v1/health', { signal, timeoutMs: 10_000 }),
  xray: (mint: string, signal?: AbortSignal) =>
    request<XRayResponse>(`/v1/xray/${enc(mint)}`, { signal, timeoutMs: 40_000 }),
  // Exit check and lookalikes: shown beside the X-Ray, never scored.
  xrayExtra: (mint: string, signal?: AbortSignal) =>
    request<XRayExtraResponse>(`/v1/xray/${enc(mint)}/extra`, { signal, timeoutMs: 30_000 }),
  trackCard: (signal?: AbortSignal) => request<TrackCard>('/v1/track-record/card', { signal, timeoutMs: 20_000 }),
  ohlcv: (mint: string, range: ChartRange, pool: string | null, signal?: AbortSignal) =>
    request<OhlcvResponse>(`/v1/ohlcv/${enc(mint)}?range=${range}${pool ? `&pool=${enc(pool)}` : ''}`, { signal }),
  radar: (duration: RadarResponse['duration'], signal?: AbortSignal) =>
    request<RadarResponse>(`/v1/radar?duration=${duration}`, { signal, timeoutMs: 40_000 }),
  rwa: (id: string, signal?: AbortSignal) => request<RwaDetailResponse>(`/v1/rwa/${enc(id)}`, { signal }),
  search: (query: string, signal?: AbortSignal) => request<SearchResponse>(`/v1/search?q=${enc(query)}`, { signal }),
  resolvePost: (url: string, signal?: AbortSignal) =>
    request<ResolvePostResponse>(`/v1/resolve-post?url=${enc(url)}`, { signal, timeoutMs: 12_000 }),
  // Public chain facts (Seeker Genesis Token, .skr name); the server keeps them for a day.
  seekerProfile: (wallet: string, signal?: AbortSignal) =>
    request<SeekerProfileResponse>(`/v1/seeker/${enc(wallet)}`, { signal, timeoutMs: 20_000 }),
  walletAudit: (address: string, signal?: AbortSignal) =>
    request<WalletAuditResponse>(`/v1/wallet/${enc(address)}`, { signal, timeoutMs: 40_000 }),

  authNonce: () => request<AuthNonceResponse>('/v1/auth/nonce'),
  // The nonce is single-use: a repeat either signs in (the first copy never arrived) or is turned
  // away as "already used". It can never open a second session or do anything else.
  authSiws: (body: { wallet: string; signedMessage: string; signature: string }) =>
    request<AuthSessionResponse>('/v1/auth/siws', { method: 'POST', body, resend: true }),

  alerts: (token: string, signal?: AbortSignal) => request<AlertsResponse>('/v1/alerts', { token, signal }),
  // The API refuses an exact duplicate (409 duplicate_alert), so a repeat cannot arm a second watchdog.
  createAlert: (token: string, body: { mint: string; type: AlertType; threshold: number }) =>
    request<AlertsResponse>('/v1/alerts', { method: 'POST', token, body, timeoutMs: 40_000, resend: true }),
  // Sets a value: the same request twice leaves the same state.
  updateAlert: (token: string, id: string, body: { enabled: boolean }) =>
    request<AlertsResponse>(`/v1/alerts/${enc(id)}`, { method: 'PATCH', token, body, resend: true }),
  // A repeat after the first copy landed gets 404; the alerts screen treats that as already deleted.
  deleteAlert: (token: string, id: string) =>
    request<AlertsResponse>(`/v1/alerts/${enc(id)}`, { method: 'DELETE', token, resend: true }),
  // Re-evaluation is guarded by each rule's cooldown, so a repeat raises no second event.
  checkAlerts: (token: string) =>
    request<AlertCheckResponse>('/v1/alerts/check', {
      method: 'POST',
      token,
      body: {},
      timeoutMs: 40_000,
      resend: true,
    }),
  alertEvents: (token: string, since: string | null) =>
    request<AlertCheckResponse>(`/v1/alerts/events${since ? `?since=${enc(since)}` : ''}`, { token }),
  // Not resent: every call appends a test event, and a repeat would buzz the phone twice.
  testAlert: (token: string, mint?: string) =>
    request<AlertCheckResponse>('/v1/alerts/test', { method: 'POST', token, body: mint ? { mint } : {} }),

  swapQuote: (
    params: { inputMint: string; outputMint: string; amount: string; slippageBps?: number },
    signal?: AbortSignal,
  ) =>
    request<SwapQuoteResponse>(
      `/v1/swap/quote?inputMint=${enc(params.inputMint)}&outputMint=${enc(params.outputMint)}&amount=${enc(params.amount)}${params.slippageBps ? `&slippageBps=${params.slippageBps}` : ''}`,
      { signal, timeoutMs: 40_000 },
    ),
  // Builds an unsigned transaction and stores nothing.
  swapBuild: (body: { quote: unknown; userPublicKey: string; override?: boolean }) =>
    request<SwapBuildResponse>('/v1/swap/build', { method: 'POST', body, timeoutMs: 40_000, resend: true }),

  // Builds an unsigned memo transaction; a repeat at most counts once more against the daily sponsored quota.
  stampPrepare: (body: { wallet: string; mint: string; cluster: 'devnet' | 'mainnet'; selfPay?: boolean }) =>
    request<StampPrepareResponse>('/v1/stamp/prepare', { method: 'POST', body, timeoutMs: 40_000, resend: true }),
  // The ticket pins the exact message and the relayer's Ed25519 signature is deterministic, so a repeat
  // rebuilds the identical transaction. Solana drops the duplicate and the API answers "already processed"
  // with the same signature, so it cannot land twice.
  stampSubmit: (body: { transaction: string; ticket: string }) =>
    request<StampSubmitResponse>('/v1/stamp/submit', { method: 'POST', body, timeoutMs: 40_000, resend: true }),
}
