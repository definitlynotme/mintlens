import { ATTRIBUTION, type ApiError } from './contract.ts'

/** Parses CoinGecko's numeric strings ("0.0087", "12.5", 3) into finite numbers. */
export function num(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function round(value: number, digits = 2): number {
  const f = 10 ** digits
  return Math.round(value * f) / f
}

export function ageHours(iso: unknown, now = Date.now()): number | null {
  if (typeof iso !== 'string') return null
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return null
  return Math.max(0, (now - t) / 3_600_000)
}

/** "solana_<address>" → "<address>" */
export function addressFromId(id: unknown): string | null {
  if (typeof id !== 'string') return null
  const idx = id.indexOf('_')
  return idx >= 0 ? id.slice(idx + 1) : id
}

export function fmtUsd(value: number | null): string {
  if (value === null) return '—'
  const abs = Math.abs(value)
  if (abs >= 1e9) return `$${(value / 1e9).toFixed(abs >= 1e10 ? 1 : 2)}B`
  if (abs >= 1e6) return `$${(value / 1e6).toFixed(abs >= 1e7 ? 1 : 2)}M`
  if (abs >= 1e3) return `$${(value / 1e3).toFixed(abs >= 1e4 ? 1 : 2)}K`
  if (abs >= 0.01) return `$${value.toFixed(2)}`
  // Below a cent an amount is nothing: a drained pool reports a reserve like 7.9e-7.
  return '$0'
}

export function fmtPrice(value: number | null): string {
  if (value === null) return '—'
  const abs = Math.abs(value)
  if (abs >= 1000) return `$${value.toLocaleString('en-US', { maximumFractionDigits: 2 })}`
  if (abs >= 1) return `$${value.toFixed(2)}`
  if (abs === 0) return '$0'
  return `$${value.toPrecision(4)}`
}

export function fmtAge(hours: number | null): string {
  if (hours === null) return 'unknown age'
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} min`
  if (hours < 48) return `${Math.round(hours)} h`
  if (hours < 24 * 60) return `${Math.round(hours / 24)} days`
  if (hours < 24 * 365 * 2) return `${Math.round(hours / (24 * 30))} months`
  return `${(hours / (24 * 365)).toFixed(1)} years`
}

export function shortAddress(address: string): string {
  return address.length > 10 ? `${address.slice(0, 4)}…${address.slice(-4)}` : address
}

const BASE_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
  'X-Content-Type-Options': 'nosniff',
  'X-Data-Attribution': ATTRIBUTION.text.replace('·', '|'),
}

export function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { ...BASE_HEADERS, ...extra } })
}

export function cachedJson(data: unknown, maxAge: number): Response {
  return json(data, 200, { 'Cache-Control': `public, max-age=${maxAge}` })
}

export function errorJson(status: number, error: string, code?: string, extra: Record<string, string> = {}): Response {
  const body: ApiError = code ? { error, code } : { error }
  return json(body, status, { 'Cache-Control': 'no-store', ...extra })
}

export function preflight(): Response {
  return new Response(null, { status: 204, headers: BASE_HEADERS })
}

export class HttpError extends Error {
  readonly status: number
  readonly code: string | undefined

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export async function readJsonBody<T = Record<string, unknown>>(request: Request, maxBytes = 64_000): Promise<T> {
  const text = await request.text()
  if (text.length > maxBytes) throw new HttpError(413, 'Request body too large', 'body_too_large')
  try {
    const parsed = JSON.parse(text) as T
    if (parsed === null || typeof parsed !== 'object') throw new Error('not an object')
    return parsed
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON', 'bad_json')
  }
}

/** Resolves to `fallback` if `work` takes longer than `ms` (the work keeps running and still fills caches). */
export function withDeadline<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms)
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        clearTimeout(timer)
        resolve(fallback)
      },
    )
  })
}

export function randomId(bytes = 9): string {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  let out = ''
  for (const b of buf) out += b.toString(36).padStart(2, '0')
  return out
}
