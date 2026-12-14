import {
  ATTRIBUTION,
  type RiskVerdict,
  type SwapBlockReason,
  type SwapBuildResponse,
  type SwapExitQuote,
  type SwapGuard,
  type SwapQuoteResponse,
  type SwapValuation,
  type XRayResponse,
} from './contract.ts'
import type { Ctx } from './ctx.ts'
import { DEFAULT_JUPITER_BASE, sessionSecret } from './env.ts'
import { SKR_MINT, USDC_MINT, WRAPPED_SOL_MINT, bytesToBase64Url, hmacSha256, isSolanaAddress } from './solana.ts'
import type { UpstreamResult } from './upstream.ts'
import { HttpError, clamp, fmtUsd, num, round, timingSafeEqual, withDeadline } from './util.ts'
import { transferTaxPct } from './scoring.ts'
import { recentXRay } from './xray.ts'

type Json = Record<string, any>

const NET = '/onchain/networks/solana'
const FAILED: UpstreamResult<Json> = { ok: false, state: 'unavailable', status: 0 }

/** Deep, canonical assets that do not need a rug check. */
const MAJORS = new Set([
  WRAPPED_SOL_MINT,
  USDC_MINT,
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
])

/**
 * Tokens the app offers to pay with (or receive) beside the majors. Unlike a major, SKR is still X-Rayed when the
 * other side is a major; against a long-tail token, the long-tail token is the side that gets checked.
 */
const PAY_WITH = new Set([SKR_MINT])

/** From this much worse than CoinGecko's on-chain price, the guard warns. */
export const FAIR_WARN_PCT = 2
/** From this much worse, a buy needs an explicit override. A sell only warns: see buildGuard. */
export const FAIR_OVERRIDE_PCT = 5
/** Below this value (USD at CoinGecko's price) on either leg, rounding swamps the comparison: no check. */
export const FAIR_MIN_LEG_USD = 1
/** Below this many base units of output, integer rounding alone can move the price by 0.1% or more: no check. */
export const FAIR_MIN_OUT_UNITS = 1000
/** Buys at or above this Jupiter price impact are paused so the user can retry a smaller amount. Sells are never blocked. */
export const EXTREME_IMPACT_BLOCK_PCT = 50
/** Buys whose immediate reverse exit quote loses at least this much round-trip are paused. Sells are never blocked. */
export const EXTREME_ROUNDTRIP_LOSS_BLOCK_PCT = 90
/** Timeout for the reverse exit quote check on a buy quote. */
const EXIT_QUOTE_TIMEOUT_MS = 5_000

/** Compact exit check sealed with the quote so /quote and /build enforce the exact same decision. */
export interface SealedExitCheck {
  status: SwapExitQuote['status']
  roundTripLossPct: number | null
}

/** A trade valued at CoinGecko's on-chain USD prices, next to what the route actually gives. */
export interface FairPrice {
  /** What the user pays, at CoinGecko's price for the input token. */
  inUsd: number
  /** What the user receives, at CoinGecko's price for the output token. */
  outUsd: number
  /**
   * How much worse this route is than CoinGecko's prices, in percent: paying more for the token on a buy, receiving
   * less for it on a sell. Negative when the route beats CoinGecko's price.
   */
  premiumPct: number
}

/** The guard as /v1/swap/quote returns it: the contract's SwapGuard plus the CoinGecko fair-price check. */
export type FairSwapGuard = SwapGuard & {
  /** `FairPrice.premiumPct`; null when the pair is majors-only (not checked) or CoinGecko had no fresh price for a side. */
  premiumVsCoinGeckoPct: number | null
  fairInUsd: number | null
  fairOutUsd: number | null
}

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
  /** The trade at CoinGecko's on-chain prices; null or missing when not measured. */
  fair?: FairPrice | null
  /** Reverse exit quote for this exact buy amount; null or missing on sells or majors-only pairs. */
  exitCheck?: SealedExitCheck | null
  /** Valuation consistency status between Jupiter impact and reference pricing. */
  valuationStatus?: SwapValuation['status']
}

/** Turns the X-Ray verdict plus the size of this specific trade into a go / warn / stop decision. */
export function buildGuard(input: GuardInput): FairSwapGuard {
  const { xray, buyingRisk, priceImpactPct, tradeUsd, slippageBps } = input
  const fair = input.fair ?? null
  const exitCheck = input.exitCheck ?? null
  const warnings: string[] = []
  let requiresOverride = false
  let blocked = false
  let blockReason: SwapBlockReason | null = null
  let exitUnverified = false
  const setBlocked = (reason: SwapBlockReason) => {
    blocked = true
    if (blockReason === null) blockReason = reason
  }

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
      const frozen = xray.security.extensions.some((e) => e.id === 'non_transferable' || e.id === 'default_frozen')
      const tax = Math.max(0, ...xray.security.extensions.map((e) => transferTaxPct(e) ?? 0))
      if (unsellable || frozen) {
        warnings.push(`${sym} looks unsellable — MintLens will not build this buy.`)
        setBlocked('unsellable')
      } else if (tax >= 30) {
        warnings.push(`${sym} takes a ${round(tax, 2)}% tax on every transfer — MintLens will not build this buy.`)
        setBlocked('transfer_tax')
      }
    }
    for (const flag of xray.risk.criticalFlags.slice(0, 3)) warnings.push(flag)
  }

  if (priceImpactPct !== null) {
    if (buyingRisk && priceImpactPct >= EXTREME_IMPACT_BLOCK_PCT) {
      warnings.push(`Extreme price impact (${round(priceImpactPct, 1)}%) — MintLens paused this buy. Try a smaller amount or check the X-Ray.`)
      requiresOverride = true
      setBlocked('extreme_impact')
    } else if (priceImpactPct >= 15) {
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

  // Reverse exit quote for this exact buy amount: pauses buys with no exit route or wipeout round-trip loss,
  // while leaving the sell/exit side open for existing holders.
  if (buyingRisk && exitCheck) {
    if (exitCheck.status === 'no_route') {
      warnings.push('No Jupiter exit route was found to sell this buy amount back — MintLens paused this buy. Try a smaller amount.')
      requiresOverride = true
      setBlocked('no_exit_route')
    } else if (exitCheck.status === 'ok' && exitCheck.roundTripLossPct !== null) {
      if (exitCheck.roundTripLossPct >= EXTREME_ROUNDTRIP_LOSS_BLOCK_PCT) {
        warnings.push(`Immediate exit quote for this amount loses ${round(exitCheck.roundTripLossPct, 1)}% round-trip — MintLens paused this buy. Try a smaller amount.`)
        requiresOverride = true
        setBlocked('extreme_roundtrip_loss')
      } else if (exitCheck.roundTripLossPct >= 15) {
        warnings.push(`Immediate exit quote for this amount loses ${round(exitCheck.roundTripLossPct, 1)}% round-trip.`)
        requiresOverride = true
      } else if (exitCheck.roundTripLossPct >= 5) {
        warnings.push(`Immediate exit quote for this amount loses ${round(exitCheck.roundTripLossPct, 1)}% round-trip.`)
      }
    } else if (exitCheck.status === 'unavailable') {
      warnings.push('Immediate exit quote could not be verified right now — retry the quote or confirm before buying.')
      requiresOverride = true
      exitUnverified = true
    }
  }

  if (input.valuationStatus === 'conflict') {
    warnings.push('Jupiter price impact conflicts with CoinGecko reference pricing — output value cannot be reliably verified.')
    requiresOverride = true
  }

  // Jupiter's price impact is measured against its own route. CoinGecko's on-chain price is an outside reference:
  // a route through a thin or skewed pool shows up here even when the impact looks small. The reference can lag by
  // up to a minute, so only buys are gated on it: an exit (sell) is warned, never held back behind the override.
  if (fair && fair.premiumPct >= FAIR_WARN_PCT) {
    // Rounded down, so the text never says 5% for a premium that stays under the override threshold.
    const pct = Math.floor(fair.premiumPct * 10) / 10
    const sym = xray?.token.symbol ?? 'this token'
    warnings.push(
      buyingRisk
        ? `This route pays ${pct}% more than CoinGecko's on-chain price for ${sym}.`
        : `You would receive ${pct}% less than CoinGecko's on-chain price for ${sym}.`,
    )
    if (buyingRisk && fair.premiumPct >= FAIR_OVERRIDE_PCT) requiresOverride = true
  }

  return {
    verdict,
    score,
    priceImpactPct,
    liquiditySharePct,
    slippageBps,
    warnings: [...new Set(warnings)],
    requiresOverride,
    blocked,
    blockReason,
    ...(exitUnverified ? { exitUnverified: true } : {}),
    premiumVsCoinGeckoPct: fair ? fair.premiumPct : null,
    fairInUsd: fair ? fair.inUsd : null,
    fairOutUsd: fair ? fair.outUsd : null,
  }
}

/** 0 = major, 1 = pay-with token (SKR), 2 = long tail. */
function rankOf(mint: string): number {
  return MAJORS.has(mint) ? 0 : PAY_WITH.has(mint) ? 1 : 2
}

/** The side of the trade that gets the rug check: the riskier one, and the output when both are long-tail. */
function riskSide(inputMint: string, outputMint: string): { mint: string; buying: boolean } | null {
  const input = rankOf(inputMint)
  const output = rankOf(outputMint)
  if (input === 0 && output === 0) return null
  return output >= input ? { mint: outputMint, buying: true } : { mint: inputMint, buying: false }
}

interface PricedToken {
  priceUsd: number
  decimals: number
}

/** Known decimals of the majors and SKR, in case CoinGecko leaves them out. */
const KNOWN_DECIMALS: Record<string, number> = {
  [WRAPPED_SOL_MINT]: 9,
  [USDC_MINT]: 6,
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 6,
  [SKR_MINT]: 6,
}

/**
 * CoinGecko's on-chain USD price and decimals for both mints, in one call. A side without a fresh price is missing:
 * an expired copy served while CoinGecko is down is not used to judge a live quote.
 */
async function loadPrices(ctx: Ctx, inputMint: string, outputMint: string): Promise<Map<string, PricedToken>> {
  const prices = new Map<string, PricedToken>()
  const res = await withDeadline(ctx.cg.get<Json>(`${NET}/tokens/multi/${inputMint},${outputMint}`, { ttl: 10 }), ctx.sourceTimeoutMs, FAILED)
  if (!res.ok || res.stale) return prices
  const rows: Json[] = Array.isArray(res.data?.data) ? res.data.data : []
  for (const row of rows) {
    const attrs: Json = row?.attributes ?? {}
    const mint = String(attrs.address ?? '')
    const priceUsd = num(attrs.price_usd)
    const decimals = num(attrs.decimals) ?? KNOWN_DECIMALS[mint] ?? null
    if (!mint || priceUsd === null || priceUsd <= 0 || decimals === null || decimals < 0 || decimals > 18) continue
    prices.set(mint, { priceUsd, decimals })
  }
  return prices
}

/**
 * Values both legs of a quote at CoinGecko's prices. Null when either side has no price, or the trade is too small to
 * compare honestly (a dust leg, or an output so few base units that rounding alone moves the price).
 */
export function fairPriceOf(
  amounts: { inAmount: string; outAmount: string },
  input: PricedToken | undefined,
  output: PricedToken | undefined,
  selling: boolean,
): FairPrice | null {
  if (!input || !output) return null
  const inUsd = (Number(amounts.inAmount) / 10 ** input.decimals) * input.priceUsd
  const outUsd = (Number(amounts.outAmount) / 10 ** output.decimals) * output.priceUsd
  if (!Number.isFinite(inUsd) || !Number.isFinite(outUsd) || inUsd <= 0 || outUsd <= 0) return null
  if (inUsd < FAIR_MIN_LEG_USD || outUsd < FAIR_MIN_LEG_USD || Number(amounts.outAmount) < FAIR_MIN_OUT_UNITS) return null
  // A buy pays inUsd for tokens CoinGecko values at outUsd; a sell gives up inUsd of tokens for outUsd.
  const premiumPct = selling ? (1 - outUsd / inUsd) * 100 : (inUsd / outUsd - 1) * 100
  return { inUsd: round(inUsd, 4), outUsd: round(outUsd, 4), premiumPct: round(premiumPct, 2) }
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

/** How long a quote may be built after it was issued. */
const QUOTE_TTL_SECONDS = 300
/** Where the seal rides inside the otherwise opaque quote the app hands back. */
const SEAL_FIELD = '_mintlens'

/** Shared price-impact parser so /v1/swap/quote and /v1/swap/build always feed identical numbers into buildGuard. */
function priceImpactOf(quote: Json): number | null {
  const impact = num(quote.priceImpactPct)
  return impact === null ? null : round(Math.abs(impact) * 100, 3)
}

/**
 * Computes source-attributed USD valuation for a quote without ever fabricating "$0" from
 * `inUsd * (1 - priceImpact)`. Flags severe conflicts between Jupiter's reported impact and
 * CoinGecko's reference valuation explicitly.
 */
export function buildValuation(input: {
  checked: boolean
  tradeUsd: number | null
  priceImpactPct: number | null
  inAmount: string
  outAmount: string
  inputToken: PricedToken | undefined
  outputToken: PricedToken | undefined
}): SwapValuation {
  const { checked, tradeUsd, priceImpactPct, inAmount, outAmount, inputToken, outputToken } = input
  const rawCgIn = inputToken ? (Number(inAmount) / 10 ** inputToken.decimals) * inputToken.priceUsd : null
  const rawCgOut = outputToken ? (Number(outAmount) / 10 ** outputToken.decimals) * outputToken.priceUsd : null
  const cgInUsd = rawCgIn !== null && Number.isFinite(rawCgIn) && rawCgIn > 0 ? round(rawCgIn, 2) : null
  const cgOutUsd = rawCgOut !== null && Number.isFinite(rawCgOut) && rawCgOut > 0 ? round(rawCgOut, 2) : null
  const inUsd = cgInUsd ?? (tradeUsd !== null && Number.isFinite(tradeUsd) ? round(tradeUsd, 2) : null)

  if (priceImpactPct !== null && priceImpactPct >= EXTREME_IMPACT_BLOCK_PCT) {
    // Jupiter claims >=50% impact while CoinGecko values the received quantity near or above half the input: conflicting signals.
    if (cgOutUsd !== null && cgInUsd !== null && cgInUsd > 0 && cgOutUsd / cgInUsd >= 0.5) {
      return {
        status: 'conflict',
        source: null,
        inUsd,
        refOutUsd: cgOutUsd,
        note: `Cannot value reliably: Jupiter reports ${round(priceImpactPct, 1)}% price impact while CoinGecko prices this received amount at ${fmtUsd(cgOutUsd)}.`,
      }
    }
    return {
      status: 'unavailable',
      source: null,
      inUsd,
      refOutUsd: cgOutUsd,
      note: `Cannot value reliably: Jupiter reports ${round(priceImpactPct, 1)}% price impact.`,
    }
  }

  if (cgOutUsd !== null) {
    return { status: 'ok', source: 'coingecko', inUsd, refOutUsd: cgOutUsd, note: null }
  }
  if (!checked && tradeUsd !== null && Number.isFinite(tradeUsd)) {
    const est = round(tradeUsd * (1 - (priceImpactPct ?? 0) / 100), 2)
    return { status: 'ok', source: 'jupiter', inUsd, refOutUsd: est, note: null }
  }
  return {
    status: 'unavailable',
    source: null,
    inUsd,
    refOutUsd: null,
    note: 'CoinGecko reference price is unavailable for one or both sides of this quote.',
  }
}

/**
 * Reverse-quotes selling the exact quoted buy output immediately back into the buy's input asset,
 * measuring real round-trip exitability for this specific trade size. Never throws.
 */
async function quoteReverseExit(
  ctx: Ctx,
  input: {
    buyInputMint: string
    buyOutputMint: string
    buyInAmount: string
    buyOutAmount: string
    slippageBps: number
    inputToken: PricedToken | undefined
    tradeUsd: number | null
  },
): Promise<SwapExitQuote> {
  const unavailable = (summary: string): SwapExitQuote => ({
    status: 'unavailable',
    outputMint: input.buyInputMint,
    outAmount: null,
    outUsd: null,
    priceImpactPct: null,
    roundTripLossPct: null,
    route: [],
    summary,
  })
  if (!/^[1-9]\d{0,19}$/.test(input.buyOutAmount)) {
    return unavailable('Reverse exit quote skipped: quoted output amount is zero.')
  }
  const url = new URL(`${jupiterBase(ctx)}/swap/v1/quote`)
  url.searchParams.set('inputMint', input.buyOutputMint)
  url.searchParams.set('outputMint', input.buyInputMint)
  url.searchParams.set('amount', input.buyOutAmount)
  url.searchParams.set('slippageBps', String(input.slippageBps))
  url.searchParams.set('restrictIntermediateTokens', 'true')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), EXIT_QUOTE_TIMEOUT_MS)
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
          status: 'no_route',
          outputMint: input.buyInputMint,
          outAmount: null,
          outUsd: 0,
          priceImpactPct: null,
          roundTripLossPct: 100,
          route: [],
          summary: 'Jupiter found no exit route to sell this buy amount back.',
        }
      }
      return unavailable('Could not verify an immediate exit quote right now.')
    }
    // Defensive check: ensure the reverse quote actually matches the reversed pair.
    if (
      parsed.inputMint !== input.buyOutputMint ||
      parsed.outputMint !== input.buyInputMint ||
      typeof parsed.outAmount !== 'string' ||
      !/^\d+$/.test(parsed.outAmount)
    ) {
      return unavailable('Could not verify an immediate exit quote right now.')
    }
    const inUnits = Number(input.buyInAmount)
    const revOutUnits = Number(parsed.outAmount)
    if (!Number.isFinite(inUnits) || inUnits <= 0 || !Number.isFinite(revOutUnits) || revOutUnits < 0) {
      return unavailable('Reverse exit quote returned an unreadable amount.')
    }
    const roundTripLossPct = round((1 - revOutUnits / inUnits) * 100, 1)
    const outUsd = input.inputToken
      ? round((revOutUnits / 10 ** input.inputToken.decimals) * input.inputToken.priceUsd, 2)
      : input.tradeUsd !== null
        ? round((revOutUnits / inUnits) * input.tradeUsd, 2)
        : null
    const revImpact = priceImpactOf(parsed)
    const route: string[] = Array.isArray(parsed.routePlan)
      ? [...new Set((parsed.routePlan as Json[]).map((leg) => String(leg?.swapInfo?.label ?? '')).filter(Boolean))]
      : []
    const lossNote = roundTripLossPct > 0 ? ` (${roundTripLossPct}% round-trip loss)` : ''
    return {
      status: 'ok',
      outputMint: input.buyInputMint,
      outAmount: parsed.outAmount,
      outUsd,
      priceImpactPct: revImpact,
      roundTripLossPct,
      route,
      summary: `Reverse exit quote returns ${outUsd !== null ? `~${fmtUsd(outUsd)}` : 'a route'}${lossNote}.`,
    }
  } catch {
    return unavailable('Reverse exit quote timed out.')
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The fields the guard, the price and the user's minimum output depend on, in a fixed order. The fair-price check,
 * reverse exit check and valuation status made when the quote was issued are sealed with it, so the build step
 * enforces the exact same guard decision the user saw and a client cannot weaken it.
 */
function sealInput(
  quote: Json,
  expiry: number,
  fair: FairPrice | null,
  exitCheck: SealedExitCheck | null,
  valuationStatus: SwapValuation['status'] | null,
): string {
  const fields = [quote.inputMint, quote.outputMint, quote.inAmount, quote.outAmount, quote.otherAmountThreshold, quote.swapMode, quote.slippageBps, quote.priceImpactPct, quote.swapUsdValue, quote.platformFee ?? null, quote.routePlan ?? null]
  let out = `swap-quote:${expiry}:${JSON.stringify(fields)}`
  if (fair) out += `:fair:${JSON.stringify([fair.inUsd, fair.outUsd, fair.premiumPct])}`
  if (exitCheck) out += `:exit:${JSON.stringify([exitCheck.status, exitCheck.roundTripLossPct])}`
  if (valuationStatus === 'conflict') out += `:val:${valuationStatus}`
  return out
}

async function sealQuote(
  ctx: Ctx,
  quote: Json,
  fair: FairPrice | null,
  exitCheck: SealedExitCheck | null,
  valuationStatus: SwapValuation['status'] | null,
): Promise<Json> {
  const expiry = Math.floor(Date.now() / 1000) + QUOTE_TTL_SECONDS
  const tag = bytesToBase64Url(await hmacSha256(sessionSecret(ctx.env), sealInput(quote, expiry, fair, exitCheck, valuationStatus)))
  return {
    ...quote,
    [SEAL_FIELD]: {
      expiry,
      tag,
      ...(fair ? { fair } : {}),
      ...(exitCheck ? { exit: exitCheck } : {}),
      ...(valuationStatus === 'conflict' ? { val: valuationStatus } : {}),
    },
  }
}

function fairFromSeal(value: unknown): FairPrice | null {
  const fair = value as Json | null | undefined
  if (!fair || typeof fair !== 'object') return null
  const inUsd = num(fair.inUsd)
  const outUsd = num(fair.outUsd)
  const premiumPct = num(fair.premiumPct)
  return inUsd === null || outUsd === null || premiumPct === null ? null : { inUsd, outUsd, premiumPct }
}

function exitFromSeal(value: unknown): SealedExitCheck | null {
  const exit = value as Json | null | undefined
  if (!exit || typeof exit !== 'object') return null
  const status = exit.status
  if (status !== 'ok' && status !== 'no_route' && status !== 'unavailable') return null
  const loss = exit.roundTripLossPct === null ? null : num(exit.roundTripLossPct)
  if (exit.roundTripLossPct !== null && loss === null) return null
  return { status, roundTripLossPct: loss }
}

/** The quote exactly as Jupiter issued it, once its seal shows MintLens screened it unedited and recently. */
async function unsealQuote(
  ctx: Ctx,
  sealed: Json,
): Promise<{ quote: Json; fair: FairPrice | null; exitCheck: SealedExitCheck | null; valuationStatus: SwapValuation['status'] | null }> {
  const { [SEAL_FIELD]: seal, ...quote } = sealed
  const expiry = Number(seal?.expiry)
  if (!seal || typeof seal.tag !== 'string' || !Number.isFinite(expiry)) throw new HttpError(403, 'This quote was not issued by MintLens. Get a fresh quote.', 'quote_tampered')
  // A seal that names a fair-price or exit check must carry a well-formed one; a mangled one fails the tag below.
  const fair = seal.fair === undefined ? null : fairFromSeal(seal.fair)
  if (seal.fair !== undefined && !fair) throw new HttpError(403, 'This quote was changed after MintLens checked it. Get a fresh quote.', 'quote_tampered')
  const exitCheck = seal.exit === undefined ? null : exitFromSeal(seal.exit)
  if (seal.exit !== undefined && !exitCheck) throw new HttpError(403, 'This quote was changed after MintLens checked it. Get a fresh quote.', 'quote_tampered')
  const valuationStatus = seal.val === undefined ? null : seal.val === 'conflict' ? ('conflict' as const) : null
  if (seal.val !== undefined && !valuationStatus) throw new HttpError(403, 'This quote was changed after MintLens checked it. Get a fresh quote.', 'quote_tampered')
  const expected = bytesToBase64Url(await hmacSha256(sessionSecret(ctx.env), sealInput(quote, expiry, fair, exitCheck, valuationStatus)))
  if (!timingSafeEqual(expected, seal.tag)) throw new HttpError(403, 'This quote was changed after MintLens checked it. Get a fresh quote.', 'quote_tampered')
  if (expiry * 1000 < Date.now()) throw new HttpError(410, 'This quote expired. Get a fresh quote.', 'quote_expired')
  return { quote, fair, exitCheck, valuationStatus }
}

export async function buildSwapQuote(ctx: Ctx, params: URLSearchParams): Promise<SwapQuoteResponse> {
  const { inputMint, outputMint, amount } = validatePair(params.get('inputMint'), params.get('outputMint'), params.get('amount'))
  // Majors-only pairs are neither X-Rayed nor priced against CoinGecko: nothing about them is long-tail.
  const checked = riskSide(inputMint, outputMint) !== null
  const pricesWork = checked ? loadPrices(ctx, inputMint, outputMint) : Promise.resolve(new Map<string, PricedToken>())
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

  const priceImpactPct = priceImpactOf(quote)
  const tradeUsd = num(quote.swapUsdValue)
  const prices = await pricesWork
  const inputToken = prices.get(inputMint)
  const outputToken = prices.get(outputMint)
  const fair = checked ? fairPriceOf(quote as { inAmount: string; outAmount: string }, inputToken, outputToken, !buying) : null
  const valuation = buildValuation({
    checked,
    tradeUsd,
    priceImpactPct,
    inAmount: quote.inAmount,
    outAmount: quote.outAmount,
    inputToken,
    outputToken,
  })
  const exitQuote =
    checked && buying
      ? await quoteReverseExit(ctx, {
          buyInputMint: inputMint,
          buyOutputMint: outputMint,
          buyInAmount: quote.inAmount,
          buyOutAmount: quote.outAmount,
          slippageBps,
          inputToken,
          tradeUsd,
        })
      : null
  const exitCheck: SealedExitCheck | null = exitQuote ? { status: exitQuote.status, roundTripLossPct: exitQuote.roundTripLossPct } : null
  const guard = buildGuard({
    xray,
    riskUnavailable: unavailable,
    buyingRisk: buying,
    priceImpactPct,
    tradeUsd,
    slippageBps,
    fair,
    exitCheck,
    valuationStatus: valuation.status,
  })
  const route: string[] = Array.isArray(quote.routePlan) ? [...new Set((quote.routePlan as Json[]).map((leg) => String(leg?.swapInfo?.label ?? '')).filter(Boolean))] : []

  return {
    inputMint,
    outputMint,
    inAmount: quote.inAmount,
    outAmount: quote.outAmount,
    minOutAmount: String(quote.otherAmountThreshold ?? quote.outAmount),
    inUsd: valuation.inUsd,
    outUsd: valuation.status === 'ok' ? valuation.refOutUsd : null,
    route,
    guard,
    valuation,
    exitQuote,
    // Sealed, so /v1/swap/build can tell this quote (and the guard computed for it) was not edited on the way back.
    quote: await sealQuote(ctx, quote, fair, exitCheck, valuation.status),
    attribution: ATTRIBUTION,
  }
}

export async function buildSwapTransaction(ctx: Ctx, body: { quote?: unknown; userPublicKey?: unknown; override?: unknown }): Promise<SwapBuildResponse> {
  if (!isSolanaAddress(body.userPublicKey)) throw new HttpError(400, 'userPublicKey must be a Solana address', 'bad_wallet')
  if (!body.quote || typeof body.quote !== 'object') throw new HttpError(400, 'quote is required', 'bad_quote')
  const { quote, fair, exitCheck, valuationStatus } = await unsealQuote(ctx, body.quote as Json)
  const { inputMint, outputMint } = validatePair(quote.inputMint, quote.outputMint, quote.inAmount)

  // The guard is re-evaluated here using the exact same inputs as /v1/swap/quote so a risky or paused buy
  // cannot be built by skipping the quote screen.
  const { xray, buying, unavailable } = await loadRiskXray(ctx, inputMint, outputMint)
  const guard = buildGuard({
    xray,
    riskUnavailable: unavailable,
    buyingRisk: buying,
    priceImpactPct: priceImpactOf(quote),
    tradeUsd: num(quote.swapUsdValue),
    slippageBps: num(quote.slippageBps) ?? 50,
    // The fair-price, reverse-exit and valuation checks made for this exact quote, carried in its seal.
    fair,
    exitCheck,
    valuationStatus: valuationStatus ?? undefined,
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
