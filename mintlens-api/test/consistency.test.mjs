// Radar and X-Ray tell the same story: whatever makes a Radar card "high risk" makes the full scan "High risk"
// too. Also the rules behind that: liquidity bounded by the pools when the token's own figure is missing, a crash
// in progress, and supply concentration on established tokens.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { quickRisk } from '../src/pools.ts'
import { recommendedSlippageBps, scoreRisk } from '../src/scoring.ts'

const check = (risk, id) => risk.checks.find((c) => c.id === id)

/** An established token listed on CoinGecko: ten months of trading, deep liquidity, nothing wrong with it. */
function established(overrides = {}) {
  return {
    hasMarket: true,
    liquidityUsd: 2_500_000,
    fdvUsd: 90_000_000,
    oldestPoolAgeHours: 24 * 300,
    poolAgeIsLowerBound: false,
    gtVerified: true,
    listedOnCoinGecko: true,
    gtScore: 82,
    mintAuthority: false,
    freezeAuthority: false,
    honeypot: null,
    authoritySource: 'solana-rpc',
    holderCount: 46_000,
    top10Pct: 22,
    holderTrendPct: 3,
    holderTrendDays: 7,
    developerHoldingPct: 0,
    sellPressure: 0.5,
    sellPressureWindow: 'h1',
    buys24h: 900,
    sells24h: 880,
    buyers24h: 400,
    sellers24h: 380,
    changeH1: 0.4,
    changeH24: 2.1,
    liquidityDrainPct: 0,
    liquidityDrainWindowHours: 24,
    communitySusReports: 0,
    extensions: [],
    hasSocials: true,
    coverage: { available: 10, total: 10 },
    ...overrides,
  }
}

/** A token from the Radar's "Just launched" list: minutes old, unlisted, CoinGecko's own liquidity figure not out yet. */
function launched(overrides = {}) {
  return established({
    liquidityUsd: null,
    fdvUsd: 40_000,
    oldestPoolAgeHours: 0.02,
    gtVerified: false,
    listedOnCoinGecko: false,
    gtScore: null,
    holderCount: 60,
    top10Pct: 35,
    holderTrendPct: null,
    holderTrendDays: null,
    developerHoldingPct: 3,
    sellPressure: null,
    sellPressureWindow: null,
    buys24h: 25,
    sells24h: 12,
    buyers24h: null,
    sellers24h: null,
    changeH1: 5,
    changeH24: null,
    liquidityDrainPct: null,
    liquidityDrainWindowHours: null,
    communitySusReports: null,
    hasSocials: false,
    ...overrides,
  })
}

// ── Radar ⇒ X-Ray ────────────────────────────────────────────────────────────

/**
 * One token seen twice: as the Radar card's pool and as the facts the full scan reads. The card's pool is the token's
 * only one, so the pool list is complete and its reserve caps the token's liquidity when CoinGecko's own figure is
 * missing; the "token liquidity" gap is set the way the X-Ray sets it.
 */
function seen(token) {
  const pool = {
    address: 'pool',
    name: 'NEW / SOL',
    dex: 'PumpSwap',
    createdAt: null,
    ageHours: token.ageHours,
    reserveUsd: token.reserveUsd,
    baseAddress: 'mint',
    quoteAddress: 'sol',
    base: { address: 'mint', symbol: 'NEW', name: 'New', imageUrl: null, coingeckoCoinId: token.listed ? 'new' : null },
    quote: null,
    attrs: {
      transactions: { h24: { buys: token.buys, sells: token.sells, ...(token.buyers != null ? { buyers: token.buyers, sellers: token.sellers } : {}) } },
      price_change_percentage: { h1: String(token.h1) },
    },
  }
  const missing = token.tokenLiquidityUsd === null
  const ceiling = missing && token.reserveUsd !== null ? token.reserveUsd : null
  const facts = (token.ageHours < 24 ? launched : established)({
    listedOnCoinGecko: token.listed,
    gtVerified: token.listed,
    liquidityUsd: token.tokenLiquidityUsd,
    liquidityCeilingUsd: ceiling,
    noPoolReserves: token.reserveUsd === null,
    oldestPoolAgeHours: token.ageHours,
    buys24h: token.buys,
    sells24h: token.sells,
    buyers24h: token.buyers ?? null,
    sellers24h: token.sellers ?? null,
    changeH1: token.h1,
    unavailable: missing && !(ceiling !== null && ceiling < 25_000) ? ['token liquidity'] : [],
  })
  return { pool, facts }
}

const BASES = {
  established: { listed: true, reserveUsd: 2_500_000, tokenLiquidityUsd: 2_500_000, ageHours: 24 * 300, buys: 900, sells: 880, buyers: 400, sellers: 380, h1: 0.4 },
  'established but unlisted': { listed: false, reserveUsd: 2_500_000, tokenLiquidityUsd: 2_500_000, ageHours: 24 * 300, buys: 900, sells: 880, buyers: 400, sellers: 380, h1: 0.4 },
  'just launched': { listed: false, reserveUsd: 60_000, tokenLiquidityUsd: null, ageHours: 0.02, buys: 25, sells: 12, buyers: null, sellers: null, h1: 5 },
}

/** Every condition that makes a Radar card "high". `unlistedOnly`: the X-Ray judges it only on unlisted tokens. */
const RADAR_HIGH = {
  'pool reserve under $5K, token figure missing': { reserveUsd: 1_380, tokenLiquidityUsd: null },
  'no liquidity figure anywhere': { reserveUsd: null, tokenLiquidityUsd: null, unlistedOnly: true },
  '30+ buys and zero sells': { buys: 40, sells: 0 },
  'almost nobody sells (17 sellers for 2,024 buyers)': { buyers: 2_024, sellers: 17 },
  'down 40% or more in the last hour': { h1: -45 },
}

test('whatever makes a Radar card high risk makes the X-Ray High risk too', () => {
  for (const [baseName, base] of Object.entries(BASES)) {
    assert.notEqual(quickRisk(seen(base).pool).level, 'high', `${baseName} is not high risk on its own`)
    for (const [triggerName, { unlistedOnly = false, ...trigger }] of Object.entries(RADAR_HIGH)) {
      if (unlistedOnly && base.listed) continue
      const { pool, facts } = seen({ ...base, ...trigger })
      const label = `${baseName} + ${triggerName}`
      assert.equal(quickRisk(pool).level, 'high', `Radar: ${label}`)
      const risk = scoreRisk(facts)
      assert.equal(risk.verdict, 'DANGER', `X-Ray: ${label}: ${risk.criticalFlags.join('; ')} (${risk.score})`)
      assert.ok(risk.criticalFlags.length > 0, `X-Ray: ${label} names its deal-breaker`)
    }
  }
})

test('live fresh-list tokens (2026-12-08) that were Radar high and X-Ray Caution are now High risk', () => {
  // DUDE: $1.38K in its pool, minutes old, CoinGecko's own figure not out yet.
  const dude = scoreRisk(launched({ liquidityCeilingUsd: 1_380 }))
  assert.equal(dude.verdict, 'DANGER')
  assert.equal(check(dude, 'liquidity').label, 'Liquidity at most $1.38K')
  assert.ok(dude.criticalFlags.includes('Liquidity under $5K (at most $1.38K)'))
  assert.ok(!dude.gaps.includes('token liquidity'), 'the liquidity check reached a conclusion')
  // MOL: $182.21 in its pool and down 82% in the hour.
  const mol = scoreRisk(launched({ liquidityCeilingUsd: 182.21, changeH1: -82 }))
  assert.equal(mol.verdict, 'DANGER')
  assert.ok(mol.criticalFlags.includes('Liquidity under $5K (at most $182.21)'))
  assert.ok(mol.criticalFlags.includes('Price down 82% in the last hour'))
})

// ── Radar: almost nobody sells, and which reasons a card shows ───────────────

/** A Radar pool: by default deep, old, unlisted and quietly two-sided. */
function card({ reserveUsd = 300_000, ageHours = 500, fdv = null, listed = false, h1 = 0, tx = { buys: 10, sells: 10 } } = {}) {
  return {
    address: 'p',
    name: 'X / SOL',
    dex: 'Raydium',
    createdAt: null,
    ageHours,
    reserveUsd,
    baseAddress: 'x',
    quoteAddress: 'sol',
    base: { address: 'x', symbol: 'X', name: 'X', imageUrl: null, coingeckoCoinId: listed ? 'x' : null },
    quote: null,
    attrs: { ...(fdv !== null ? { fdv_usd: String(fdv) } : {}), transactions: { h24: tx }, price_change_percentage: { h1: String(h1) } },
  }
}

test('Radar flags almost nobody selling on the same line as the X-Ray: under 2% high, under 5% warn, 200+ buyers', () => {
  // Trending on 2026-12-08: Poppy, STRN, BXBL and QRL. X-Ray called all four High risk; their cards said "Under a day old".
  for (const [buyers, sellers] of [[2_024, 17], [1_982, 27], [1_972, 26], [2_030, 23]]) {
    const risk = quickRisk(card({ ageHours: 5, tx: { buys: 2_400, sells: 40, buyers, sellers } }))
    assert.equal(risk.level, 'high', `${sellers}/${buyers}`)
    assert.equal(risk.reasons[0], `${sellers} sellers vs ${buyers.toLocaleString('en-US')} buyers`)
    const xray = scoreRisk(launched({ liquidityUsd: 60_000, oldestPoolAgeHours: 5, buys24h: 2_400, sells24h: 40, buyers24h: buyers, sellers24h: sellers }))
    assert.equal(xray.verdict, 'DANGER', 'the X-Ray agrees')
  }
  const few = quickRisk(card({ tx: { buys: 1_500, sells: 60, buyers: 1_000, sellers: 40 } }))
  assert.equal(few.level, 'warn')
  assert.deepEqual(few.reasons, ['40 sellers vs 1,000 buyers'])
  assert.deepEqual(quickRisk(card({ tx: { buys: 300, sells: 2, buyers: 250, sellers: 1 } })).reasons, ['1 seller vs 250 buyers'])
  assert.deepEqual(quickRisk(card({ tx: { buys: 1_500, sells: 90, buyers: 1_000, sellers: 50 } })).reasons, [], '5% is two-sided enough')
  assert.deepEqual(quickRisk(card({ tx: { buys: 20, sells: 5, buyers: 199, sellers: 0 } })).reasons, [], 'under 200 buyers says nothing yet')
  assert.deepEqual(quickRisk(card({ tx: { buys: 10, sells: 10 } })).reasons, [], 'pools without wallet counts are not flagged')
})

test('a token with zero sells is flagged once, as "Zero sells"', () => {
  const risk = quickRisk(card({ tx: { buys: 400, sells: 0, buyers: 300, sellers: 0 } }))
  assert.equal(risk.level, 'high')
  assert.deepEqual(risk.reasons, ['Zero sells'])
})

test("a card's three reasons always include why it is high risk", () => {
  // In the order they are found, the crash would come fourth and be cut off.
  const crash = quickRisk(card({ reserveUsd: 300, ageHours: 5, fdv: 5_000_000_000, h1: -50 }))
  assert.equal(crash.level, 'high')
  assert.deepEqual(crash.reasons, ['Liquidity $300.00', '-50% in 1h', 'Under a day old'])
  const sellers = quickRisk(card({ reserveUsd: 20_000, ageHours: 5, fdv: 5_000_000_000, tx: { buys: 2_400, sells: 40, buyers: 2_024, sellers: 17 } }))
  assert.deepEqual(sellers.reasons, ['17 sellers vs 2,024 buyers', 'Thin liquidity $20.0K', 'Under a day old'])
  // Warnings alone keep the order they are found in.
  assert.deepEqual(quickRisk(card({ reserveUsd: 12_000, ageHours: 0.5 })).reasons, ['Thin liquidity $12.0K', 'Minutes old'])
})

// ── Liquidity bounded by the pools ───────────────────────────────────────────

test('a pool-reserve ceiling under $5K fails liquidity outright, with the reason spelled out', () => {
  const risk = scoreRisk(launched({ liquidityCeilingUsd: 1_380 }))
  const liq = check(risk, 'liquidity')
  assert.equal(liq.severity, 'fail')
  assert.equal(liq.impact, -35)
  assert.equal(
    liq.detail,
    "CoinGecko has not published this token's own liquidity figure yet, but its pools hold $1.38K in total, so it cannot be more. Even a small sell collapses the price, and the pool can be emptied in one transaction.",
  )
  assert.match(risk.summary, /at most \$1\.38K of liquidity/)
  assert.equal(risk.recommendedSlippageBps, 500)
  // An otherwise spotless listed token is no exception: the ceiling does not care who issued it.
  const listed = scoreRisk(established({ liquidityUsd: null, liquidityCeilingUsd: 4_200 }))
  assert.equal(listed.verdict, 'DANGER')
  assert.ok(listed.criticalFlags.includes('Liquidity under $5K (at most $4.20K)'))
})

test('a ceiling between $5K and $25K is thin liquidity: a fail without a deal-breaker, and never low risk', () => {
  const risk = scoreRisk(established({ liquidityUsd: null, liquidityCeilingUsd: 12_000 }))
  const liq = check(risk, 'liquidity')
  assert.equal(liq.label, 'Liquidity at most $12.0K')
  assert.equal(liq.severity, 'fail')
  assert.equal(liq.impact, -25)
  assert.match(liq.detail, /^CoinGecko has not published this token's own liquidity figure yet, but its pools hold \$12\.0K in total, so it cannot be more\. Very thin liquidity/)
  assert.deepEqual(risk.criticalFlags, [])
  assert.notEqual(risk.verdict, 'SAFE')
  assert.match(risk.summary, /thin liquidity \(at most \$12\.0K\)/)
  assert.equal(risk.incomplete, false, 'nothing is left unchecked')
})

test('a ceiling of $25K or more proves nothing: liquidity stays unknown and the gap stays open', () => {
  const risk = scoreRisk(established({ liquidityUsd: null, liquidityCeilingUsd: 74_000, unavailable: ['token liquidity'] }))
  const liq = check(risk, 'liquidity')
  assert.equal(liq.label, 'Liquidity unknown')
  assert.equal(liq.severity, 'info')
  assert.equal(liq.impact, -3)
  assert.equal(liq.detail, 'CoinGecko did not report how much liquidity the token has just now. Its pools hold $74.0K in total, counting both sides.')
  assert.ok(risk.gaps.includes('token liquidity'))
  assert.notEqual(risk.verdict, 'SAFE')
  assert.equal(risk.recommendedSlippageBps, 300)
  // Without any ceiling the wording is what it was.
  assert.equal(check(scoreRisk(established({ liquidityUsd: null })), 'liquidity').detail, 'CoinGecko did not report how much liquidity the token has just now.')
})

test('pools that hold nothing at all are no tradable liquidity', () => {
  const risk = scoreRisk(launched({ liquidityCeilingUsd: 0 }))
  assert.equal(check(risk, 'liquidity').label, 'No DEX liquidity')
  assert.equal(risk.verdict, 'DANGER')
})

test('the recommended slippage uses the ceiling only to widen it, and only without the token figure', () => {
  assert.equal(recommendedSlippageBps(null), 300)
  assert.equal(recommendedSlippageBps(null, [], 182), 500)
  assert.equal(recommendedSlippageBps(null, [], 9_999), 500)
  assert.equal(recommendedSlippageBps(null, [], 10_000), 300)
  assert.equal(recommendedSlippageBps(null, [], 5_000_000), 300, 'a ceiling cannot prove depth')
  assert.equal(recommendedSlippageBps(2_500_000, [], 1_000), 50, 'the token figure wins')
  assert.equal(recommendedSlippageBps(null, [{ id: 'transfer_fee', label: 'Transfer tax 5%', detail: '', severity: 'warn', feeBps: 500 }], 1_000), 1000)
})

// ── No liquidity figure anywhere ─────────────────────────────────────────────

test('an unlisted token with no liquidity figure for itself or any pool is treated as having none', () => {
  const risk = scoreRisk(launched({ noPoolReserves: true, unavailable: ['token liquidity'] }))
  const liq = check(risk, 'liquidity')
  assert.equal(liq.label, 'No liquidity figure')
  assert.equal(liq.severity, 'fail')
  assert.equal(liq.impact, -25)
  assert.equal(liq.detail, 'CoinGecko reports no liquidity for this token or for any of its pools. Treat it as having none until a rescan shows otherwise.')
  assert.ok(risk.criticalFlags.includes('No reported liquidity on an unlisted token'))
  assert.equal(risk.verdict, 'DANGER')
  assert.match(risk.summary, /no reported liquidity/)
})

test('a listed token without liquidity figures, or one whose pools are only partly reported, keeps "Liquidity unknown"', () => {
  const listed = scoreRisk(established({ liquidityUsd: null, noPoolReserves: true, unavailable: ['token liquidity'] }))
  assert.equal(check(listed, 'liquidity').label, 'Liquidity unknown')
  assert.equal(check(listed, 'liquidity').impact, -3)
  assert.deepEqual(listed.criticalFlags, [])
  const partly = scoreRisk(launched({ noPoolReserves: false, unavailable: ['token liquidity'] }))
  assert.equal(check(partly, 'liquidity').label, 'Liquidity unknown')
  assert.ok(!partly.criticalFlags.includes('No reported liquidity on an unlisted token'))
})

// ── A crash in progress ──────────────────────────────────────────────────────

test('a drop of 40% or more in the hour is a deal-breaker; 30 to 40% is a plain fail', () => {
  for (const h1 of [-40, -45, -82]) {
    const risk = scoreRisk(established({ changeH1: h1 }))
    const crash = check(risk, 'crash_h1')
    assert.equal(crash.severity, 'fail')
    assert.equal(crash.impact, -25)
    assert.ok(risk.criticalFlags.includes(`Price down ${Math.abs(h1)}% in the last hour`), String(h1))
    assert.equal(risk.verdict, 'DANGER', String(h1))
  }
  const steep = scoreRisk(established({ changeH1: -35 }))
  assert.equal(check(steep, 'crash_h1').impact, -10)
  assert.deepEqual(steep.criticalFlags, [])
  assert.equal(steep.verdict, 'CAUTION', 'a failed check still withholds "low risk"')
  assert.equal(check(scoreRisk(established({ changeH1: -29 })), 'crash_h1'), undefined)
})

// ── Supply concentration on established tokens ───────────────────────────────

test('an established token whose top 10 hold 95%+ is Caution, not High risk, and never low risk', () => {
  // USD1, xStocks and Backpack stocks: issuer and custody wallets, hundreds of thousands to millions in liquidity.
  for (const facts of [
    established({ top10Pct: 97.3 }),
    established({ top10Pct: 99.9, liquidityUsd: 24_900_000, mintAuthority: true, freezeAuthority: true }),
    established({ top10Pct: 96.1, liquidityUsd: 467_000, holderCount: 3_100 }),
  ]) {
    const risk = scoreRisk(facts)
    const top10 = check(risk, 'top10')
    assert.equal(top10.severity, 'warn')
    assert.equal(top10.impact, -18)
    assert.match(top10.detail, /issuer, custody or exchange wallets, but check who they are before you size a position/)
    assert.deepEqual(risk.criticalFlags, [])
    assert.equal(risk.verdict, 'CAUTION')
    assert.ok(risk.score <= 74)
    assert.match(risk.summary, new RegExp(`top-10 wallets holding ${facts.top10Pct}%`))
    assert.ok(!('blocking' in top10), 'internal fields stay internal')
  }
})

test('95%+ in ten wallets stays a deal-breaker unless the token is established', () => {
  const cases = {
    unlisted: launched({ top10Pct: 97 }),
    'listed but under a month old': established({ top10Pct: 97, oldestPoolAgeHours: 24 * 10 }),
    'listed with under $100K': established({ top10Pct: 97, liquidityUsd: 60_000 }),
    'listed, age unknown (undetermined)': established({ top10Pct: 97, oldestPoolAgeHours: null }),
    'listed, liquidity unknown (undetermined)': established({ top10Pct: 97, liquidityUsd: null }),
  }
  for (const [name, facts] of Object.entries(cases)) {
    const risk = scoreRisk(facts)
    const top10 = check(risk, 'top10')
    assert.equal(top10.severity, 'fail', name)
    assert.equal(top10.impact, -35, name)
    assert.ok(risk.criticalFlags.includes('Top 10 wallets hold 97% of supply'), name)
    assert.equal(risk.verdict, 'DANGER', name)
  }
})

// ── Regressions ──────────────────────────────────────────────────────────────

test('under 95% an established token is judged exactly as before', () => {
  const risk = scoreRisk(established({ top10Pct: 94.4 }))
  const top10 = check(risk, 'top10')
  assert.equal(top10.severity, 'warn')
  assert.equal(top10.impact, -12)
  assert.equal(top10.detail, 'Supply is highly concentrated. For established projects this is usually treasury, staking or exchange wallets.')
  assert.equal(risk.verdict, 'SAFE')
  assert.equal(risk.score, 88)
})

test('with the token figure present, the pool ceiling and pool reserves change nothing', () => {
  const variants = [
    established(),
    established({ liquidityUsd: 3_000 }),
    established({ liquidityUsd: 12_000, listedOnCoinGecko: false }),
    launched({ liquidityUsd: 40_000 }),
    launched({ liquidityUsd: 1_000_000, changeH1: -35 }),
  ]
  for (const facts of variants) {
    const plain = scoreRisk(facts)
    for (const extra of [{ liquidityCeilingUsd: 1_000 }, { liquidityCeilingUsd: 90_000 }, { noPoolReserves: true }]) {
      assert.deepEqual(scoreRisk({ ...facts, ...extra }), plain, `${facts.liquidityUsd} with ${JSON.stringify(extra)}`)
    }
  }
})
