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

/** Units from the largest down; the last one is plain dollars. */
const USD_UNITS: Array<[number, string]> = [
  [1e12, 'T'],
  [1e9, 'B'],
  [1e6, 'M'],
  [1e3, 'K'],
  [1, ''],
]

/** Two decimals under 10 (and always for plain dollars), one from 10 up: $9.99K, $10.0K, $999.50. */
function unitText(scaled: number, dollars: boolean): string {
  const two = scaled.toFixed(2)
  return dollars || Number(two) < 10 ? two : scaled.toFixed(1)
}

export function fmtUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  const abs = Math.abs(value)
  // Below a cent an amount is nothing: a drained pool reports a reserve like 7.9e-7.
  if (abs < 0.01) return '$0'
  const sign = value < 0 ? '-' : ''
  let unit = USD_UNITS.findIndex(([size]) => abs >= size)
  if (unit < 0) unit = USD_UNITS.length - 1
  let text = unitText(abs / USD_UNITS[unit][0], USD_UNITS[unit][1] === '')
  // Rounding can carry into the next unit: $999,960 is $1.00M, never $1000.0K.
  if (Number(text) >= 1000 && unit > 0) {
    unit -= 1
    text = unitText(abs / USD_UNITS[unit][0], false)
  }
  return `${sign}$${text}${USD_UNITS[unit][1]}`
}

export function fmtPrice(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value)
  if (abs === 0) return '$0'
  if (abs < 1) {
    // Four significant digits, written out in full: $0.0000004200, never $4.200e-7.
    const decimals = 3 - Math.floor(Math.log10(abs))
    // Past 20 decimals a written-out price is unreadable (and toFixed's range ends): keep the exponent there.
    if (decimals > 20) return `${sign}$${abs.toPrecision(4)}`
    const text = abs.toFixed(decimals)
    // $0.99999 rounds to a whole dollar: show it the way dollars are shown.
    if (Number(text) < 1) return `${sign}$${text}`
  }
  const cents = abs.toFixed(2)
  if (Number(cents) < 1000) return `${sign}$${cents}`
  return `${sign}$${abs.toLocaleString('en-US', { maximumFractionDigits: 2 })}`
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

/** Reads at most `maxBytes` of a request body: a larger one is refused without being read into memory. */
async function readCapped(request: Request, maxBytes: number): Promise<string> {
  const tooLarge = () => new HttpError(413, 'Request body too large', 'body_too_large')
  const declared = Number(request.headers.get('Content-Length'))
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge()
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined)
      throw tooLarge()
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

export async function readJsonBody<T = Record<string, unknown>>(request: Request, maxBytes = 64_000): Promise<T> {
  const text = await readCapped(request, maxBytes)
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

/** Compares two strings without an early exit, so the time taken says nothing about where they differ. */
export function timingSafeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  let diff = x.length ^ y.length
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0)
  return diff === 0
}

export function randomId(bytes = 9): string {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  let out = ''
  for (const b of buf) out += b.toString(36).padStart(2, '0')
  return out
}
