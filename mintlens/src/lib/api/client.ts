import { whenForeground } from '@/lib/app-state'
import { apiBase } from '@/lib/config'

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
  RwaDetailResponse,
  SearchResponse,
  StampPrepareResponse,
  StampSubmitResponse,
  SwapBuildResponse,
  SwapQuoteResponse,
  WalletAuditResponse,
  XRayResponse,
} from './contract'

export class ApiError extends Error {
  readonly status: number
  readonly code: string | null

  constructor(status: number, message: string, code: string | null = null) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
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
}

/** Failures that happen before a single byte leaves the phone, so repeating the request is always safe. */
const NEVER_SENT =
  /UnknownHostException|Unable to resolve host|ConnectException|Failed to connect|Network is unreachable|ENETUNREACH/i
const RESEND_DELAYS_MS = [450, 1200]

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  // After a wallet round trip Android has not resumed the app yet, and background apps have no network.
  await whenForeground()
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await send<T>(path, options)
    } catch (error) {
      const unsent = error instanceof ApiError && error.code === 'unsent'
      if (!unsent) throw error
      if (attempt >= RESEND_DELAYS_MS.length || options.signal?.aborted) {
        throw new ApiError(0, error.message, 'network')
      }
      await sleep(RESEND_DELAYS_MS[attempt])
    }
  }
}

async function send<T>(path: string, options: RequestOptions): Promise<T> {
  const base = apiBase()
  if (!base) throw new ApiError(0, 'MintLens API endpoint is not configured.', 'not_configured')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 25_000)
  const onAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onAbort)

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
      const err = parsed as { error?: string; code?: string } | null
      throw new ApiError(res.status, err?.error ?? `Request failed (${res.status})`, err?.code ?? null)
    }
    if (parsed === null) throw new ApiError(res.status, 'Unexpected response from the MintLens API.', 'bad_response')
    return parsed as T
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (options.signal?.aborted) throw error
    if (controller.signal.aborted)
      throw new ApiError(0, 'The request timed out. Check your connection and try again.', 'timeout')
    throw new ApiError(
      0,
      'Could not reach the MintLens API. Check your connection.',
      NEVER_SENT.test(String(error)) ? 'unsent' : 'network',
    )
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
  ohlcv: (mint: string, range: ChartRange, pool: string | null, signal?: AbortSignal) =>
    request<OhlcvResponse>(`/v1/ohlcv/${enc(mint)}?range=${range}${pool ? `&pool=${enc(pool)}` : ''}`, { signal }),
  radar: (duration: RadarResponse['duration'], signal?: AbortSignal) =>
    request<RadarResponse>(`/v1/radar?duration=${duration}`, { signal, timeoutMs: 40_000 }),
  rwa: (id: string, signal?: AbortSignal) => request<RwaDetailResponse>(`/v1/rwa/${enc(id)}`, { signal }),
  search: (query: string, signal?: AbortSignal) => request<SearchResponse>(`/v1/search?q=${enc(query)}`, { signal }),
  walletAudit: (address: string, signal?: AbortSignal) =>
    request<WalletAuditResponse>(`/v1/wallet/${enc(address)}`, { signal, timeoutMs: 40_000 }),

  authNonce: () => request<AuthNonceResponse>('/v1/auth/nonce'),
  authSiws: (body: { wallet: string; signedMessage: string; signature: string }) =>
    request<AuthSessionResponse>('/v1/auth/siws', { method: 'POST', body }),

  alerts: (token: string, signal?: AbortSignal) => request<AlertsResponse>('/v1/alerts', { token, signal }),
  createAlert: (token: string, body: { mint: string; type: AlertType; threshold: number }) =>
    request<AlertsResponse>('/v1/alerts', { method: 'POST', token, body, timeoutMs: 40_000 }),
  updateAlert: (token: string, id: string, body: { enabled: boolean }) =>
    request<AlertsResponse>(`/v1/alerts/${enc(id)}`, { method: 'PATCH', token, body }),
  deleteAlert: (token: string, id: string) =>
    request<AlertsResponse>(`/v1/alerts/${enc(id)}`, { method: 'DELETE', token }),
  checkAlerts: (token: string) =>
    request<AlertCheckResponse>('/v1/alerts/check', { method: 'POST', token, body: {}, timeoutMs: 40_000 }),
  alertEvents: (token: string, since: string | null) =>
    request<AlertCheckResponse>(`/v1/alerts/events${since ? `?since=${enc(since)}` : ''}`, { token }),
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
  swapBuild: (body: { quote: unknown; userPublicKey: string; override?: boolean }) =>
    request<SwapBuildResponse>('/v1/swap/build', { method: 'POST', body, timeoutMs: 40_000 }),

  stampPrepare: (body: { wallet: string; mint: string; cluster: 'devnet' | 'mainnet'; selfPay?: boolean }) =>
    request<StampPrepareResponse>('/v1/stamp/prepare', { method: 'POST', body, timeoutMs: 40_000 }),
  stampSubmit: (body: { transaction: string; ticket: string }) =>
    request<StampSubmitResponse>('/v1/stamp/submit', { method: 'POST', body, timeoutMs: 40_000 }),
}
