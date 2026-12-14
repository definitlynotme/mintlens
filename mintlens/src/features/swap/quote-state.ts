import type { SwapQuoteResponse } from '@/lib/api/contract'

export type SwapSide = 'buy' | 'sell'

export interface LiveSwapIntent {
  mint: string
  side: SwapSide
  inputMint: string
  outputMint: string
  /** Exact base-unit amount computed from the live (undebounced) input field right now, or null if empty/invalid. */
  baseAmount: string | null
}

export interface ConfirmedSwapTerms {
  signature: string
  minOutAmount: string
}

export type ActiveQuoteResult =
  | { active: SwapQuoteResponse; staleReason: 'none' }
  | { active: null; staleReason: 'empty' | 'updating' | 'mismatch' | 'expired' | 'error' }

export type PreBuildCheck =
  { ok: true } | { ok: false; reason: 'stale' | 'expired' | 'blocked' | 'override_required'; message: string }

export interface SwapAssetIdentity {
  mint: string
  symbol: string
  shortMint: string
  listed: boolean | null
  statusLabel: string
  shortStatus: string
}

export type BalanceCheckStatus = 'idle' | 'checking' | 'sufficient' | 'shortfall' | 'unknown'

export type SwapCtaMode =
  | 'blocked'
  | 'wrong_network'
  | 'edit_amount'
  | 'retry_quote'
  | 'updating'
  | 'empty'
  | 'needs_override'
  | 'checking_balance'
  | 'recheck_balance'
  | 'swap'

export interface SwapCtaState {
  mode: SwapCtaMode
  disabled: boolean
  label: string
}

export function describeSwapAsset({
  listed,
  mint,
  shortMint,
  symbol,
}: {
  listed: boolean | null
  mint: string
  shortMint: string
  symbol: string
}): SwapAssetIdentity {
  const statusLabel = listed === true ? 'CoinGecko listed' : listed === false ? 'Unlisted' : 'Checking listing'
  const shortStatus = listed === true ? 'listed' : listed === false ? 'unlisted' : 'checking'
  return { mint, symbol, shortMint, listed, statusLabel, shortStatus }
}

/** True when input and output carry the same ticker symbol but point to different Solana contract addresses. */
export function isSameTickerSwap(
  input: Pick<SwapAssetIdentity, 'mint' | 'symbol'>,
  output: Pick<SwapAssetIdentity, 'mint' | 'symbol'>,
): boolean {
  return (
    input.mint !== output.mint &&
    input.symbol.trim().length > 0 &&
    input.symbol.trim().toUpperCase() === output.symbol.trim().toUpperCase()
  )
}

/** True when a quote error indicates no routable swap path for the current pair/amount. */
export function isNoRouteQuoteError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = 'code' in error && typeof error.code === 'string' ? error.code : ''
  if (code === 'no_route' || code === 'route_not_found' || code === 'no_routes_found') return true
  const message = 'message' in error && typeof error.message === 'string' ? error.message.toLowerCase() : ''
  return (
    message.includes('no swap route') || message.includes('no route') || message.includes('could not find any route')
  )
}

export function resolveSwapCta({
  balanceStatus,
  blocked,
  isConnected,
  isNoRoute,
  needsOverride,
  onMainnet,
  shortfall,
  side,
  staleReason,
}: {
  balanceStatus?: BalanceCheckStatus
  blocked: boolean
  isConnected: boolean
  isNoRoute: boolean
  needsOverride: boolean
  onMainnet: boolean
  shortfall: string | null
  side: SwapSide
  staleReason: ActiveQuoteResult['staleReason']
}): SwapCtaState {
  const effectiveBalance: BalanceCheckStatus = balanceStatus ?? (shortfall ? 'shortfall' : 'idle')
  if (blocked) {
    return {
      mode: 'blocked',
      disabled: true,
      label: side === 'buy' ? 'Buy paused by risk guard' : 'Blocked by the risk guard',
    }
  }
  if (!onMainnet) {
    return {
      mode: 'wrong_network',
      disabled: true,
      label: 'Switch app to mainnet',
    }
  }
  if (staleReason === 'error') {
    return isNoRoute
      ? { mode: 'edit_amount', disabled: false, label: 'Change amount' }
      : { mode: 'retry_quote', disabled: false, label: 'Retry quote' }
  }
  if (staleReason === 'expired') {
    return { mode: 'retry_quote', disabled: false, label: 'Refresh expired quote' }
  }
  if (staleReason === 'updating' || staleReason === 'mismatch') {
    return { mode: 'updating', disabled: true, label: 'Updating quote…' }
  }
  if (staleReason === 'empty') {
    return { mode: 'empty', disabled: true, label: 'Enter an amount' }
  }
  if (needsOverride) {
    return {
      mode: 'needs_override',
      disabled: true,
      label:
        isConnected &&
        (effectiveBalance === 'checking' || effectiveBalance === 'shortfall' || effectiveBalance === 'unknown')
          ? 'Confirm warnings to continue'
          : isConnected
            ? 'Review in wallet'
            : 'Connect wallet & review',
    }
  }
  if (isConnected) {
    if (effectiveBalance === 'checking') {
      return { mode: 'checking_balance', disabled: true, label: 'Checking balance…' }
    }
    if (effectiveBalance === 'shortfall') {
      return { mode: 'recheck_balance', disabled: false, label: 'Recheck balance' }
    }
    if (effectiveBalance === 'unknown') {
      return { mode: 'recheck_balance', disabled: false, label: 'Balance unverified · Recheck' }
    }
  }
  return {
    mode: 'swap',
    disabled: false,
    label: isConnected ? 'Review in wallet' : 'Connect wallet & review',
  }
}

/** Reads the server-sealed quote expiry (ms since epoch), or null if the seal carries none. */
export function quoteExpiryMs(quote: Pick<SwapQuoteResponse, 'quote'> | null | undefined): number | null {
  if (!quote || !quote.quote || typeof quote.quote !== 'object') return null
  const seal = (quote.quote as Record<string, unknown>)._mintlens as Record<string, unknown> | undefined
  const expiry = Number(seal?.expiry)
  return Number.isFinite(expiry) && expiry > 0 ? expiry * 1000 : null
}

/** True when a quote has reached or passed its expiry (with a small safety buffer before signing). */
export function isQuoteExpired(
  quote: Pick<SwapQuoteResponse, 'quote'> | null | undefined,
  now = Date.now(),
  bufferMs = 5_000,
): boolean {
  const expiryMs = quoteExpiryMs(quote)
  return expiryMs !== null && expiryMs - bufferMs <= now
}

/** True only when the quote matches the exact live pair and base-unit input amount. */
export function quoteMatchesIntent(
  quote: SwapQuoteResponse | null | undefined,
  intent: LiveSwapIntent,
): quote is SwapQuoteResponse {
  if (!quote || intent.baseAmount === null) return false
  return (
    quote.inputMint === intent.inputMint &&
    quote.outputMint === intent.outputMint &&
    quote.inAmount === intent.baseAmount
  )
}

/**
 * Resolves whether a cached/returned quote is safe to display and act on for the current render frame.
 * Immediately invalidates stale quotes on the exact frame the user changes input, pair, or side,
 * rejects slow out-of-order responses, and rejects expired quotes.
 */
export function resolveActiveQuote({
  hasError = false,
  intent,
  isFetching = true,
  now = Date.now(),
  quote,
  settledBaseAmount,
}: {
  hasError?: boolean
  intent: LiveSwapIntent
  isFetching?: boolean
  now?: number
  quote: SwapQuoteResponse | null | undefined
  settledBaseAmount: string | null
}): ActiveQuoteResult {
  if (intent.baseAmount === null) return { active: null, staleReason: 'empty' }
  if (settledBaseAmount !== intent.baseAmount) return { active: null, staleReason: 'updating' }
  // Error state takes precedence over missing data once the active request finishes so UI stops spinning.
  if (hasError && !isFetching) return { active: null, staleReason: 'error' }
  if (!quote) return { active: null, staleReason: 'updating' }
  if (!quoteMatchesIntent(quote, intent)) return { active: null, staleReason: 'mismatch' }
  if (isQuoteExpired(quote, now)) return { active: null, staleReason: 'expired' }
  return { active: quote, staleReason: 'none' }
}

/**
 * Deterministic fingerprint binding user risk confirmation to the exact token, side, pair,
 * base-unit amount, guard verdict/warnings, slippage, valuation state, and reverse-exit state.
 */
export function riskTermsSignature(intent: LiveSwapIntent, quote: SwapQuoteResponse): string {
  const exitUnverified = quote.guard.exitUnverified === true || quote.exitQuote?.status === 'unavailable'
  const lossBucket =
    quote.exitQuote?.roundTripLossPct == null
      ? null
      : quote.exitQuote.roundTripLossPct >= 90
        ? '90+'
        : quote.exitQuote.roundTripLossPct >= 15
          ? '15+'
          : quote.exitQuote.roundTripLossPct >= 5
            ? '5+'
            : '<5'
  return JSON.stringify({
    mint: intent.mint,
    side: intent.side,
    inputMint: quote.inputMint,
    outputMint: quote.outputMint,
    inAmount: quote.inAmount,
    verdict: quote.guard.verdict,
    blocked: quote.guard.blocked,
    blockReason: quote.guard.blockReason ?? null,
    requiresOverride: quote.guard.requiresOverride,
    exitUnverified,
    slippageBps: quote.guard.slippageBps,
    valuationStatus: quote.valuation?.status ?? null,
    exitStatus: quote.exitQuote?.status ?? null,
    lossBucket,
    warnings: quote.guard.warnings,
  })
}

export function createConfirmation(intent: LiveSwapIntent, quote: SwapQuoteResponse): ConfirmedSwapTerms {
  return {
    signature: riskTermsSignature(intent, quote),
    minOutAmount: quote.minOutAmount,
  }
}

function minOutDeteriorated(baselineMinOut: string, currentMinOut: string): boolean {
  if (!/^\d+$/.test(baselineMinOut) || !/^\d+$/.test(currentMinOut)) return false
  return BigInt(currentMinOut) * 100n < BigInt(baselineMinOut) * 99n
}

/**
 * True only when the user's explicit confirmation still matches the active pair, base-unit amount,
 * risk terms, and has not deteriorated by more than 1% in minimum received output on auto-refresh.
 */
export function isConfirmationValid(
  confirmed: ConfirmedSwapTerms | null,
  intent: LiveSwapIntent,
  quote: SwapQuoteResponse | null,
): boolean {
  if (!confirmed || !quote) return false
  if (!quoteMatchesIntent(quote, intent)) return false
  if (confirmed.signature !== riskTermsSignature(intent, quote)) return false
  if (minOutDeteriorated(confirmed.minOutAmount, quote.minOutAmount)) return false
  return true
}

/**
 * Reconciles stored confirmation state against the latest resolved quote.
 * Once any refresh, expiry, error, or intent change invalidates a confirmation,
 * it returns null so the caller permanently clears the old confirmation and a later
 * refresh returning to prior numbers (e.g. 100 -> 97 -> 100) never auto-restores it.
 */
export function reconcileConfirmation(
  confirmed: ConfirmedSwapTerms | null,
  intent: LiveSwapIntent,
  quote: SwapQuoteResponse | null,
): ConfirmedSwapTerms | null {
  if (!confirmed) return null
  return isConfirmationValid(confirmed, intent, quote) ? confirmed : null
}

/** Final pre-build consistency check run right before building or signing a swap. */
export function validateSwapBeforeBuild({
  confirmed,
  intent,
  latestQuote,
  latestStaleReason,
  now = Date.now(),
  quote,
}: {
  confirmed: ConfirmedSwapTerms | null
  intent: LiveSwapIntent
  /** Latest active quote currently on screen, verified after async wallet/RPC waits. */
  latestQuote?: SwapQuoteResponse | null
  /** Latest stale status on screen, verified after async wallet/RPC waits. */
  latestStaleReason?: ActiveQuoteResult['staleReason']
  now?: number
  quote: SwapQuoteResponse | null | undefined
}): PreBuildCheck {
  if (!quote || !quoteMatchesIntent(quote, intent)) {
    return {
      ok: false,
      reason: 'stale',
      message: 'The quote no longer matches your selected token and amount. Wait for the updated quote.',
    }
  }
  if (isQuoteExpired(quote, now)) {
    return {
      ok: false,
      reason: 'expired',
      message: 'This quote expired. MintLens is fetching a fresh quote — review it and try again.',
    }
  }
  if (quote.guard.blocked) {
    return {
      ok: false,
      reason: 'blocked',
      message: quote.guard.warnings[0] ?? 'This buy is paused by the risk guard.',
    }
  }
  if (quote.guard.requiresOverride && !isConfirmationValid(confirmed, intent, quote)) {
    return {
      ok: false,
      reason: 'override_required',
      message: 'The quote or risk terms changed. Review the warnings and confirm again before swapping.',
    }
  }

  // Re-verify against any quote/error state that arrived while awaiting wallet connection or balance checks.
  if (latestStaleReason === 'error') {
    return {
      ok: false,
      reason: 'stale',
      message:
        'The quote could not be refreshed while waiting for your wallet. Return to review the route before swapping.',
    }
  }
  if (latestStaleReason === 'expired') {
    return {
      ok: false,
      reason: 'expired',
      message:
        'This quote expired while waiting for your wallet. MintLens is fetching a fresh quote — review it and try again.',
    }
  }
  if (latestQuote === null && latestStaleReason && latestStaleReason !== 'none') {
    return {
      ok: false,
      reason: 'stale',
      message: 'The quote changed while waiting for your wallet. Review the updated quote before swapping.',
    }
  }
  if (latestQuote !== undefined && latestQuote !== null && latestQuote !== quote) {
    if (!quoteMatchesIntent(latestQuote, intent)) {
      return {
        ok: false,
        reason: 'stale',
        message: 'The quote no longer matches your selected token and amount. Wait for the updated quote.',
      }
    }
    if (isQuoteExpired(latestQuote, now)) {
      return {
        ok: false,
        reason: 'expired',
        message: 'The refreshed quote expired. MintLens is fetching a fresh quote — review it and try again.',
      }
    }
    if (latestQuote.guard.blocked) {
      return {
        ok: false,
        reason: 'blocked',
        message:
          latestQuote.guard.warnings[0] ?? 'Risk increased while waiting for your wallet — this buy is now paused.',
      }
    }
    const termsChanged = riskTermsSignature(intent, latestQuote) !== riskTermsSignature(intent, quote)
    const outputWorse = minOutDeteriorated(quote.minOutAmount, latestQuote.minOutAmount)
    if (
      termsChanged ||
      outputWorse ||
      (latestQuote.guard.requiresOverride && !isConfirmationValid(confirmed, intent, latestQuote))
    ) {
      return {
        ok: false,
        reason: 'override_required',
        message:
          'The quote or risk terms changed while waiting for your wallet. Review the warnings and confirm again.',
      }
    }
  }

  return { ok: true }
}

/**
 * Computes the route parameters when switching from an unlisted/lookalike mint to the CoinGecko-listed mint.
 * Preserves payment currency and user-entered amount whenever compatible; clears amount (never silently
 * restoring a larger default) when the payment unit cannot safely transfer to the new token.
 */
export function planListedSwitch({
  currentAmount,
  currentMajorMint,
  currentSide,
  fallbackMajorMint,
  targetMint,
}: {
  currentAmount: string
  currentMajorMint: string
  currentSide: SwapSide
  fallbackMajorMint: string
  targetMint: string
}): {
  clearedBecauseIncompatible: boolean
  params: { amount: string; mint: string; out: string; preserveAmount: '1'; side: SwapSide }
} {
  if (currentSide === 'buy') {
    if (currentMajorMint !== targetMint) {
      return {
        clearedBecauseIncompatible: false,
        params: {
          mint: targetMint,
          side: 'buy',
          out: currentMajorMint,
          amount: currentAmount,
          preserveAmount: '1',
        },
      }
    }
    // Paying with the target asset itself (e.g. paying SKR while switching to listed SKR): switch payment currency and clear amount.
    return {
      clearedBecauseIncompatible: true,
      params: {
        mint: targetMint,
        side: 'buy',
        out: fallbackMajorMint,
        amount: '',
        preserveAmount: '1',
      },
    }
  }

  // On Sell, the entered amount is denominated in the old token's units and cannot safely carry over to a different mint.
  const nextReceiveMint = currentMajorMint !== targetMint ? currentMajorMint : fallbackMajorMint
  return {
    clearedBecauseIncompatible: true,
    params: {
      mint: targetMint,
      side: 'sell',
      out: nextReceiveMint,
      amount: '',
      preserveAmount: '1',
    },
  }
}
