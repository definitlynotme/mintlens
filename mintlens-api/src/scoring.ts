import type {
  AlertEvaluationInput,
  AlertEvaluationResult,
  RiskCheckItem,
  RiskVerdict,
  TokenRiskInput,
  TokenRiskResult,
  WatchdogAlertRule,
} from './types.ts'

export const SOLANA_BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

export function isValidSolanaAddress(value: string): boolean {
  return SOLANA_BASE58_RE.test(value)
}

export function scoreTokenRisk(input: TokenRiskInput): TokenRiskResult {
  let score = 75
  const checks: RiskCheckItem[] = []

  // 1. CoinGecko / GeckoTerminal security score (0-100)
  if (input.gtScore !== null && Number.isFinite(input.gtScore)) {
    const gt = Math.max(0, Math.min(100, input.gtScore))
    if (gt >= 75) {
      score += 12
      checks.push({
        id: 'gt_score',
        label: 'GeckoTerminal Score',
        detail: `GT Score ${gt.toFixed(0)}/100 (strong on-chain profile)`,
        severity: 'pass',
        impact: 12,
      })
    } else if (gt >= 50) {
      checks.push({
        id: 'gt_score',
        label: 'GeckoTerminal Score',
        detail: `GT Score ${gt.toFixed(0)}/100 (moderate profile)`,
        severity: 'warn',
        impact: 0,
      })
    } else {
      score -= 22
      checks.push({
        id: 'gt_score',
        label: 'GeckoTerminal Score',
        detail: `GT Score ${gt.toFixed(0)}/100 (low trust score)`,
        severity: 'fail',
        impact: -22,
      })
    }
  }

  // 2. Mint authority check
  if (input.mintAuthorityEnabled === true) {
    score -= 30
    checks.push({
      id: 'mint_authority',
      label: 'Mint Authority Active',
      detail: 'Creator can mint unlimited new tokens and dilute holders.',
      severity: 'fail',
      impact: -30,
    })
  } else if (input.mintAuthorityEnabled === false) {
    score += 8
    checks.push({
      id: 'mint_authority',
      label: 'Mint Authority Revoked',
      detail: 'Token supply cannot be arbitrarily inflated.',
      severity: 'pass',
      impact: 8,
    })
  }

  // 3. Freeze authority check
  if (input.freezeAuthorityEnabled === true) {
    score -= 25
    checks.push({
      id: 'freeze_authority',
      label: 'Freeze Authority Active',
      detail: 'Creator can freeze holder token accounts (honeypot risk).',
      severity: 'fail',
      impact: -25,
    })
  } else if (input.freezeAuthorityEnabled === false) {
    score += 5
    checks.push({
      id: 'freeze_authority',
      label: 'Freeze Authority Revoked',
      detail: 'Wallet token accounts cannot be frozen by deployer.',
      severity: 'pass',
      impact: 5,
    })
  }

  // 4. Top-10 holder concentration
  if (input.top10HolderPct !== null && Number.isFinite(input.top10HolderPct)) {
    const pct = input.top10HolderPct
    if (pct >= 70) {
      score -= 28
      checks.push({
        id: 'top10_holders',
        label: 'Extreme Whale Concentration',
        detail: `Top 10 wallets hold ${pct.toFixed(1)}% of supply.`,
        severity: 'fail',
        impact: -28,
      })
    } else if (pct >= 40) {
      score -= 12
      checks.push({
        id: 'top10_holders',
        label: 'Elevated Whale Concentration',
        detail: `Top 10 wallets hold ${pct.toFixed(1)}% of supply.`,
        severity: 'warn',
        impact: -12,
      })
    } else {
      score += 6
      checks.push({
        id: 'top10_holders',
        label: 'Healthy Holder Distribution',
        detail: `Top 10 wallets hold ${pct.toFixed(1)}% of supply.`,
        severity: 'pass',
        impact: 6,
      })
    }
  }

  // 5. Pool liquidity depth
  if (input.liquidityUsd !== null && Number.isFinite(input.liquidityUsd)) {
    const liq = input.liquidityUsd
    if (liq < 10_000) {
      score -= 25
      checks.push({
        id: 'liquidity',
        label: 'Very Thin Liquidity',
        detail: `Pool depth is only $${Math.round(liq).toLocaleString('en-US')} (high slippage / rug risk).`,
        severity: 'fail',
        impact: -25,
      })
    } else if (liq < 75_000) {
      score -= 8
      checks.push({
        id: 'liquidity',
        label: 'Moderate Liquidity',
        detail: `Pool depth is $${Math.round(liq).toLocaleString('en-US')}.`,
        severity: 'warn',
        impact: -8,
      })
    } else {
      score += 8
      checks.push({
        id: 'liquidity',
        label: 'Deep DEX Liquidity',
        detail: `Pool depth is $${Math.round(liq).toLocaleString('en-US')}.`,
        severity: 'pass',
        impact: 8,
      })
    }
  }

  // 6. Pool age
  if (input.poolAgeHours !== null && Number.isFinite(input.poolAgeHours)) {
    if (input.poolAgeHours < 24) {
      score -= 12
      checks.push({
        id: 'pool_age',
        label: 'Brand-New Pool',
        detail: `Top pool is ${input.poolAgeHours.toFixed(1)}h old (early volatility risk).`,
        severity: 'warn',
        impact: -12,
      })
    } else if (input.poolAgeHours >= 24 * 30) {
      score += 4
      checks.push({
        id: 'pool_age',
        label: 'Established Pool Age',
        detail: `Top pool has traded for ${Math.floor(input.poolAgeHours / 24)} days.`,
        severity: 'pass',
        impact: 4,
      })
    }
  }

  // 7. Recent trade sell pressure
  if (input.buyRatio24h !== null && Number.isFinite(input.buyRatio24h)) {
    const sellPct = (1 - input.buyRatio24h) * 100
    if (sellPct >= 75) {
      score -= 14
      checks.push({
        id: 'sell_pressure',
        label: 'Heavy Sell Pressure',
        detail: `${sellPct.toFixed(0)}% of recent DEX trades are sells.`,
        severity: 'fail',
        impact: -14,
      })
    } else if (sellPct >= 60) {
      score -= 5
      checks.push({
        id: 'sell_pressure',
        label: 'Elevated Selling',
        detail: `${sellPct.toFixed(0)}% of recent DEX trades are sells.`,
        severity: 'warn',
        impact: -5,
      })
    } else {
      checks.push({
        id: 'sell_pressure',
        label: 'Balanced Order Flow',
        detail: `${(input.buyRatio24h * 100).toFixed(0)}% buys vs ${sellPct.toFixed(0)}% sells.`,
        severity: 'pass',
        impact: 0,
      })
    }
  }

  // 8. Recent LP removals
  if (
    input.recentLpRemovalsUsd !== null &&
    input.liquidityUsd !== null &&
    input.liquidityUsd > 0 &&
    input.recentLpRemovalsUsd > 0
  ) {
    const drainedRatio = input.recentLpRemovalsUsd / (input.liquidityUsd + input.recentLpRemovalsUsd)
    if (drainedRatio >= 0.2) {
      score -= 20
      checks.push({
        id: 'lp_drain',
        label: 'Recent Liquidity Removal',
        detail: `Recent LP withdrawals removed ~${(drainedRatio * 100).toFixed(0)}% of pool depth.`,
        severity: 'fail',
        impact: -20,
      })
    }
  }

  const clamped = Math.max(0, Math.min(100, Math.round(score)))
  const hasCriticalFail =
    input.mintAuthorityEnabled === true ||
    input.freezeAuthorityEnabled === true ||
    (input.top10HolderPct !== null && input.top10HolderPct >= 80)

  let verdict: RiskVerdict
  if (clamped >= 70 && !hasCriticalFail) {
    verdict = 'SAFE'
  } else if (clamped >= 42 && !(input.mintAuthorityEnabled === true && input.freezeAuthorityEnabled === true)) {
    verdict = 'CAUTION'
  } else {
    verdict = 'DANGER'
  }

  const recommendedMaxSlippageBps =
    input.liquidityUsd !== null && input.liquidityUsd >= 250_000
      ? 50
      : input.liquidityUsd !== null && input.liquidityUsd >= 50_000
        ? 100
        : 200

  const failCount = checks.filter((c) => c.severity === 'fail').length
  const warnCount = checks.filter((c) => c.severity === 'warn').length
  const summary =
    verdict === 'SAFE'
      ? 'Clean on-chain security signals and healthy liquidity depth.'
      : verdict === 'CAUTION'
        ? `${failCount + warnCount} caution signal(s) detected — verify holders and pool depth before swapping.`
        : `${failCount} high-risk signal(s) detected — explicit override required before swapping.`

  return {
    score: clamped,
    verdict,
    hapticPattern: verdict === 'SAFE' ? 'safe' : verdict === 'CAUTION' ? 'caution' : 'danger',
    recommendedMaxSlippageBps,
    requiresRiskOverride: verdict === 'DANGER',
    summary,
    checks,
  }
}

export function evaluateAlertRule(
  rule: WatchdogAlertRule,
  metrics: AlertEvaluationInput,
): AlertEvaluationResult {
  if (!rule.enabled) {
    return { triggered: false, title: '', body: '', metricValue: null }
  }

  switch (rule.type) {
    case 'PRICE_ABOVE': {
      const p = metrics.priceUsd
      const triggered = p !== null && p >= rule.threshold
      return {
        triggered,
        metricValue: p,
        title: `${rule.symbol} crossed above $${rule.threshold}`,
        body: p !== null ? `Live price is $${p.toPrecision(5)}. Tap to inspect or swap.` : '',
      }
    }
    case 'PRICE_BELOW': {
      const p = metrics.priceUsd
      const triggered = p !== null && p <= rule.threshold
      return {
        triggered,
        metricValue: p,
        title: `${rule.symbol} dropped below $${rule.threshold}`,
        body: p !== null ? `Live price is $${p.toPrecision(5)}. Tap to inspect or exit.` : '',
      }
    }
    case 'LIQUIDITY_DROP_PCT': {
      const cur = metrics.liquidityUsd
      const base = rule.baselineLiquidityUsd ?? null
      if (cur === null || base === null || base <= 0) {
        return { triggered: false, title: '', body: '', metricValue: null }
      }
      const dropPct = ((base - cur) / base) * 100
      const triggered = dropPct >= rule.threshold
      return {
        triggered,
        metricValue: dropPct,
        title: `Rug Alert: ${rule.symbol} liquidity dropped ${dropPct.toFixed(1)}%`,
        body: `Pool depth fell from $${Math.round(base).toLocaleString('en-US')} to $${Math.round(cur).toLocaleString('en-US')}. Tap for guarded exit.`,
      }
    }
    case 'TOP10_CONCENTRATION_ABOVE': {
      const pct = metrics.top10HolderPct
      const triggered = pct !== null && pct >= rule.threshold
      return {
        triggered,
        metricValue: pct,
        title: `Whale Alert: ${rule.symbol} top-10 concentration ${pct?.toFixed(1) ?? '?'}%`,
        body: `Threshold ${rule.threshold}% exceeded. Tap to review top holders.`,
      }
    }
    case 'SELL_PRESSURE_ABOVE': {
      if (metrics.buyRatio === null) {
        return { triggered: false, title: '', body: '', metricValue: null }
      }
      const sellPct = (1 - metrics.buyRatio) * 100
      const triggered = sellPct >= rule.threshold
      return {
        triggered,
        metricValue: sellPct,
        title: `Sell Surge: ${rule.symbol} at ${sellPct.toFixed(0)}% sells`,
        body: `Recent DEX trade sell pressure exceeded ${rule.threshold}%. Tap to inspect.`,
      }
    }
  }
}
