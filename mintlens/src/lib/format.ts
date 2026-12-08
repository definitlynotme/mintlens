const SUBSCRIPT = ['₀', '₁', '₂', '₃', '₄', '₅', '₆', '₇', '₈', '₉']

function subscript(n: number): string {
  return String(n)
    .split('')
    .map((d) => SUBSCRIPT[Number(d)] ?? d)
    .join('')
}

export function fmtUsd(value: number | null | undefined, fallback = '—'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return fallback
  const abs = Math.abs(value)
  const sign = value < 0 ? '-' : ''
  if (abs >= 1e12) return `${sign}$${(abs / 1e12).toFixed(2)}T`
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(abs >= 1e10 ? 1 : 2)}B`
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(abs >= 1e7 ? 1 : 2)}M`
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(abs >= 1e4 ? 1 : 2)}K`
  if (abs >= 0.01) return `${sign}$${abs.toFixed(2)}`
  // A drained pool reports a reserve like 7.9e-7: below a cent, an amount is as good as nothing.
  return abs === 0 ? '$0' : '<$0.01'
}

/**
 * Token prices span 12 orders of magnitude. Tiny prices use the trader convention
 * `$0.0₅2135` (five zeros after the decimal point) instead of scientific notation.
 */
export function fmtPrice(value: number | null | undefined, fallback = '—'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return fallback
  const abs = Math.abs(value)
  if (abs === 0) return '$0'
  if (abs >= 1000) return `$${abs.toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`
  if (abs >= 1) return `$${abs.toFixed(abs >= 10 ? 2 : 3)}`
  if (abs >= 0.01) return `$${abs.toFixed(4)}`
  if (abs >= 0.0001) return `$${abs.toFixed(6)}`
  let zeros = -Math.floor(Math.log10(abs)) - 1
  let scaled = Math.round(abs * 10 ** (zeros + 4))
  // 0.000099996 rounds up to five digits: carry into the zero count instead of dropping a digit.
  if (scaled >= 10_000) {
    zeros -= 1
    scaled = Math.round(scaled / 10)
  }
  if (zeros < 4) return `$${abs.toFixed(6)}`
  return `$0.0${subscript(zeros)}${scaled.toString().padStart(4, '0')}`
}

export function fmtPct(value: number | null | undefined, digits = 1, fallback = '—'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return fallback
  const abs = Math.abs(value)
  const body = abs >= 1000 ? `${Math.round(abs).toLocaleString('en-US')}` : abs.toFixed(abs >= 100 ? 0 : digits)
  return `${value > 0 ? '+' : value < 0 ? '−' : ''}${body}%`
}

export function fmtShare(value: number | null | undefined, digits = 1, fallback = '—'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return fallback
  return `${value.toFixed(digits)}%`
}

export function fmtCount(value: number | null | undefined, fallback = '—'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return fallback
  const abs = Math.abs(value)
  if (abs >= 1e9) return `${(value / 1e9).toFixed(1)}B`
  if (abs >= 1e6) return `${(value / 1e6).toFixed(1)}M`
  if (abs >= 1e4) return `${(value / 1e3).toFixed(1)}K`
  return Math.round(value).toLocaleString('en-US')
}

export function fmtAmount(value: number | null | undefined, fallback = '—'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return fallback
  const abs = Math.abs(value)
  if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}B`
  if (abs >= 1e6) return `${(value / 1e6).toFixed(2)}M`
  if (abs >= 1e4) return `${(value / 1e3).toFixed(1)}K`
  if (abs >= 1) return value.toLocaleString('en-US', { maximumFractionDigits: 2 })
  if (abs === 0) return '0'
  return value.toPrecision(3)
}

export function fmtAge(hours: number | null | undefined, fallback = '—'): string {
  if (hours === null || hours === undefined || !Number.isFinite(hours)) return fallback
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`
  if (hours < 48) return `${Math.round(hours)}h`
  if (hours < 24 * 60) return `${Math.round(hours / 24)}d`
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
