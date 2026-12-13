/**
 * Every number MintLens shows goes through here, so a token priced at 0.00000002, an FDV of a trillion and a
 * 40,000% pump all read the same way on every screen.
 */

const SUBSCRIPT = ['₀', '₁', '₂', '₃', '₄', '₅', '₆', '₇', '₈', '₉']
/** A real minus sign, as wide as the plus it stands opposite. */
const MINUS = '−'

function subscript(n: number): string {
  return String(n)
    .split('')
    .map((d) => SUBSCRIPT[Number(d)] ?? d)
    .join('')
}

const isNumber = (value: number | null | undefined): value is number =>
  value !== null && value !== undefined && Number.isFinite(value)

type Suffix = 'K' | 'M' | 'B' | 'T'
const UNITS: readonly { at: number; suffix: Suffix }[] = [
  { at: 1e12, suffix: 'T' },
  { at: 1e9, suffix: 'B' },
  { at: 1e6, suffix: 'M' },
  { at: 1e3, suffix: 'K' },
]

/** `value` with the decimals `digitsFor` asks for, checked again after rounding (9.996 at "2 below 10" is "10.0"). */
function fixed(value: number, digitsFor: (value: number) => number): string {
  const digits = digitsFor(value)
  const first = value.toFixed(digits)
  const again = digitsFor(Number(first))
  return again === digits ? first : value.toFixed(again)
}

/**
 * `abs` (about 1,000 or more) in K, M, B or T. The unit is chosen after rounding, so 999,999 reads "1.00M" rather
 * than "1000.0K".
 */
function withUnit(abs: number, digitsFor: (value: number, suffix: Suffix) => number): string {
  let index = UNITS.findIndex((unit) => abs >= unit.at)
  if (index < 0) index = UNITS.length - 1
  const format = (at: number) => fixed(abs / UNITS[at].at, (value) => digitsFor(value, UNITS[at].suffix))
  let text = format(index)
  if (Number(text) >= 1000 && index > 0) {
    index -= 1
    text = format(index)
  }
  return `${text}${UNITS[index].suffix}`
}

/**
 * A number far below 1 with its run of zeros written as a subscript (the trader convention): 0.0000123 is
 * "0.0₄123". `zeros` is how many zeros follow the decimal point.
 */
function tiny(abs: number, significant: number, trim: boolean): { text: string; zeros: number } {
  let zeros = -Math.floor(Math.log10(abs)) - 1
  let digits = Math.round(abs * 10 ** (zeros + significant))
  // 0.000099996 rounds up a digit: carry into the zero count instead of dropping one.
  if (digits >= 10 ** significant) {
    zeros -= 1
    digits = Math.round(digits / 10)
  }
  let body = String(digits).padStart(significant, '0')
  if (trim) body = body.replace(/0+$/, '') || '0'
  return { text: `0.0${subscript(zeros)}${body}`, zeros }
}

/** Dollar amounts: liquidity, volume, FDV, PnL. "$1.23M", "−$420.50", "<$0.01". */
export function fmtUsd(value: number | null | undefined, fallback = '—'): string {
  if (!isNumber(value)) return fallback
  const abs = Math.abs(value)
  const sign = value < 0 ? MINUS : ''
  // Only broken data gets this far (an FDV from a supply of 10^20): say "a lot" instead of printing it.
  if (abs >= 999.5e12) return value < 0 ? `<${MINUS}$999T` : '>$999T'
  if (abs >= 999.995) return `${sign}$${withUnit(abs, (scaled) => (scaled >= 10 ? 1 : 2))}`
  if (abs >= 0.01) return `${sign}$${abs.toFixed(2)}`
  // A drained pool reports a reserve like 7.9e-7: below a cent, an amount is as good as nothing.
  return abs === 0 ? '$0' : '<$0.01'
}

/**
 * Token prices span 20 orders of magnitude. Tiny prices use the trader convention `$0.0₅2135` (five zeros after
 * the decimal point) instead of scientific notation; absurd ones are shortened like amounts.
 */
export function fmtPrice(value: number | null | undefined, fallback = '—'): string {
  if (!isNumber(value)) return fallback
  const abs = Math.abs(value)
  if (abs === 0) return '$0'
  if (abs >= 999.5e12) return '>$999T'
  if (abs >= 999_999.995) return `$${withUnit(abs, (scaled) => (scaled >= 100 ? 1 : 2))}`
  if (abs >= 999.995) return `$${abs.toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`
  if (abs >= 0.99995) return `$${fixed(abs, (scaled) => (scaled >= 10 ? 2 : 3))}`
  if (abs >= 0.0099995) return `$${abs.toFixed(4)}`
  if (abs >= 0.0001) return `$${abs.toFixed(6)}`
  const small = tiny(abs, 4, false)
  return small.zeros < 4 ? `$${abs.toFixed(6)}` : `$${small.text}`
}

/**
 * Signed changes: "+12.4%", "−3.0%", "+1,250%", "+48K%". A change that rounds to nothing has no direction.
 * `digits` applies below 100%.
 */
export function fmtPct(value: number | null | undefined, digits = 1, fallback = '—'): string {
  if (!isNumber(value)) return fallback
  const abs = Math.abs(value)
  const body =
    abs >= 99_999.5
      ? withUnit(abs, (scaled) => (scaled >= 100 ? 0 : 1))
      : abs >= 999.5
        ? Math.round(abs).toLocaleString('en-US')
        : fixed(abs, (scaled) => (scaled >= 100 ? 0 : digits))
  const zero = /^[0.]+$/.test(body)
  return `${zero ? '' : value > 0 ? '+' : MINUS}${body}%`
}

/**
 * Shares and levels: "12.5%", "<0.1%", "2,400%". Never signed unless negative; a share too small for the
 * precision is "<0.1%", not "0.0%".
 */
export function fmtShare(value: number | null | undefined, digits = 1, fallback = '—'): string {
  if (!isNumber(value)) return fallback
  const abs = Math.abs(value)
  const sign = value < 0 ? MINUS : ''
  if (abs >= 999.5) return `${sign}${Math.round(abs).toLocaleString('en-US')}%`
  const text = abs.toFixed(digits)
  if (abs > 0 && Number(text) === 0) return `<${(10 ** -digits).toFixed(digits)}%`
  return `${sign}${text}%`
}

/** Basis points as a percentage: 250 → "2.5%", 1 → "0.01%". */
export function fmtBps(bps: number | null | undefined, fallback = '—'): string {
  if (!isNumber(bps)) return fallback
  return `${Number((bps / 100).toFixed(2))}%`
}

/** A ratio as a multiple: "0.4×", "3.2×", "450×", ">10,000×". */
export function fmtMultiple(value: number | null | undefined, fallback = '—'): string {
  if (!isNumber(value)) return fallback
  if (value >= 10_000) return '>10,000×'
  if (value >= 99.95) return `${Math.round(value).toLocaleString('en-US')}×`
  if (value > 0 && value < 0.05) return '<0.1×'
  return `${value.toFixed(1)}×`
}

/** Whole things: holders, trades. "9,876", "12.3K", "4.1M". */
export function fmtCount(value: number | null | undefined, fallback = '—'): string {
  if (!isNumber(value)) return fallback
  const abs = Math.abs(value)
  const sign = value < 0 ? MINUS : ''
  if (abs >= 9_999.5) return `${sign}${withUnit(abs, () => 1)}`
  return `${sign}${Math.round(abs).toLocaleString('en-US')}`
}

/** Token amounts: "1,234.56", "12.3K", "4.20M", "0.00123", "0.0₆12" (never "1.2e-7"). */
export function fmtAmount(value: number | null | undefined, fallback = '—'): string {
  if (!isNumber(value)) return fallback
  const abs = Math.abs(value)
  const sign = value < 0 ? MINUS : ''
  if (abs === 0) return '0'
  if (abs >= 999.5e12) return `${sign}>999T`
  if (abs >= 9_999.995) return `${sign}${withUnit(abs, (_scaled, suffix) => (suffix === 'K' ? 1 : 2))}`
  if (abs >= 1) return `${sign}${abs.toLocaleString('en-US', { maximumFractionDigits: 2 })}`
  if (abs >= 0.001) return `${sign}${Number(abs.toPrecision(3))}`
  return `${sign}${tiny(abs, 3, true).text}`
}

export function fmtAge(hours: number | null | undefined, fallback = '—'): string {
  if (!isNumber(hours)) return fallback
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`
  if (hours < 47.5) return `${Math.round(hours)}h`
  if (hours < 24 * 59.5) return `${Math.round(hours / 24)}d`
  if (hours < 24 * 365 * 2) return `${Math.round(hours / (24 * 30))}mo`
  return `${(hours / (24 * 365)).toFixed(1)}y`
}

export function timeAgo(iso: string | number | null | undefined, now = Date.now()): string {
  if (iso === null || iso === undefined) return ''
  const t = typeof iso === 'number' ? iso : Date.parse(iso)
  if (!Number.isFinite(t)) return ''
  const s = Math.max(0, Math.round((now - t) / 1000))
  if (s < 45) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

export function shortAddress(address: string | null | undefined, chars = 4): string {
  if (!address) return ''
  return address.length > chars * 2 + 1 ? `${address.slice(0, chars)}…${address.slice(-chars)}` : address
}

/**
 * Formats a positive balance rounded DOWN to `decimals` (at most 9) as a plain decimal string
 * (never scientific notation like "5e-7" and never rounding above `value`), safe for `toBaseUnits`.
 */
export function floorDecimal(value: number | null | undefined, decimals: number | null | undefined): string | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return null
  if (decimals === null || decimals === undefined || !Number.isInteger(decimals) || decimals < 0) return null
  let places = Math.min(decimals, 9)
  while (places > 0 && value * 10 ** places > 1e15) places -= 1
  const scale = 10 ** places
  let units = Math.floor(value * scale + 1e-9)
  if (units / scale > value) units = Math.floor(value * scale)
  if (!Number.isFinite(units) || units <= 0) return null
  const floored = units / scale
  if (floored >= 1e20) return null
  const text = floored.toFixed(places)
  return places > 0 ? text.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '') : text
}

/** Converts a UI amount ("0.25") into base units as a decimal string, without floating point drift. */
export function toBaseUnits(amount: string, decimals: number): string | null {
  const clean = amount.trim().replace(',', '.')
  if (!/^\d*\.?\d*$/.test(clean) || clean === '' || clean === '.') return null
  const [whole = '0', fraction = ''] = clean.split('.')
  const padded = (fraction + '0'.repeat(decimals)).slice(0, decimals)
  const digits = `${whole}${padded}`.replace(/^0+(?=\d)/, '')
  return /^[1-9]\d*$/.test(digits) ? digits : null
}

export function fromBaseUnits(raw: string | null | undefined, decimals: number): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null
  const value = Number(raw) / 10 ** decimals
  return Number.isFinite(value) ? value : null
}
