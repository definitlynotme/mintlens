import type { SellProbeCheck } from './contract.ts'
import { memo, type Ctx } from './ctx.ts'
import { DEFAULT_JUPITER_BASE } from './env.ts'
import { USDC_MINT } from './solana.ts'
import { num, round } from './util.ts'

/**
 * Live Jupiter exit quote check: asks Jupiter's routing API for a small test sell of the token into
 * USDC (or USDT when the token itself is USDC) to check whether a live exit route exists right now
 * and what the effective exit loss is relative to CoinGecko's on-chain price.
 * Note: this is a routing quote, not an on-chain transaction simulation (VM execution).
 *
 * Shown beside the X-Ray, never scored (does not touch frozen Method v1 / scoring.ts).
 */

type Json = Record<string, any>

const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'
const TIMEOUT_MS = 4_500
const CACHE_MS = 60_000
const DEFAULT_PROBE_USD = 100
const THIN_PROBE_USD = 25
const THIN_LIQUIDITY_THRESHOLD_USD = 2_500

export interface SellProbeInput {
  mint: string
  symbol: string
  priceUsd: number | null
  decimals: number | null
  liquidityUsd: number | null
}

const U64_MAX = 18_446_744_073_709_551_615n

/** Converts a USD probe amount into an integer base-unit string safe for Solana u64. */
export function usdToBaseUnits(usd: number, priceUsd: number, decimals: number): string | null {
  if (!Number.isFinite(usd) || usd <= 0 || !Number.isFinite(priceUsd) || priceUsd <= 0) return null
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 12) return null
  const tokens = usd / priceUsd
  if (!Number.isFinite(tokens) || tokens <= 0) return null
  // Avoid scientific notation from String(tokens) for very large or very small numbers.
  const fixed = tokens.toFixed(decimals)
  const digits = fixed.replace('.', '').replace(/^0+/, '')
  if (!/^[1-9]\d{0,19}$/.test(digits)) return null
  if (BigInt(digits) > U64_MAX) return null
  return digits
}

function notChecked(summary: string): SellProbeCheck {
  return { status: 'not_checked', probeUsd: null, outUsd: null, priceImpactPct: null, lossPct: null, route: [], summary }
}

function jupiterBase(ctx: Ctx): string {
  return (ctx.env.JUPITER_API_BASE?.trim() || DEFAULT_JUPITER_BASE).replace(/\/+$/, '')
}

function jupiterHeaders(ctx: Ctx): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  const key = ctx.env.JUPITER_API_KEY?.trim()
  if (key) headers['x-api-key'] = key
  return headers
}

async function runSellProbe(ctx: Ctx, input: SellProbeInput): Promise<SellProbeCheck> {
  if (input.priceUsd === null || input.priceUsd <= 0) {
    return notChecked('Not checked: no CoinGecko USD price to size a test sell.')
  }
  if (input.decimals === null) {
    return notChecked('Not checked: token decimals are unknown.')
  }
  const probeUsd = input.liquidityUsd !== null && input.liquidityUsd < THIN_LIQUIDITY_THRESHOLD_USD ? THIN_PROBE_USD : DEFAULT_PROBE_USD
  const amount = usdToBaseUnits(probeUsd, input.priceUsd, input.decimals)
  if (!amount) {
    return notChecked('Not checked: test sell amount is out of range for this token price.')
  }

  const outMint = input.mint === USDC_MINT ? USDT_MINT : USDC_MINT
  const outSymbol = input.mint === USDC_MINT ? 'USDT' : 'USDC'
  const url = new URL(`${jupiterBase(ctx)}/swap/v1/quote`)
  url.searchParams.set('inputMint', input.mint)
  url.searchParams.set('outputMint', outMint)
  url.searchParams.set('amount', amount)
  url.searchParams.set('slippageBps', '500')
  url.searchParams.set('restrictIntermediateTokens', 'true')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await ctx.fetchFn(url.toString(), { method: 'GET', headers: jupiterHeaders(ctx), signal: controller.signal })
    const text = await res.text()
    let parsed: Json | null = null
    try {
      parsed = JSON.parse(text) as Json
    } catch {
      parsed = null
    }
    if (!res.ok || !parsed) {
      const code = String(parsed?.errorCode ?? parsed?.error ?? '')
      if (res.status === 400 && /NO_ROUTES|COULD_NOT_FIND_ANY_ROUTE|TOKEN_NOT_TRADABLE|ROUTE_PLAN_DOES_NOT_CONSUME/i.test(code)) {
        return {
          status: 'unsellable',
          probeUsd,
          outUsd: 0,
          priceImpactPct: null,
          lossPct: 100,
          route: [],
          summary: `Jupiter found no exit route to sell $${probeUsd} of ${input.symbol} into ${outSymbol}. This token may be unsellable right now.`,
        }
      }
      if (res.status === 429) return notChecked('Not checked: Jupiter quote rate limit reached.')
      return notChecked('Not checked: Jupiter quote did not answer.')
    }

    const outRaw = num(parsed.outAmount)
    if (outRaw === null || outRaw < 0) return notChecked('Not checked: Jupiter returned an unreadable quote.')
    // Both USDC and USDT use 6 decimals and track $1.
    const outUsd = round(outRaw / 1e6, 2)
    const impact = num(parsed.priceImpactPct)
    const priceImpactPct = impact === null ? null : round(Math.abs(impact) * 100, 2)
    const lossPct = probeUsd > 0 ? round((1 - outUsd / probeUsd) * 100, 1) : null
    const route: string[] = Array.isArray(parsed.routePlan)
      ? [...new Set((parsed.routePlan as Json[]).map((leg) => String(leg?.swapInfo?.label ?? '')).filter(Boolean))]
      : []

    if (outUsd <= 0 || (lossPct !== null && lossPct >= 95)) {
      return {
        status: 'unsellable',
        probeUsd,
        outUsd,
        priceImpactPct,
        lossPct,
        route,
        summary: `Jupiter exit quote for $${probeUsd} of ${input.symbol} returns only $${outUsd.toFixed(2)} ${outSymbol}${lossPct !== null ? ` (${lossPct}% loss)` : ''}. Effectively unsellable.`,
      }
    }

    const impactPart = priceImpactPct !== null ? ` (${priceImpactPct}% price impact)` : ''
    const lossPart = lossPct !== null && lossPct >= 2 ? `, ${lossPct}% below CoinGecko price` : ''
    const routePart = route.length > 0 ? ` via ${route.join(' → ')}` : ''
    return {
      status: 'ok',
      probeUsd,
      outUsd,
      priceImpactPct,
      lossPct,
      route,
      summary: `Jupiter exit quote: $${probeUsd} of ${input.symbol} routes to ~$${outUsd.toFixed(2)} ${outSymbol}${impactPart}${lossPart}${routePart}.`,
    }
  } catch {
    return notChecked('Not checked: Jupiter quote timed out.')
  } finally {
    clearTimeout(timer)
  }
}

export async function sellProbeCheck(ctx: Ctx, input: SellProbeInput): Promise<SellProbeCheck> {
  return memo(`sell-probe:${input.mint}`, CACHE_MS, () => runSellProbe(ctx, input), (v) => v.status !== 'not_checked')
}
