import { ATTRIBUTION, type RiskVerdict, type SwapBuildResponse, type SwapGuard, type SwapQuoteResponse, type XRayResponse } from './contract.ts'
import type { Ctx } from './ctx.ts'
import { DEFAULT_JUPITER_BASE } from './env.ts'
import { USDC_MINT, WRAPPED_SOL_MINT, isSolanaAddress } from './solana.ts'
import { HttpError, clamp, num, round } from './util.ts'
import { recentXRay } from './xray.ts'

type Json = Record<string, any>

/** Deep, canonical assets that do not need a rug check. */
const MAJORS = new Set([
  WRAPPED_SOL_MINT,
  USDC_MINT,
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
])

function jupiterBase(ctx: Ctx): string {
  return (ctx.env.JUPITER_API_BASE?.trim() || DEFAULT_JUPITER_BASE).replace(/\/+$/, '')
}

function jupiterHeaders(ctx: Ctx, json = false): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (json) headers['Content-Type'] = 'application/json'
  const key = ctx.env.JUPITER_API_KEY?.trim()
  if (key) headers['x-api-key'] = key
  return headers
}

async function jupiterFetch(ctx: Ctx, url: string, init: RequestInit): Promise<Json> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 12_000)
  try {
    const res = await ctx.fetchFn(url, { ...init, signal: controller.signal })
    const text = await res.text()
    let parsed: Json | null = null
    try {
      parsed = JSON.parse(text) as Json
    } catch {
      parsed = null
    }
    if (!res.ok || !parsed) {
      const code = String(parsed?.errorCode ?? parsed?.error ?? '')
      if (res.status === 400 && /NO_ROUTES|COULD_NOT_FIND_ANY_ROUTE|TOKEN_NOT_TRADABLE/i.test(code)) {
        throw new HttpError(422, 'No swap route exists for this pair right now', 'no_route')
      }
      if (res.status === 429) throw new HttpError(503, 'Swap routing is busy. Try again in a moment.', 'swap_rate_limited')
      throw new HttpError(502, 'Swap routing is unavailable right now', 'swap_unavailable')
    }
    return parsed
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(502, 'Swap routing is unavailable right now', 'swap_unavailable')
  } finally {
    clearTimeout(timer)
  }
}

interface GuardInput {
  /** X-Ray of the long-tail side of the trade; null when both sides are majors or the X-Ray failed. */
  xray: XRayResponse | null
  /** True when the trade has a long-tail side but its X-Ray could not be computed. */
  riskUnavailable?: boolean
  buyingRisk: boolean
  priceImpactPct: number | null
  tradeUsd: number | null
  slippageBps: number
}

/** Turns the X-Ray verdict plus the size of this specific trade into a go / warn / stop decision. */
export function buildGuard(input: GuardInput): SwapGuard {
  const { xray, buyingRisk, priceImpactPct, tradeUsd, slippageBps } = input
  const warnings: string[] = []
  let requiresOverride = false
  let blocked = false

  // No data is never reported as safe: a missing X-Ray is UNKNOWN and needs an explicit override.
  const verdict: RiskVerdict = xray ? xray.risk.verdict : input.riskUnavailable ? 'UNKNOWN' : 'SAFE'
  const score = xray ? xray.risk.score : input.riskUnavailable ? 0 : 100
  if (!xray && input.riskUnavailable) {
    warnings.push('Risk data is unavailable right now, so this token could not be checked.')
    requiresOverride = true
  }
  const liquidity = xray?.market.liquidityUsd ?? null
  const liquiditySharePct = tradeUsd !== null && liquidity !== null && liquidity > 0 ? round((tradeUsd / liquidity) * 100, 2) : null

  if (xray) {
    const sym = xray.token.symbol
    if (verdict === 'DANGER') {
      warnings.push(`${sym} is rated HIGH RISK. ${xray.risk.summary}`)
      requiresOverride = true
    } else if (verdict === 'CAUTION') {
      warnings.push(`${sym} is rated CAUTION. ${xray.risk.summary}`)
    } else if (verdict === 'UNKNOWN') {
      warnings.push(`CoinGecko has no market data for ${sym} yet.`)
      requiresOverride = true
    }
    if (buyingRisk) {
      const unsellable = xray.security.honeypot === true || xray.risk.checks.some((c) => c.id === 'no_sells')
      const frozen = xray.security.extensions.some((e) => e.id === 'non_transferable')
      if (unsellable || frozen) {
        warnings.push(`${sym} looks unsellable — MintLens will not build this buy.`)
        blocked = true
      }
    }
    for (const flag of xray.risk.criticalFlags.slice(0, 3)) warnings.push(flag)
  }

  if (priceImpactPct !== null) {
    if (priceImpactPct >= 15) {
      warnings.push(`Price impact ${round(priceImpactPct, 1)}% — you would lose most of this trade to slippage.`)
      requiresOverride = true
    } else if (priceImpactPct >= 3) {
      warnings.push(`Price impact ${round(priceImpactPct, 1)}% — the pool is too shallow for this size.`)
      requiresOverride = requiresOverride || priceImpactPct >= 5
    }
  }
  if (liquiditySharePct !== null && liquiditySharePct >= 2) {
    // Against a drained pool the share runs into the millions of percent: say what it means instead.
    warnings.push(liquiditySharePct >= 100 ? 'This trade is larger than all the DEX liquidity left for the token.' : `This trade is ${liquiditySharePct}% of all DEX liquidity for the token.`)
  }

  return { verdict, score, priceImpactPct, liquiditySharePct, slippageBps, warnings: [...new Set(warnings)], requiresOverride, blocked }
}

function riskSide(inputMint: string, outputMint: string): { mint: string; buying: boolean } | null {
  if (!MAJORS.has(outputMint)) return { mint: outputMint, buying: true }
  if (!MAJORS.has(inputMint)) return { mint: inputMint, buying: false }
  return null
}

async function loadRiskXray(ctx: Ctx, inputMint: string, outputMint: string): Promise<{ xray: XRayResponse | null; buying: boolean; unavailable: boolean }> {
  const side = riskSide(inputMint, outputMint)
  if (!side) return { xray: null, buying: false, unavailable: false }
  try {
    const xray = await recentXRay(ctx, side.mint)
    return { xray, buying: side.buying, unavailable: xray === null }
  } catch {
    return { xray: null, buying: side.buying, unavailable: true }
  }
}

function validatePair(inputMint: unknown, outputMint: unknown, amount: unknown): { inputMint: string; outputMint: string; amount: string } {
  if (!isSolanaAddress(inputMint) || !isSolanaAddress(outputMint)) throw new HttpError(400, 'inputMint and outputMint must be Solana token addresses', 'bad_mint')
  if (inputMint === outputMint) throw new HttpError(400, 'Choose two different tokens', 'same_mint')
  if (typeof amount !== 'string' || !/^[1-9]\d{0,19}$/.test(amount)) throw new HttpError(400, 'amount must be a positive integer in base units', 'bad_amount')
  return { inputMint, outputMint, amount }
}

export async function buildSwapQuote(ctx: Ctx, params: URLSearchParams): Promise<SwapQuoteResponse> {
  const { inputMint, outputMint, amount } = validatePair(params.get('inputMint'), params.get('outputMint'), params.get('amount'))
  const { xray, buying, unavailable } = await loadRiskXray(ctx, inputMint, outputMint)

  const requested = num(params.get('slippageBps'))
  // Majors-only pairs are deep; long-tail pairs use the slippage the X-Ray recommends for their liquidity.
  const slippageBps = requested !== null ? clamp(Math.round(requested), 10, 5000) : xray ? xray.risk.recommendedSlippageBps : 50

  const url = new URL(`${jupiterBase(ctx)}/swap/v1/quote`)
  url.searchParams.set('inputMint', inputMint)
  url.searchParams.set('outputMint', outputMint)
  url.searchParams.set('amount', amount)
  url.searchParams.set('slippageBps', String(slippageBps))
  url.searchParams.set('restrictIntermediateTokens', 'true')
  const quote = await jupiterFetch(ctx, url.toString(), { method: 'GET', headers: jupiterHeaders(ctx) })
  if (typeof quote.outAmount !== 'string' || typeof quote.inAmount !== 'string') throw new HttpError(502, 'Swap routing is unavailable right now', 'swap_unavailable')

  const impact = num(quote.priceImpactPct)
  const priceImpactPct = impact === null ? null : round(Math.abs(impact) * 100, 3)
  const tradeUsd = num(quote.swapUsdValue)
  const guard = buildGuard({ xray, riskUnavailable: unavailable, buyingRisk: buying, priceImpactPct, tradeUsd, slippageBps })
  const route: string[] = Array.isArray(quote.routePlan) ? [...new Set((quote.routePlan as Json[]).map((leg) => String(leg?.swapInfo?.label ?? '')).filter(Boolean))] : []

  return {
    inputMint,
    outputMint,
    inAmount: quote.inAmount,
    outAmount: quote.outAmount,
    minOutAmount: String(quote.otherAmountThreshold ?? quote.outAmount),
    inUsd: tradeUsd === null ? null : round(tradeUsd, 2),
    outUsd: tradeUsd === null ? null : round(tradeUsd * (1 - (priceImpactPct ?? 0) / 100), 2),
    route,
    guard,
    quote,
    attribution: ATTRIBUTION,
  }
}

export async function buildSwapTransaction(ctx: Ctx, body: { quote?: unknown; userPublicKey?: unknown; override?: unknown }): Promise<SwapBuildResponse> {
  if (!isSolanaAddress(body.userPublicKey)) throw new HttpError(400, 'userPublicKey must be a Solana address', 'bad_wallet')
  const quote = body.quote as Json | null
  if (!quote || typeof quote !== 'object') throw new HttpError(400, 'quote is required', 'bad_quote')
  const { inputMint, outputMint } = validatePair(quote.inputMint, quote.outputMint, quote.inAmount)

  // The guard is re-evaluated here so a risky swap cannot be built by skipping the quote screen.
  const { xray, buying, unavailable } = await loadRiskXray(ctx, inputMint, outputMint)
  const impact = num(quote.priceImpactPct)
  const guard = buildGuard({
    xray,
    riskUnavailable: unavailable,
    buyingRisk: buying,
    priceImpactPct: impact === null ? null : Math.abs(impact) * 100,
    tradeUsd: num(quote.swapUsdValue),
    slippageBps: num(quote.slippageBps) ?? 50,
  })
  if (guard.blocked) throw new HttpError(403, guard.warnings[0] ?? 'MintLens blocked this swap', 'swap_blocked')
  if (guard.requiresOverride && body.override !== true) throw new HttpError(409, 'This swap needs an explicit risk override', 'override_required')

  const result = await jupiterFetch(ctx, `${jupiterBase(ctx)}/swap/v1/swap`, {
    method: 'POST',
    headers: jupiterHeaders(ctx, true),
    body: JSON.stringify({ quoteResponse: quote, userPublicKey: body.userPublicKey, dynamicComputeUnitLimit: true, wrapAndUnwrapSol: true }),
  })
  if (typeof result.swapTransaction !== 'string') throw new HttpError(502, 'Swap routing is unavailable right now', 'swap_unavailable')
  return { transaction: result.swapTransaction, lastValidBlockHeight: num(result.lastValidBlockHeight) }
}
