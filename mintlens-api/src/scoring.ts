import type { RiskCheck, RiskResult, RiskSeverity, RiskVerdict, Token2022Extension } from './contract.ts'
import { clamp, fmtAge, fmtUsd, round } from './util.ts'

/**
 * Everything the risk engine looks at, already normalised.
 * `null` always means "this signal was not available" — never "zero".
 */
export interface RiskFacts {
  /** False when CoinGecko has no market for the token at all. */
  hasMarket: boolean
  liquidityUsd: number | null
  fdvUsd: number | null
  volume24hUsd: number | null
  poolCount: number
  oldestPoolAgeHours: number | null
  /** CoinGecko-listed or GeckoTerminal-verified project. */
  verified: boolean
  listedOnCoinGecko: boolean
  gtScore: number | null
  mintAuthority: boolean | null
  freezeAuthority: boolean | null
  honeypot: boolean | null
  /** Where the authority flags came from. */
  authoritySource: 'coingecko' | 'solana-rpc'
  holderCount: number | null
  top10Pct: number | null
  holderTrendPct: number | null
  developerHoldingPct: number | null
  sellPressure: number | null
  sellPressureWindow: 'h1' | 'h24' | null
  buys24h: number | null
  sells24h: number | null
  changeH1: number | null
  changeH24: number | null
  /** Net liquidity removed in the last 24h as a share of the pool (Analyst plan). */
  liquidityDrainPct: number | null
  communitySusReports: number | null
  extensions: Token2022Extension[]
  /** null = token info unavailable. */
  hasSocials: boolean | null
  /** Share of the top traders' volume that is selling (Analyst plan). */
  smartMoneySellShare: number | null
  /** How many optional data sources answered. */
  coverage: { available: number; total: number }
  /** Core sources that failed for now (rate limit, timeout), in plain words. */
  unavailable?: string[]
}

const SEVERITY_RANK: Record<RiskSeverity, number> = { fail: 3, warn: 2, info: 1, pass: 0 }

interface Draft extends RiskCheck {
  /** Short clause used to build the one-line summary. */
  clause?: string
  critical?: string
}

function pct(value: number, digits = 1): string {
  return `${round(value, digits)}%`
}

export function recommendedSlippageBps(liquidityUsd: number | null, extensions: Token2022Extension[] = []): number {
  let bps: number
  if (liquidityUsd === null) bps = 300
  else if (liquidityUsd >= 1_000_000) bps = 50
  else if (liquidityUsd >= 250_000) bps = 100
  else if (liquidityUsd >= 50_000) bps = 200
  else if (liquidityUsd >= 10_000) bps = 300
  else bps = 500
  // A transfer tax is taken on top of price movement.
  const tax = extensions.find((e) => e.id === 'transfer_fee')
  const match = tax ? /([\d.]+)%/.exec(tax.label) : null
  if (match) bps += Math.round(Number(match[1]) * 100)
  return clamp(bps, 50, 5000)
}

export function scoreRisk(facts: RiskFacts): RiskResult {
  const checks: Draft[] = []
  const add = (check: Draft) => checks.push(check)
  const trusted = facts.verified

  // ── Liquidity ──────────────────────────────────────────────────────────────
  const liq = facts.liquidityUsd
  if (!facts.hasMarket || liq === null || liq <= 0) {
    add({
      id: 'liquidity',
      label: 'No DEX liquidity',
      detail: 'CoinGecko tracks no active pool for this token, so there may be nobody to sell to.',
      severity: 'fail',
      impact: -40,
      source: 'geckoterminal',
      clause: 'no tradable liquidity',
      critical: 'No tradable liquidity',
    })
  } else if (liq < 5_000) {
    add({
      id: 'liquidity',
      label: `Liquidity ${fmtUsd(liq)}`,
      detail: 'Under $5K of liquidity: even a small sell collapses the price, and the pool can be emptied in one transaction.',
      severity: 'fail',
      impact: -35,
      source: 'geckoterminal',
      clause: `only ${fmtUsd(liq)} of liquidity`,
      critical: `Liquidity under $5K (${fmtUsd(liq)})`,
    })
  } else if (liq < 25_000) {
    add({
      id: 'liquidity',
      label: `Liquidity ${fmtUsd(liq)}`,
      detail: 'Very thin liquidity. Expect heavy slippage and a hard exit if sentiment turns.',
      severity: 'fail',
      impact: -25,
      source: 'geckoterminal',
      clause: `thin liquidity (${fmtUsd(liq)})`,
    })
  } else if (liq < 100_000) {
    add({
      id: 'liquidity',
      label: `Liquidity ${fmtUsd(liq)}`,
      detail: 'Modest liquidity. Size positions so you can still get out.',
      severity: 'warn',
      impact: -12,
      source: 'geckoterminal',
      clause: `modest liquidity (${fmtUsd(liq)})`,
    })
  } else if (liq < 500_000) {
    add({
      id: 'liquidity',
      label: `Liquidity ${fmtUsd(liq)}`,
      detail: 'Reasonable liquidity for a long-tail token.',
      severity: 'info',
      impact: -4,
      source: 'geckoterminal',
    })
  } else {
    add({
      id: 'liquidity',
      label: `Liquidity ${fmtUsd(liq)}`,
      detail: 'Deep enough that normal-sized trades will not move the price much.',
      severity: 'pass',
      impact: 0,
      source: 'geckoterminal',
    })
  }

  // ── Valuation vs liquidity ─────────────────────────────────────────────────
  if (facts.hasMarket && liq !== null && liq > 0 && facts.fdvUsd !== null && facts.fdvUsd > 0 && !trusted) {
    const ratio = facts.fdvUsd / liq
    if (ratio >= 500 && liq < 250_000) {
      // An emptied pool makes the ratio astronomical; past 10,000× the exact figure says nothing more.
      const times = ratio >= 10_000 ? 'over 10,000×' : `${Math.round(ratio).toLocaleString('en-US')}×`
      add({
        id: 'fdv_liquidity',
        label: `FDV is ${times} liquidity`,
        detail: `A ${fmtUsd(facts.fdvUsd)} valuation is backed by only ${fmtUsd(liq)} of liquidity — the paper value cannot be realised.`,
        severity: 'warn',
        impact: -8,
        source: 'derived',
        clause: `a valuation ${times} its liquidity`,
      })
    }
  }

  // ── Age ────────────────────────────────────────────────────────────────────
  const age = facts.oldestPoolAgeHours
  if (facts.hasMarket && age !== null) {
    if (age < 1) {
      add({ id: 'age', label: `Trading for ${fmtAge(age)}`, detail: 'Launched within the last hour. Most rugs happen in the first hours.', severity: 'fail', impact: -20, source: 'geckoterminal', clause: 'a pool less than an hour old' })
    } else if (age < 24) {
      add({ id: 'age', label: `Trading for ${fmtAge(age)}`, detail: 'Less than a day old. There is no track record yet.', severity: 'warn', impact: -14, source: 'geckoterminal', clause: `a ${fmtAge(age)}-old pool` })
    } else if (age < 72) {
      add({ id: 'age', label: `Trading for ${fmtAge(age)}`, detail: 'Only a few days of history.', severity: 'warn', impact: -8, source: 'geckoterminal', clause: 'only days of history' })
    } else if (age < 24 * 14) {
      add({ id: 'age', label: `Trading for ${fmtAge(age)}`, detail: 'Under two weeks of history.', severity: 'info', impact: -3, source: 'geckoterminal' })
    } else {
      add({ id: 'age', label: `Trading for ${fmtAge(age)}`, detail: 'The market has survived long enough to build a track record.', severity: 'pass', impact: 0, source: 'geckoterminal' })
    }
  }

  // ── Authorities ────────────────────────────────────────────────────────────
  const authoritySource = facts.authoritySource
  if (facts.mintAuthority === true) {
    add(
      trusted
        ? { id: 'mint_authority', label: 'Mint authority active', detail: 'The issuer can still create new tokens. Common for stablecoins, tokenized assets and staking tokens of verified projects.', severity: 'info', impact: -4, source: authoritySource }
        : { id: 'mint_authority', label: 'Supply can be inflated', detail: 'The mint authority was never revoked: the creator can print unlimited tokens and dump them on holders.', severity: 'fail', impact: -22, source: authoritySource, clause: 'an active mint authority' },
    )
  } else if (facts.mintAuthority === false) {
    add({ id: 'mint_authority', label: 'Mint authority revoked', detail: 'Nobody can create new tokens.', severity: 'pass', impact: 0, source: authoritySource })
  } else {
    add({ id: 'mint_authority', label: 'Mint authority unknown', detail: 'Could not confirm whether new tokens can be minted.', severity: 'info', impact: -3, source: authoritySource })
  }

  if (facts.freezeAuthority === true) {
    add(
      trusted
        ? { id: 'freeze_authority', label: 'Freeze authority active', detail: 'The issuer can freeze token accounts. Expected for regulated stablecoins and tokenized stocks.', severity: 'info', impact: -4, source: authoritySource }
        : { id: 'freeze_authority', label: 'Your tokens can be frozen', detail: 'The freeze authority is active: the creator can block your wallet from selling.', severity: 'fail', impact: -22, source: authoritySource, clause: 'an active freeze authority' },
    )
  } else if (facts.freezeAuthority === false) {
    add({ id: 'freeze_authority', label: 'Freeze authority revoked', detail: 'Nobody can freeze your tokens.', severity: 'pass', impact: 0, source: authoritySource })
  } else {
    add({ id: 'freeze_authority', label: 'Freeze authority unknown', detail: 'Could not confirm whether accounts can be frozen.', severity: 'info', impact: -3, source: authoritySource })
  }

  if (!trusted && facts.mintAuthority === true && facts.freezeAuthority === true) {
    checks[checks.length - 1].critical = 'Unverified token with both mint and freeze authority active'
  }

  // ── Honeypot ───────────────────────────────────────────────────────────────
  if (facts.honeypot === true) {
    add({ id: 'honeypot', label: 'Flagged as honeypot', detail: 'CoinGecko flags this token as a honeypot: buyers are unable to sell.', severity: 'fail', impact: -60, source: 'coingecko', clause: 'a honeypot flag', critical: 'Flagged as a honeypot' })
  } else if (facts.honeypot === false) {
    add({ id: 'honeypot', label: 'Not a honeypot', detail: 'CoinGecko found no sell block.', severity: 'pass', impact: 0, source: 'coingecko' })
  }

  // Behavioural honeypot check: plenty of buys but nobody manages to sell.
  if (facts.buys24h !== null && facts.sells24h !== null && facts.buys24h >= 30 && facts.sells24h === 0) {
    add({ id: 'no_sells', label: 'Nobody has sold', detail: `${facts.buys24h} buys and zero sells in 24h — the classic pattern of a token that cannot be sold.`, severity: 'fail', impact: -40, source: 'derived', clause: 'zero successful sells', critical: 'Buys but zero sells in 24h' })
  }

  // ── Token-2022 extensions (read straight from the mint account) ────────────
  for (const ext of facts.extensions) {
    if (ext.severity === 'fail') {
      add(
        trusted
          ? { id: `ext_${ext.id}`, label: ext.label, detail: `${ext.detail} Present on a verified token.`, severity: 'warn', impact: -6, source: 'solana-rpc', clause: ext.label.toLowerCase() }
          : { id: `ext_${ext.id}`, label: ext.label, detail: ext.detail, severity: 'fail', impact: -25, source: 'solana-rpc', clause: ext.label.toLowerCase(), critical: ext.id === 'transfer_fee' ? undefined : ext.label },
      )
    } else if (ext.severity === 'warn') {
      add({ id: `ext_${ext.id}`, label: ext.label, detail: ext.detail, severity: trusted ? 'info' : 'warn', impact: trusted ? -2 : -8, source: 'solana-rpc', clause: trusted ? undefined : ext.label.toLowerCase() })
    } else {
      add({ id: `ext_${ext.id}`, label: ext.label, detail: ext.detail, severity: 'info', impact: 0, source: 'solana-rpc' })
    }
  }

  // ── Holder concentration ───────────────────────────────────────────────────
  const top10 = facts.top10Pct
  if (top10 !== null) {
    if (top10 >= 80) {
      add(
        trusted
          ? { id: 'top10', label: `Top 10 hold ${pct(top10)}`, detail: 'Supply is highly concentrated. For verified projects this is usually treasury, staking or exchange wallets.', severity: 'warn', impact: -12, source: 'coingecko', clause: `top-10 wallets holding ${pct(top10)}` }
          : { id: 'top10', label: `Top 10 hold ${pct(top10)}`, detail: 'A handful of wallets control almost the whole supply and can crash the price at will.', severity: 'fail', impact: -28, source: 'coingecko', clause: `top-10 wallets holding ${pct(top10)}`, critical: `Top 10 wallets hold ${pct(top10)} of supply` },
      )
    } else if (top10 >= 50) {
      add({ id: 'top10', label: `Top 10 hold ${pct(top10)}`, detail: trusted ? 'Concentrated supply — usually treasury, staking or exchange wallets on a verified project.' : 'More than half the supply sits in ten wallets.', severity: 'warn', impact: trusted ? -7 : -14, source: 'coingecko', clause: `top-10 wallets holding ${pct(top10)}` })
    } else if (top10 >= 30) {
      add({ id: 'top10', label: `Top 10 hold ${pct(top10)}`, detail: 'Moderately concentrated.', severity: 'info', impact: trusted ? -2 : -5, source: 'coingecko' })
    } else {
      add({ id: 'top10', label: `Top 10 hold ${pct(top10)}`, detail: 'Supply is well distributed.', severity: 'pass', impact: 0, source: 'coingecko' })
    }
  } else if (facts.hasMarket) {
    add({ id: 'top10', label: 'Holder distribution unknown', detail: 'CoinGecko has not indexed holders for this token yet.', severity: 'info', impact: -4, source: 'coingecko' })
  }

  // ── Holder count & trend ───────────────────────────────────────────────────
  const holders = facts.holderCount
  if (holders !== null) {
    const label = `${holders.toLocaleString('en-US')} holders`
    if (holders < 50) add({ id: 'holders', label, detail: 'Almost nobody holds this token.', severity: 'fail', impact: -12, source: 'coingecko', clause: `only ${holders} holders` })
    else if (holders < 300) add({ id: 'holders', label, detail: 'A very small holder base.', severity: 'warn', impact: -7, source: 'coingecko', clause: `only ${holders} holders` })
    else if (holders < 1000) add({ id: 'holders', label, detail: 'A small but real holder base.', severity: 'info', impact: -3, source: 'coingecko' })
    else add({ id: 'holders', label, detail: 'A broad holder base.', severity: 'pass', impact: 0, source: 'coingecko' })
  }

  const trend = facts.holderTrendPct
  if (trend !== null) {
    if (trend <= -15) add({ id: 'holder_trend', label: `Holders ${pct(trend)} in 7d`, detail: 'Holders are leaving fast.', severity: 'warn', impact: -8, source: 'coingecko', clause: 'a shrinking holder base' })
    else if (trend <= -5) add({ id: 'holder_trend', label: `Holders ${pct(trend)} in 7d`, detail: 'The holder base is shrinking.', severity: 'info', impact: -3, source: 'coingecko' })
    else add({ id: 'holder_trend', label: `Holders ${trend >= 0 ? '+' : ''}${pct(trend)} in 7d`, detail: trend >= 5 ? 'The holder base is growing.' : 'The holder base is stable.', severity: 'pass', impact: 0, source: 'coingecko' })
  }

  // ── Developer wallet ───────────────────────────────────────────────────────
  const dev = facts.developerHoldingPct
  if (dev !== null) {
    if (dev >= 20) add({ id: 'dev_holding', label: `Creator holds ${pct(dev)}`, detail: 'The deployer wallet still holds a large share of supply.', severity: trusted ? 'warn' : 'fail', impact: trusted ? -6 : -15, source: 'coingecko', clause: `the creator holding ${pct(dev)}` })
    else if (dev >= 5) add({ id: 'dev_holding', label: `Creator holds ${pct(dev)}`, detail: 'The deployer wallet holds a meaningful share of supply.', severity: 'warn', impact: -7, source: 'coingecko', clause: `the creator holding ${pct(dev)}` })
    else add({ id: 'dev_holding', label: `Creator holds ${pct(dev)}`, detail: 'The deployer wallet holds little or nothing.', severity: 'pass', impact: 0, source: 'coingecko' })
  }

  // ── Order flow ─────────────────────────────────────────────────────────────
  const sp = facts.sellPressure
  if (sp !== null) {
    const win = facts.sellPressureWindow === 'h1' ? 'the last hour' : 'the last 24h'
    const share = pct(sp * 100, 0)
    if (sp >= 0.8) add({ id: 'sell_pressure', label: `${share} of trades are sells`, detail: `Almost every trade in ${win} was a sell.`, severity: 'fail', impact: -14, source: 'geckoterminal', clause: `${share} sell pressure` })
    else if (sp >= 0.65) add({ id: 'sell_pressure', label: `${share} of trades are sells`, detail: `Sellers clearly outnumber buyers in ${win}.`, severity: 'warn', impact: -7, source: 'geckoterminal', clause: `${share} sell pressure` })
    else add({ id: 'sell_pressure', label: `${share} of trades are sells`, detail: `Two-sided trading in ${win}.`, severity: 'pass', impact: 0, source: 'geckoterminal' })
  }

  // ── Price action ───────────────────────────────────────────────────────────
  if (facts.changeH1 !== null && facts.changeH1 <= -30) {
    add({ id: 'crash_h1', label: `Down ${pct(Math.abs(facts.changeH1), 0)} in 1h`, detail: 'The price is collapsing right now.', severity: 'fail', impact: -10, source: 'geckoterminal', clause: `a ${pct(Math.abs(facts.changeH1), 0)} drop in the last hour` })
  } else if (facts.changeH24 !== null && facts.changeH24 <= -50) {
    add({ id: 'crash_h24', label: `Down ${pct(Math.abs(facts.changeH24), 0)} in 24h`, detail: 'The price lost more than half its value in a day.', severity: 'fail', impact: -12, source: 'geckoterminal', clause: `a ${pct(Math.abs(facts.changeH24), 0)} drop in 24h` })
  } else if (facts.changeH24 !== null && facts.changeH24 <= -25) {
    add({ id: 'crash_h24', label: `Down ${pct(Math.abs(facts.changeH24), 0)} in 24h`, detail: 'A steep one-day drawdown.', severity: 'warn', impact: -6, source: 'geckoterminal', clause: `a ${pct(Math.abs(facts.changeH24), 0)} drop in 24h` })
  }

  // ── Liquidity removal (Analyst plan) ───────────────────────────────────────
  const drain = facts.liquidityDrainPct
  if (drain !== null) {
    if (drain >= 50) add({ id: 'lp_drain', label: `${pct(drain, 0)} of liquidity pulled`, detail: 'Liquidity providers removed most of the pool in the last 24h — a rug pull in progress.', severity: 'fail', impact: -30, source: 'geckoterminal', clause: 'liquidity being pulled', critical: `${pct(drain, 0)} of liquidity removed in 24h` })
    else if (drain >= 20) add({ id: 'lp_drain', label: `${pct(drain, 0)} of liquidity pulled`, detail: 'A significant share of liquidity left the pool in the last 24h.', severity: 'warn', impact: -12, source: 'geckoterminal', clause: `${pct(drain, 0)} of liquidity removed` })
    else add({ id: 'lp_drain', label: 'Liquidity is stable', detail: 'No meaningful net liquidity removal in the last 24h.', severity: 'pass', impact: 0, source: 'geckoterminal' })
  }

  // ── Smart money (Analyst plan) ─────────────────────────────────────────────
  const sms = facts.smartMoneySellShare
  if (sms !== null) {
    if (sms >= 0.75) add({ id: 'smart_money', label: 'Top traders are exiting', detail: `${pct(sms * 100, 0)} of the top traders' volume is selling.`, severity: 'warn', impact: -6, source: 'coingecko', clause: 'top traders exiting' })
    else add({ id: 'smart_money', label: 'Top traders still positioned', detail: 'The most profitable wallets are not rushing for the exit.', severity: 'pass', impact: 0, source: 'coingecko' })
  }

  // ── CoinGecko trust signals ────────────────────────────────────────────────
  const gt = facts.gtScore
  if (gt !== null) {
    const label = `GT Score ${Math.round(gt)}/100`
    if (gt < 30) add({ id: 'gt_score', label, detail: "GeckoTerminal's own trust score is very low.", severity: 'warn', impact: -8, source: 'geckoterminal', clause: `a GT Score of ${Math.round(gt)}` })
    else if (gt < 50) add({ id: 'gt_score', label, detail: "GeckoTerminal's trust score is below average.", severity: 'info', impact: -4, source: 'geckoterminal' })
    else if (gt < 75) add({ id: 'gt_score', label, detail: "GeckoTerminal's trust score is average.", severity: 'info', impact: 0, source: 'geckoterminal' })
    else add({ id: 'gt_score', label, detail: "GeckoTerminal's trust score is strong.", severity: 'pass', impact: 0, source: 'geckoterminal' })
  }

  if (facts.listedOnCoinGecko) {
    add({ id: 'listing', label: 'Listed on CoinGecko', detail: 'The token passed CoinGecko listing review.', severity: 'pass', impact: 0, source: 'coingecko' })
  } else if (facts.verified) {
    add({ id: 'listing', label: 'Verified on GeckoTerminal', detail: 'The project verified its token info with GeckoTerminal.', severity: 'pass', impact: 0, source: 'geckoterminal' })
  } else if (facts.hasMarket) {
    add({ id: 'listing', label: 'Not listed on CoinGecko', detail: 'The token is only tracked on-chain and has not been reviewed.', severity: 'info', impact: -4, source: 'coingecko' })
  }

  if (facts.hasSocials === false && !trusted) {
    add({ id: 'socials', label: 'No website or socials', detail: 'The token publishes no website, X or Telegram.', severity: 'info', impact: -3, source: 'coingecko' })
  }

  const sus = facts.communitySusReports
  if (sus !== null && sus >= 3) {
    add({ id: 'sus_reports', label: `${sus} community reports`, detail: 'GeckoTerminal users flagged this pool as suspicious.', severity: sus >= 10 ? 'warn' : 'info', impact: sus >= 10 ? -5 : -2, source: 'geckoterminal', clause: sus >= 10 ? `${sus} community reports` : undefined })
  }

  // ── Verdict ────────────────────────────────────────────────────────────────
  const criticalFlags = checks.map((c) => c.critical).filter((c): c is string => typeof c === 'string')
  const score = clamp(Math.round(100 + checks.reduce((sum, c) => sum + c.impact, 0)), 0, 100)

  // Without market data and without token info there is nothing to judge.
  const blind = !facts.hasMarket && facts.mintAuthority === null && facts.holderCount === null
  let verdict: RiskVerdict
  if (blind) verdict = 'UNKNOWN'
  else if (criticalFlags.length > 0 || score < 45) verdict = 'DANGER'
  else if (score < 75) verdict = 'CAUTION'
  else verdict = 'SAFE'

  // A check that could not run is not a check that passed. "Low risk" needs the three
  // things a rug is made of to have actually been looked at: who can mint or freeze,
  // who holds the supply, and whether the market data arrived at all.
  const gaps = [...(facts.unavailable ?? [])]
  if (!blind) {
    if (facts.mintAuthority === null) gaps.push('mint and freeze authority')
    if (facts.top10Pct === null) gaps.push('holder concentration')
  }
  const incomplete = gaps.length > 0
  const capped = incomplete && verdict === 'SAFE'
  if (capped) verdict = 'CAUTION'
  if (incomplete) {
    add({
      id: 'incomplete',
      label: 'Scan incomplete',
      detail: `Could not read ${joinClauses(gaps)} just now. Until that is checked this cannot be called low risk.`,
      severity: 'warn',
      impact: 0,
      source: 'coingecko',
    })
  }

  const finalScore = verdict === 'DANGER' ? Math.min(score, 44) : capped ? Math.min(score, 74) : score

  const ordered = [...checks].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.impact - b.impact)
  const clauses = ordered.filter((c) => c.clause && c.severity !== 'pass' && c.severity !== 'info').map((c) => c.clause as string)

  let headline: string
  let summary: string
  if (verdict === 'UNKNOWN') {
    headline = 'Not enough data'
    summary = 'CoinGecko has no market data for this token yet. Treat it as unverified.'
  } else if (verdict === 'DANGER') {
    headline = 'High risk'
    summary = clauses.length > 0 ? `Red flags: ${joinClauses(clauses.slice(0, 3))}.` : 'Too many weak signals add up to a high-risk token.'
  } else if (capped) {
    headline = 'Incomplete scan'
    summary = `Nothing alarming in what could be read, but ${joinClauses(gaps)} could not be checked. Rescan before you rely on this.`
  } else if (verdict === 'CAUTION') {
    headline = 'Caution'
    summary = clauses.length > 0 ? `Watch out for ${joinClauses(clauses.slice(0, 3))}.` : 'Several small weaknesses add up. Size your position accordingly.'
  } else {
    headline = 'Low risk'
    const passes = checks.filter((c) => c.severity === 'pass').length
    summary = clauses.length > 0 ? `No critical red flags across ${checks.length} checks. Note ${joinClauses(clauses.slice(0, 2))}.` : `No red flags across ${checks.length} checks (${passes} passed).`
  }

  return {
    verdict,
    score: verdict === 'UNKNOWN' ? 0 : finalScore,
    headline,
    summary,
    checks: ordered.map(({ clause: _clause, critical: _critical, ...check }) => check),
    criticalFlags,
    coverage: facts.coverage,
    incomplete,
    gaps,
    haptic: verdict === 'SAFE' ? 'safe' : verdict === 'DANGER' ? 'danger' : 'caution',
    requiresOverride: verdict === 'DANGER',
    recommendedSlippageBps: recommendedSlippageBps(facts.liquidityUsd, facts.extensions),
  }
}

function joinClauses(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? ''
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

export const VERDICT_RANK: Record<RiskVerdict, number> = { SAFE: 0, UNKNOWN: 1, CAUTION: 1, DANGER: 2 }
