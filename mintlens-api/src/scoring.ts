import type { RiskCheck, RiskResult, RiskSeverity, RiskVerdict, Token2022Extension } from './contract.ts'
import { clamp, fmtAge, fmtUsd, round } from './util.ts'

/**
 * Everything the risk engine looks at, already normalised.
 * `null` always means "this signal was not available" — never "zero".
 */
export interface RiskFacts {
  /** False when CoinGecko has no market for the token at all. */
  hasMarket: boolean
  /** The token's DEX liquidity as CoinGecko reports it for the token (`total_reserve_in_usd`). */
  liquidityUsd: number | null
  /**
   * Only when `liquidityUsd` is missing: the sum of the token's pool reserves, both sides of each pool, from a complete
   * pool list where every pool reports one. An upper bound: it can prove liquidity is thin, never that it is deep.
   */
  liquidityCeilingUsd?: number | null
  /** The token has pools, but not one of them reports a reserve. */
  noPoolReserves?: boolean
  fdvUsd: number | null
  oldestPoolAgeHours: number | null
  /**
   * True when CoinGecko's pool list was cut off at its page size, so the oldest pool it shows is not
   * necessarily the token's first one: the age is then only a lower bound.
   */
  poolAgeIsLowerBound?: boolean
  /** The project's token info is verified on GeckoTerminal. Mentioned in the text only: it never earns trust by itself. */
  gtVerified?: boolean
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
  /** How many days the holder trend spans. */
  holderTrendDays?: number | null
  developerHoldingPct: number | null
  /** Share of sells in the window, only when that window had enough trading to mean something. */
  sellPressure: number | null
  sellPressureWindow: 'h1' | 'h24' | null
  buys24h: number | null
  sells24h: number | null
  /** Distinct buying and selling wallets in 24h, summed over the token's main pools. */
  buyers24h?: number | null
  sellers24h?: number | null
  changeH1: number | null
  changeH24: number | null
  /** Net liquidity removed from the main pool as a share of the pool before the removals (Analyst plan). */
  liquidityDrainPct: number | null
  /** Hours of history the liquidity events cover (CoinGecko returns the latest 50 events). */
  liquidityDrainWindowHours?: number | null
  communitySusReports: number | null
  extensions: Token2022Extension[]
  /** null = token info unavailable. */
  hasSocials: boolean | null
  /** How many optional data sources answered. */
  coverage: { available: number; total: number }
  /** Core sources that failed for now (rate limit, timeout), in plain words. */
  unavailable?: string[]
}

/** An established project: listed on CoinGecko, trading for a month, with real liquidity. */
export const TRUST_MIN_AGE_HOURS = 30 * 24
export const TRUST_MIN_LIQUIDITY_USD = 100_000
/** Below this much trading history an unlisted token is never called low risk. */
export const LOW_RISK_MIN_AGE_HOURS = 14 * 24
/** Under this much liquidity a token is thin; a pool-reserve ceiling below it settles the liquidity check. */
export const THIN_LIQUIDITY_USD = 25_000

/**
 * `trusted`: the allowances for established projects apply (an issuer's mint or freeze authority is
 * expected, concentrated treasuries are normal). `undetermined`: the token is listed on CoinGecko but
 * its age or liquidity could not be read, so neither the allowances nor the full suspicion apply.
 */
export type TrustLevel = 'trusted' | 'untrusted' | 'undetermined'

export function trustLevel(facts: Pick<RiskFacts, 'listedOnCoinGecko' | 'oldestPoolAgeHours' | 'liquidityUsd'>): TrustLevel {
  if (!facts.listedOnCoinGecko) return 'untrusted'
  const age = facts.oldestPoolAgeHours
  const liq = facts.liquidityUsd
  if (age === null || liq === null) return 'undetermined'
  return age >= TRUST_MIN_AGE_HOURS && liq >= TRUST_MIN_LIQUIDITY_USD ? 'trusted' : 'untrusted'
}

const SEVERITY_RANK: Record<RiskSeverity, number> = { fail: 3, warn: 2, info: 1, pass: 0 }

interface Draft extends RiskCheck {
  /** Short clause used to build the one-line summary. */
  clause?: string
  critical?: string
  /** A warning that still keeps the token from being called low risk. */
  blocking?: boolean
}

function pct(value: number, digits = 1): string {
  return `${round(value, digits)}%`
}

function plural(count: number, word: string): string {
  return `${count.toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`
}

/** Transfer fee of a Token-2022 `transfer_fee` extension, in percent. */
export function transferTaxPct(ext: Token2022Extension): number | null {
  if (ext.id !== 'transfer_fee') return null
  if (typeof ext.feeBps === 'number' && Number.isFinite(ext.feeBps)) return ext.feeBps / 100
  const match = /([\d.]+)%/.exec(ext.label)
  return match ? Number(match[1]) : null
}

export function recommendedSlippageBps(liquidityUsd: number | null, extensions: Token2022Extension[] = [], liquidityCeilingUsd: number | null = null): number {
  let bps: number
  // Without the token's own figure, a pool-reserve ceiling can only prove the pool is thin: it raises the
  // default, never lowers it.
  if (liquidityUsd === null) bps = liquidityCeilingUsd !== null && liquidityCeilingUsd < 10_000 ? 500 : 300
  else if (liquidityUsd >= 1_000_000) bps = 50
  else if (liquidityUsd >= 250_000) bps = 100
  else if (liquidityUsd >= 50_000) bps = 200
  else if (liquidityUsd >= 10_000) bps = 300
  else bps = 500
  // A transfer tax is taken on top of price movement.
  const tax = extensions.map(transferTaxPct).find((value): value is number => value !== null)
  if (tax !== undefined) bps += Math.round(tax * 100)
  return clamp(bps, 50, 5000)
}

export function scoreRisk(facts: RiskFacts): RiskResult {
  const checks: Draft[] = []
  const add = (check: Draft) => checks.push(check)
  const trust = trustLevel(facts)
  const trusted = trust === 'trusted'
  // Issuer powers are judged leniently only when the token is not known to be unestablished.
  const lenient = trust !== 'untrusted'

  // ── Liquidity ──────────────────────────────────────────────────────────────
  const liq = facts.liquidityUsd
  const ceiling = liq === null ? (facts.liquidityCeilingUsd ?? null) : null
  if (!facts.hasMarket || (liq !== null && liq <= 0) || (ceiling !== null && ceiling <= 0)) {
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
  } else if (liq === null && ceiling !== null && ceiling < THIN_LIQUIDITY_USD) {
    // The token's own figure is not out yet (brand-new tokens), but its pools put a ceiling on it: a small enough
    // ceiling is as damning as the figure itself would be, and says the same thing the Radar card does.
    const atMost = `at most ${fmtUsd(ceiling)}`
    const why = `CoinGecko has not published this token's own liquidity figure yet, but its pools hold ${fmtUsd(ceiling)} in total, so it cannot be more.`
    add(
      ceiling < 5_000
        ? {
            id: 'liquidity',
            label: `Liquidity ${atMost}`,
            detail: `${why} Even a small sell collapses the price, and the pool can be emptied in one transaction.`,
            severity: 'fail',
            impact: -35,
            source: 'geckoterminal',
            clause: `${atMost} of liquidity`,
            critical: `Liquidity under $5K (${atMost})`,
          }
        : {
            id: 'liquidity',
            label: `Liquidity ${atMost}`,
            detail: `${why} Very thin liquidity: expect heavy slippage and a hard exit if sentiment turns.`,
            severity: 'fail',
            impact: -25,
            source: 'geckoterminal',
            clause: `thin liquidity (${atMost})`,
          },
    )
  } else if (liq === null && ceiling === null && facts.noPoolReserves === true && trust === 'untrusted') {
    add({
      id: 'liquidity',
      label: 'No liquidity figure',
      detail: 'CoinGecko reports no liquidity for this token or for any of its pools. Treat it as having none until a rescan shows otherwise.',
      severity: 'fail',
      impact: -25,
      source: 'geckoterminal',
      clause: 'no reported liquidity',
      critical: 'No reported liquidity on an unlisted token',
    })
  } else if (liq === null) {
    // A ceiling can prove liquidity is thin, never that it is deep: above the thin line it decides nothing.
    add({
      id: 'liquidity',
      label: 'Liquidity unknown',
      detail: ceiling !== null
        ? `CoinGecko did not report how much liquidity the token has just now. Its pools hold ${fmtUsd(ceiling)} in total, counting both sides.`
        : 'CoinGecko did not report how much liquidity the token has just now.',
      severity: 'info',
      impact: -3,
      source: 'geckoterminal',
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
  } else if (liq < THIN_LIQUIDITY_USD) {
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
  // Deep liquidity does not excuse it: a $3.6B valuation on $2M of liquidity cannot be sold into either.
  if (!lenient && facts.hasMarket && liq !== null && liq > 0 && facts.fdvUsd !== null && facts.fdvUsd > 0) {
    const ratio = facts.fdvUsd / liq
    if (ratio >= 500) {
      // An emptied pool makes the ratio astronomical; past 10,000× the exact figure says nothing more.
      const times = ratio >= 10_000 ? 'over 10,000×' : `${Math.round(ratio).toLocaleString('en-US')}×`
      add({
        id: 'fdv_liquidity',
        label: `FDV is ${times} liquidity`,
        detail: `A ${fmtUsd(facts.fdvUsd)} valuation is backed by only ${fmtUsd(liq)} of liquidity — the paper value cannot be realised.`,
        severity: ratio >= 1_000 ? 'fail' : 'warn',
        impact: ratio >= 1_000 ? -12 : -8,
        source: 'derived',
        clause: `a valuation ${times} its liquidity`,
      })
    }
  }

  // ── Age ────────────────────────────────────────────────────────────────────
  const age = facts.oldestPoolAgeHours
  const ageIsFloor = facts.poolAgeIsLowerBound === true
  if (facts.hasMarket && age !== null) {
    if (ageIsFloor) {
      // CoinGecko lists only the token's top pools: the oldest of them says "at least this old", nothing more.
      if (age >= LOW_RISK_MIN_AGE_HOURS) {
        add({ id: 'age', label: `Trading for at least ${fmtAge(age)}`, detail: 'The market has survived long enough to build a track record.', severity: 'pass', impact: 0, source: 'geckoterminal' })
      } else {
        add({ id: 'age', label: `Oldest listed pool: ${fmtAge(age)}`, detail: 'CoinGecko lists only the most active pools, so the token may well be older than this.', severity: 'info', impact: 0, source: 'geckoterminal' })
      }
    } else if (age < 1) {
      add({ id: 'age', label: `Trading for ${fmtAge(age)}`, detail: 'Launched within the last hour. Most rugs happen in the first hours.', severity: 'fail', impact: -20, source: 'geckoterminal', clause: 'a pool less than an hour old' })
    } else if (age < 24) {
      add({ id: 'age', label: `Trading for ${fmtAge(age)}`, detail: 'Less than a day old. There is no track record yet.', severity: 'warn', impact: -14, source: 'geckoterminal', clause: `a ${fmtAge(age)}-old pool` })
    } else if (age < 72) {
      add({ id: 'age', label: `Trading for ${fmtAge(age)}`, detail: 'Only a few days of history.', severity: 'warn', impact: -8, source: 'geckoterminal', clause: 'only days of history' })
    } else if (age < LOW_RISK_MIN_AGE_HOURS) {
      add({ id: 'age', label: `Trading for ${fmtAge(age)}`, detail: 'Under two weeks of history.', severity: 'info', impact: -3, source: 'geckoterminal' })
    } else {
      add({ id: 'age', label: `Trading for ${fmtAge(age)}`, detail: 'The market has survived long enough to build a track record.', severity: 'pass', impact: 0, source: 'geckoterminal' })
    }
  }

  // ── Authorities ────────────────────────────────────────────────────────────
  // Established issuers keep these on purpose (stablecoins, tokenized stocks, staking tokens). When the
  // token's track record could not be read, they are a warning: neither excused nor called a rug.
  const authoritySource = facts.authoritySource
  const unconfirmed = 'That is normal for established projects, but this token’s track record could not be confirmed just now.'
  if (facts.mintAuthority === true) {
    add(
      trust === 'trusted'
        ? { id: 'mint_authority', label: 'Mint authority active', detail: 'The issuer can still create new tokens. Common for stablecoins, tokenized assets and staking tokens of established projects.', severity: 'info', impact: -4, source: authoritySource }
        : trust === 'undetermined'
          ? { id: 'mint_authority', label: 'Mint authority active', detail: `The issuer can still create new tokens. ${unconfirmed}`, severity: 'warn', impact: -8, source: authoritySource, clause: 'an active mint authority' }
          : { id: 'mint_authority', label: 'Supply can be inflated', detail: 'The mint authority was never revoked: the creator can print unlimited tokens and dump them on holders.', severity: 'fail', impact: -22, source: authoritySource, clause: 'an active mint authority' },
    )
  } else if (facts.mintAuthority === false) {
    add({ id: 'mint_authority', label: 'Mint authority revoked', detail: 'Nobody can create new tokens.', severity: 'pass', impact: 0, source: authoritySource })
  } else {
    add({ id: 'mint_authority', label: 'Mint authority unknown', detail: 'Could not confirm whether new tokens can be minted.', severity: 'info', impact: -3, source: authoritySource })
  }

  if (facts.freezeAuthority === true) {
    add(
      trust === 'trusted'
        ? { id: 'freeze_authority', label: 'Freeze authority active', detail: 'The issuer can freeze token accounts. Expected for regulated stablecoins and tokenized stocks.', severity: 'info', impact: -4, source: authoritySource }
        : trust === 'undetermined'
          ? { id: 'freeze_authority', label: 'Freeze authority active', detail: `The issuer can freeze token accounts. ${unconfirmed}`, severity: 'warn', impact: -8, source: authoritySource, clause: 'an active freeze authority' }
          : { id: 'freeze_authority', label: 'Your tokens can be frozen', detail: 'The freeze authority is active: the creator can block your wallet from selling.', severity: 'fail', impact: -22, source: authoritySource, clause: 'an active freeze authority' },
    )
  } else if (facts.freezeAuthority === false) {
    add({ id: 'freeze_authority', label: 'Freeze authority revoked', detail: 'Nobody can freeze your tokens.', severity: 'pass', impact: 0, source: authoritySource })
  } else {
    add({ id: 'freeze_authority', label: 'Freeze authority unknown', detail: 'Could not confirm whether accounts can be frozen.', severity: 'info', impact: -3, source: authoritySource })
  }

  if (!lenient && facts.mintAuthority === true && facts.freezeAuthority === true) {
    checks[checks.length - 1].critical = 'Unestablished token with both mint and freeze authority active'
  }

  // ── Honeypot ───────────────────────────────────────────────────────────────
  if (facts.honeypot === true) {
    add({ id: 'honeypot', label: 'Flagged as honeypot', detail: 'CoinGecko flags this token as a honeypot: buyers are unable to sell.', severity: 'fail', impact: -60, source: 'coingecko', clause: 'a honeypot flag', critical: 'Flagged as a honeypot' })
  } else if (facts.honeypot === false) {
    add({ id: 'honeypot', label: 'Not a honeypot', detail: 'CoinGecko found no sell block.', severity: 'pass', impact: 0, source: 'coingecko' })
  } else if (facts.hasMarket) {
    add({ id: 'honeypot', label: 'No honeypot flag available', detail: 'CoinGecko publishes no honeypot check for this token (it does not run one on Solana). MintLens checks instead whether buyers manage to sell.', severity: 'info', impact: 0, source: 'coingecko' })
  }

  // Behavioural honeypot checks: plenty of buyers, but (almost) nobody manages to sell.
  const noSells = facts.buys24h !== null && facts.sells24h !== null && facts.buys24h >= 30 && facts.sells24h === 0
  if (noSells) {
    add({ id: 'no_sells', label: 'Nobody has sold', detail: `${facts.buys24h} buys and zero sells in 24h — the classic pattern of a token that cannot be sold.`, severity: 'fail', impact: -40, source: 'derived', clause: 'zero successful sells', critical: 'Buys but zero sells in 24h' })
  }
  const buyers = facts.buyers24h ?? null
  const sellers = facts.sellers24h ?? null
  if (!noSells && buyers !== null && sellers !== null && buyers >= 200) {
    const ratio = sellers / buyers
    if (ratio < 0.05) {
      // Under 2% it is treated like zero sells: the swap guard refuses to build a buy (`no_sells`).
      const almostNone = ratio < 0.02
      const label = `${plural(sellers, 'seller')} for ${plural(buyers, 'buyer')}`
      add({
        id: almostNone ? 'no_sells' : 'sell_ratio',
        label,
        detail: `Only ${pct(ratio * 100, 1)} as many wallets sold as bought in 24h. Tokens that block or tax selling look like this.`,
        severity: 'fail',
        impact: almostNone ? -40 : -20,
        source: 'derived',
        clause: `${plural(sellers, 'seller')} against ${plural(buyers, 'buyer')}`,
        critical: almostNone ? `Almost nobody sells: ${label} in 24h` : undefined,
      })
    }
  }

  // ── Token-2022 extensions (read straight from the mint account) ────────────
  for (const ext of facts.extensions) {
    const tax = transferTaxPct(ext)
    if (ext.id === 'non_transferable' || ext.id === 'default_frozen') {
      // Whoever issued it, a token you cannot move or that arrives frozen cannot be sold.
      add({ id: `ext_${ext.id}`, label: ext.label, detail: ext.detail, severity: 'fail', impact: -40, source: 'solana-rpc', clause: ext.label.toLowerCase(), critical: ext.label })
    } else if (tax !== null && tax >= 10) {
      add({
        id: `ext_${ext.id}`,
        label: ext.label,
        detail: ext.detail,
        severity: 'fail',
        impact: tax >= 30 ? -40 : -25,
        source: 'solana-rpc',
        clause: ext.label.toLowerCase(),
        critical: tax >= 30 ? `Transfer tax of ${round(tax, 2)}%` : undefined,
      })
    } else if (ext.severity === 'fail') {
      add(
        lenient
          ? { id: `ext_${ext.id}`, label: ext.label, detail: `${ext.detail} Present on an established token.`, severity: 'warn', impact: -6, source: 'solana-rpc', clause: ext.label.toLowerCase() }
          : { id: `ext_${ext.id}`, label: ext.label, detail: ext.detail, severity: 'fail', impact: -25, source: 'solana-rpc', clause: ext.label.toLowerCase(), critical: ext.label },
      )
    } else if (ext.severity === 'warn') {
      add({ id: `ext_${ext.id}`, label: ext.label, detail: ext.detail, severity: lenient ? 'info' : 'warn', impact: lenient ? -2 : -8, source: 'solana-rpc', clause: lenient ? undefined : ext.label.toLowerCase() })
    } else {
      add({ id: `ext_${ext.id}`, label: ext.label, detail: ext.detail, severity: 'info', impact: 0, source: 'solana-rpc' })
    }
  }

  // ── Holder concentration ───────────────────────────────────────────────────
  const top10 = facts.top10Pct
  if (top10 !== null) {
    if (top10 >= 95) {
      add(
        // Tokenized stocks and stablecoins keep their float in issuer, custody and exchange wallets: on an
        // established token that is a reason for care, not a rug. It still keeps the token out of "low risk".
        trusted
          ? { id: 'top10', label: `Top 10 hold ${pct(top10)}`, detail: 'Ten wallets hold almost the whole supply. On an established, listed token these are usually issuer, custody or exchange wallets, but check who they are before you size a position.', severity: 'warn', impact: -18, source: 'coingecko', clause: `top-10 wallets holding ${pct(top10)}`, blocking: true }
          : { id: 'top10', label: `Top 10 hold ${pct(top10)}`, detail: 'Ten wallets hold practically the whole supply: nothing is left to trade.', severity: 'fail', impact: -35, source: 'coingecko', clause: `top-10 wallets holding ${pct(top10)}`, critical: `Top 10 wallets hold ${pct(top10)} of supply` },
      )
    } else if (top10 >= 80) {
      add(
        lenient
          ? { id: 'top10', label: `Top 10 hold ${pct(top10)}`, detail: 'Supply is highly concentrated. For established projects this is usually treasury, staking or exchange wallets.', severity: 'warn', impact: -12, source: 'coingecko', clause: `top-10 wallets holding ${pct(top10)}` }
          : { id: 'top10', label: `Top 10 hold ${pct(top10)}`, detail: 'A handful of wallets control almost the whole supply and can crash the price at will.', severity: 'fail', impact: -28, source: 'coingecko', clause: `top-10 wallets holding ${pct(top10)}`, critical: `Top 10 wallets hold ${pct(top10)} of supply` },
      )
    } else if (top10 >= 50) {
      add({ id: 'top10', label: `Top 10 hold ${pct(top10)}`, detail: lenient ? 'Concentrated supply — usually treasury, staking or exchange wallets on an established project.' : 'More than half the supply sits in ten wallets.', severity: 'warn', impact: lenient ? -7 : -14, source: 'coingecko', clause: `top-10 wallets holding ${pct(top10)}` })
    } else if (top10 >= 30) {
      add({ id: 'top10', label: `Top 10 hold ${pct(top10)}`, detail: 'Moderately concentrated.', severity: 'info', impact: lenient ? -2 : -5, source: 'coingecko' })
    } else {
      add({ id: 'top10', label: `Top 10 hold ${pct(top10)}`, detail: 'Supply is well distributed.', severity: 'pass', impact: 0, source: 'coingecko' })
    }
  } else if (facts.hasMarket) {
    add({ id: 'top10', label: 'Holder distribution unknown', detail: 'CoinGecko has not indexed holders for this token yet.', severity: 'info', impact: -4, source: 'coingecko' })
  }

  // ── Holder count & trend ───────────────────────────────────────────────────
  // A token with a pool has holders: a count of zero means "not indexed yet", not "nobody".
  const holders = facts.holderCount !== null && facts.holderCount > 0 ? facts.holderCount : null
  if (holders !== null) {
    const label = plural(holders, 'holder')
    if (holders < 50) add({ id: 'holders', label, detail: 'Almost nobody holds this token.', severity: 'fail', impact: -12, source: 'coingecko', clause: `only ${label}` })
    else if (holders < 300) add({ id: 'holders', label, detail: 'A very small holder base.', severity: 'warn', impact: -7, source: 'coingecko', clause: `only ${label}` })
    else if (holders < 1000) add({ id: 'holders', label, detail: 'A small but real holder base.', severity: 'info', impact: -3, source: 'coingecko' })
    else add({ id: 'holders', label, detail: 'A broad holder base.', severity: 'pass', impact: 0, source: 'coingecko' })
  }

  const trend = facts.holderTrendPct
  if (trend !== null) {
    const span = `in ${Math.max(1, Math.round(facts.holderTrendDays ?? 7))}d`
    if (trend <= -15) add({ id: 'holder_trend', label: `Holders ${pct(trend)} ${span}`, detail: 'Holders are leaving fast.', severity: 'warn', impact: -8, source: 'coingecko', clause: 'a shrinking holder base' })
    else if (trend <= -5) add({ id: 'holder_trend', label: `Holders ${pct(trend)} ${span}`, detail: 'The holder base is shrinking.', severity: 'info', impact: -3, source: 'coingecko' })
    else add({ id: 'holder_trend', label: `Holders ${trend >= 0 ? '+' : ''}${pct(trend)} ${span}`, detail: trend >= 5 ? 'The holder base is growing.' : 'The holder base is stable.', severity: 'pass', impact: 0, source: 'coingecko' })
  }

  // ── Developer wallet ───────────────────────────────────────────────────────
  const dev = facts.developerHoldingPct
  if (dev !== null) {
    if (dev >= 20) add({ id: 'dev_holding', label: `Creator holds ${pct(dev)}`, detail: 'The deployer wallet still holds a large share of supply and can sell it at any time.', severity: 'fail', impact: lenient ? -8 : -15, source: 'coingecko', clause: `the creator holding ${pct(dev)}` })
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
    const drop = pct(Math.abs(facts.changeH1), 0)
    // From -40% on, the same line the Radar card draws: a collapse in progress is a deal-breaker on its own.
    const collapse = facts.changeH1 <= -40
    add({ id: 'crash_h1', label: `Down ${drop} in 1h`, detail: 'The price is collapsing right now.', severity: 'fail', impact: collapse ? -25 : -10, source: 'geckoterminal', clause: `a ${drop} drop in the last hour`, critical: collapse ? `Price down ${drop} in the last hour` : undefined })
  } else if (facts.changeH24 !== null && facts.changeH24 <= -50) {
    add({ id: 'crash_h24', label: `Down ${pct(Math.abs(facts.changeH24), 0)} in 24h`, detail: 'The price lost more than half its value in a day.', severity: 'fail', impact: -12, source: 'geckoterminal', clause: `a ${pct(Math.abs(facts.changeH24), 0)} drop in 24h` })
  } else if (facts.changeH24 !== null && facts.changeH24 <= -25) {
    add({ id: 'crash_h24', label: `Down ${pct(Math.abs(facts.changeH24), 0)} in 24h`, detail: 'A steep one-day drawdown.', severity: 'warn', impact: -6, source: 'geckoterminal', clause: `a ${pct(Math.abs(facts.changeH24), 0)} drop in 24h` })
  }

  // ── Liquidity removal (Analyst plan) ───────────────────────────────────────
  const drain = facts.liquidityDrainPct
  if (drain !== null) {
    const windowHours = facts.liquidityDrainWindowHours ?? null
    const span = windowHours !== null && windowHours < 23.5 ? `the last ${fmtAge(windowHours)}` : '24h'
    const pulled = `${pct(drain, 0)} of liquidity pulled`
    if (drain >= 50) add({ id: 'lp_drain', label: pulled, detail: `Liquidity providers removed most of the main pool in ${span} — a rug pull in progress.`, severity: 'fail', impact: -30, source: 'geckoterminal', clause: 'liquidity being pulled', critical: `${pct(drain, 0)} of liquidity removed in ${span}` })
    else if (drain >= 25) add({ id: 'lp_drain', label: pulled, detail: `A large share of the main pool's liquidity left in ${span}.`, severity: 'fail', impact: -18, source: 'geckoterminal', clause: `${pct(drain, 0)} of liquidity removed` })
    else if (drain >= 10) add({ id: 'lp_drain', label: pulled, detail: `Some liquidity left the main pool in ${span}.`, severity: 'warn', impact: -8, source: 'geckoterminal', clause: `${pct(drain, 0)} of liquidity removed` })
    else add({ id: 'lp_drain', label: 'Liquidity is stable', detail: `No meaningful net liquidity removal in ${span}.`, severity: 'pass', impact: 0, source: 'geckoterminal' })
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
  } else if (facts.hasMarket) {
    add({
      id: 'listing',
      label: 'Not listed on CoinGecko',
      detail: facts.gtVerified === true
        ? 'Only the project’s own token info is verified on GeckoTerminal; CoinGecko has not reviewed the token.'
        : 'The token is only tracked on-chain and has not been reviewed.',
      severity: 'info',
      impact: -4,
      source: 'coingecko',
      clause: 'an unlisted token',
    })
  }

  if (facts.hasSocials === false && !lenient) {
    add({ id: 'socials', label: 'No website or socials', detail: 'The token publishes no website, X or Telegram.', severity: 'info', impact: -3, source: 'coingecko' })
  }

  const sus = facts.communitySusReports
  if (sus !== null && sus >= 3) {
    if (lenient) {
      add({ id: 'sus_reports', label: `${sus} community reports`, detail: 'GeckoTerminal users flagged the main pool as suspicious. On an established token this is usually noise.', severity: 'info', impact: 0, source: 'geckoterminal' })
    } else {
      add({ id: 'sus_reports', label: `${sus} community reports`, detail: 'GeckoTerminal users flagged this pool as suspicious.', severity: sus >= 10 ? 'warn' : 'info', impact: sus >= 10 ? -5 : -2, source: 'geckoterminal', clause: sus >= 10 ? `${sus} community reports` : undefined })
    }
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

  // A check that could not run is not a check that passed. "Low risk" needs the things a rug is
  // made of to have actually been looked at: who can mint or freeze, who holds the supply, the
  // token's own security info, and whether the market data arrived at all.
  const gaps = [...(facts.unavailable ?? [])]
  if (!blind) {
    if (facts.mintAuthority === null) gaps.push('mint and freeze authority')
    if (facts.top10Pct === null) gaps.push('holder concentration')
  }
  const incomplete = gaps.length > 0

  // "Low risk" is a high bar, not a high score. A score adds small penalties up; one serious
  // problem is enough to withhold the label: any failed check, thin or modest liquidity, a launch
  // that is days old, or (for a token that has not earned trust) less than two weeks of trading.
  const withheld: string[] = []
  if (verdict === 'SAFE') {
    for (const check of checks) {
      const blocking = check.blocking === true || check.severity === 'fail' || (check.severity === 'warn' && (check.id === 'liquidity' || check.id === 'age'))
      if (blocking) withheld.push(check.clause ?? check.label.toLowerCase())
    }
    const provenAge = age !== null && age >= LOW_RISK_MIN_AGE_HOURS
    const ageFlagged = checks.some((c) => c.id === 'age' && (c.severity === 'warn' || c.severity === 'fail'))
    if (!trusted && !provenAge && !ageFlagged) {
      // An age that is missing because a source failed is already reported as a gap.
      if (age !== null) withheld.push(`only ${fmtAge(age)} of ${ageIsFloor ? 'confirmed ' : ''}trading history`)
      else if (!incomplete) withheld.push('an unknown trading history')
    }
  }
  const capped = verdict === 'SAFE' && withheld.length === 0 && incomplete
  if (verdict === 'SAFE' && (withheld.length > 0 || incomplete)) verdict = 'CAUTION'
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

  const finalScore = verdict === 'DANGER' ? Math.min(score, 44) : capped || withheld.length > 0 ? Math.min(score, 74) : score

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
  } else if (withheld.length > 0) {
    headline = 'Caution'
    summary = `Not low risk yet: ${joinClauses(unique([...withheld, ...clauses]).slice(0, 3))}.${incomplete ? ` ${capitalize(joinClauses(gaps))} could not be checked either.` : ''}`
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

  // Coverage agrees with the gaps: evidence that is missing is not a signal that was covered,
  // even when its source answered (with nothing usable in it).
  const coverage = {
    total: facts.coverage.total,
    available: clamp(Math.min(facts.coverage.available, facts.coverage.total - gaps.length), 0, facts.coverage.total),
  }

  return {
    verdict,
    score: verdict === 'UNKNOWN' ? 0 : finalScore,
    headline,
    summary,
    checks: ordered.map(({ clause: _clause, critical: _critical, blocking: _blocking, ...check }) => check),
    criticalFlags,
    coverage,
    incomplete,
    gaps,
    haptic: verdict === 'SAFE' ? 'safe' : verdict === 'DANGER' ? 'danger' : 'caution',
    requiresOverride: verdict === 'DANGER',
    recommendedSlippageBps: recommendedSlippageBps(facts.liquidityUsd, facts.extensions, facts.liquidityCeilingUsd ?? null),
    trusted,
  }
}

function unique(parts: string[]): string[] {
  return [...new Set(parts)]
}

function capitalize(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text
}

function joinClauses(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? ''
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

export const VERDICT_RANK: Record<RiskVerdict, number> = { SAFE: 0, UNKNOWN: 1, CAUTION: 1, DANGER: 2 }
