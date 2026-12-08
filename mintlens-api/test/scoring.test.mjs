import assert from 'node:assert/strict'
import { test } from 'node:test'
import { recommendedSlippageBps, scoreRisk } from '../src/scoring.ts'

/** A healthy, established, verified token. Individual tests override single facts. */
function facts(overrides = {}) {
  return {
    hasMarket: true,
    liquidityUsd: 2_500_000,
    fdvUsd: 90_000_000,
    volume24hUsd: 400_000,
    poolCount: 12,
    oldestPoolAgeHours: 24 * 300,
    verified: true,
    listedOnCoinGecko: true,
    gtScore: 82,
    mintAuthority: false,
    freezeAuthority: false,
    honeypot: false,
    authoritySource: 'solana-rpc',
    holderCount: 46_000,
    top10Pct: 22,
    holderTrendPct: 3,
    developerHoldingPct: 0,
    sellPressure: 0.5,
    sellPressureWindow: 'h1',
    buys24h: 900,
    sells24h: 880,
    changeH1: 0.4,
    changeH24: 2.1,
    liquidityDrainPct: 0,
    communitySusReports: 0,
    extensions: [],
    hasSocials: true,
    smartMoneySellShare: 0.4,
    coverage: { available: 10, total: 10 },
    ...overrides,
  }
}

const unverified = { verified: false, listedOnCoinGecko: false }

test('a deep, old, verified token is low risk', () => {
  const risk = scoreRisk(facts())
  assert.equal(risk.verdict, 'SAFE')
  assert.ok(risk.score >= 90, `score ${risk.score}`)
  assert.equal(risk.criticalFlags.length, 0)
  assert.equal(risk.haptic, 'safe')
  assert.equal(risk.requiresOverride, false)
  assert.equal(risk.headline, 'Low risk')
})

test('SKR-like facts (verified, active mint authority, concentrated treasury) stay low risk with a visible note', () => {
  const risk = scoreRisk(facts({ liquidityUsd: 504_000, mintAuthority: true, top10Pct: 61.5, gtScore: 70 }))
  assert.equal(risk.verdict, 'SAFE')
  const top10 = risk.checks.find((c) => c.id === 'top10')
  assert.equal(top10.severity, 'warn')
  assert.equal(risk.checks.find((c) => c.id === 'mint_authority').severity, 'info')
  assert.match(risk.summary, /61\.5%/)
})

test('the same authorities on an unverified token are failures', () => {
  const risk = scoreRisk(facts({ ...unverified, mintAuthority: true, freezeAuthority: true }))
  assert.equal(risk.verdict, 'DANGER')
  assert.ok(risk.criticalFlags.some((f) => /mint and freeze/i.test(f)))
  assert.equal(risk.checks.find((c) => c.id === 'mint_authority').severity, 'fail')
  assert.equal(risk.checks.find((c) => c.id === 'freeze_authority').severity, 'fail')
})

test('liquidity under $5K is always high risk, whatever else looks good', () => {
  const risk = scoreRisk(facts({ liquidityUsd: 3_200 }))
  assert.equal(risk.verdict, 'DANGER')
  assert.ok(risk.score < 45)
  assert.ok(risk.criticalFlags.some((f) => /Liquidity under \$5K/.test(f)))
  assert.equal(risk.requiresOverride, true)
  assert.equal(risk.haptic, 'danger')
})

test('a honeypot flag forces high risk', () => {
  const risk = scoreRisk(facts({ honeypot: true }))
  assert.equal(risk.verdict, 'DANGER')
  assert.ok(risk.criticalFlags.includes('Flagged as a honeypot'))
})

test('buys with zero sells is treated as a behavioural honeypot', () => {
  const risk = scoreRisk(facts({ ...unverified, honeypot: null, buys24h: 140, sells24h: 0 }))
  assert.equal(risk.verdict, 'DANGER')
  assert.ok(risk.checks.some((c) => c.id === 'no_sells' && c.severity === 'fail'))
})

test('liquidity being pulled forces high risk', () => {
  const risk = scoreRisk(facts({ liquidityDrainPct: 72 }))
  assert.equal(risk.verdict, 'DANGER')
  assert.ok(risk.criticalFlags.some((f) => /72% of liquidity removed/.test(f)))
})

test('a fresh, thin, unlisted launch lands in caution or worse, never low risk', () => {
  const risk = scoreRisk(
    facts({ ...unverified, liquidityUsd: 60_000, fdvUsd: 900_000, oldestPoolAgeHours: 5, holderCount: 420, top10Pct: 34, gtScore: 41, hasSocials: false, holderTrendPct: null, liquidityDrainPct: null, smartMoneySellShare: null }),
  )
  assert.notEqual(risk.verdict, 'SAFE')
  assert.ok(risk.checks.some((c) => c.id === 'age' && c.severity === 'warn'))
})

test('a permanent delegate on an unverified Token-2022 mint is critical; on a verified one it is a warning', () => {
  const ext = [{ id: 'permanent_delegate', label: 'Permanent delegate', severity: 'fail', detail: 'An authority can move or burn tokens.' }]
  const bad = scoreRisk(facts({ ...unverified, extensions: ext }))
  assert.equal(bad.verdict, 'DANGER')
  assert.ok(bad.criticalFlags.includes('Permanent delegate'))
  const ok = scoreRisk(facts({ extensions: ext }))
  assert.notEqual(ok.verdict, 'DANGER')
  assert.equal(ok.checks.find((c) => c.id === 'ext_permanent_delegate').severity, 'warn')
})

test('no market data and no token info is UNKNOWN, not a guess', () => {
  const risk = scoreRisk(
    facts({ hasMarket: false, liquidityUsd: null, fdvUsd: null, oldestPoolAgeHours: null, mintAuthority: null, freezeAuthority: null, honeypot: null, holderCount: null, top10Pct: null, gtScore: null, sellPressure: null, buys24h: null, sells24h: null, ...unverified, hasSocials: null, holderTrendPct: null, developerHoldingPct: null, liquidityDrainPct: null, smartMoneySellShare: null }),
  )
  assert.equal(risk.verdict, 'UNKNOWN')
  assert.equal(risk.headline, 'Not enough data')
})

test('missing signals never raise the score above what known signals justify', () => {
  const known = scoreRisk(facts({ ...unverified }))
  const blindSpots = scoreRisk(facts({ ...unverified, mintAuthority: null, freezeAuthority: null, top10Pct: null }))
  assert.ok(blindSpots.score < known.score)
})

test('a check that could not run is not a check that passed: gaps cap the verdict below low risk', () => {
  for (const gap of [{ mintAuthority: null, freezeAuthority: null }, { top10Pct: null }, { unavailable: ['pools and order flow'] }]) {
    const risk = scoreRisk(facts(gap))
    assert.equal(risk.verdict, 'CAUTION', JSON.stringify(gap))
    assert.equal(risk.incomplete, true)
    assert.ok(risk.score <= 74, `score ${risk.score}`)
    assert.equal(risk.headline, 'Incomplete scan')
    assert.equal(risk.haptic, 'caution')
    assert.ok(risk.checks.some((c) => c.id === 'incomplete' && c.severity === 'warn'))
  }
  const authority = scoreRisk(facts({ mintAuthority: null, freezeAuthority: null }))
  assert.deepEqual(authority.gaps, ['mint and freeze authority'])
  assert.match(authority.summary, /mint and freeze authority could not be checked/)
  const both = scoreRisk(facts({ top10Pct: null, unavailable: ['price data'] }))
  assert.deepEqual(both.gaps, ['price data', 'holder concentration'])
})

test('a complete scan reports no gaps, and gaps never soften a high-risk verdict', () => {
  const complete = scoreRisk(facts())
  assert.equal(complete.incomplete, false)
  assert.deepEqual(complete.gaps, [])
  const rug = scoreRisk(facts({ ...unverified, liquidityUsd: 1_800, top10Pct: null }))
  assert.equal(rug.verdict, 'DANGER')
  assert.equal(rug.incomplete, true)
  assert.equal(rug.headline, 'High risk')
  assert.equal(rug.requiresOverride, true)
})

test('checks are ordered worst first and carry their data source', () => {
  const risk = scoreRisk(facts({ ...unverified, liquidityUsd: 18_000, top10Pct: 55 }))
  const rank = { fail: 3, warn: 2, info: 1, pass: 0 }
  for (let i = 1; i < risk.checks.length; i++) assert.ok(rank[risk.checks[i - 1].severity] >= rank[risk.checks[i].severity])
  for (const check of risk.checks) assert.ok(['coingecko', 'geckoterminal', 'solana-rpc', 'derived'].includes(check.source))
})

test('recommended slippage widens as liquidity thins and adds any transfer tax', () => {
  assert.equal(recommendedSlippageBps(5_000_000), 50)
  assert.equal(recommendedSlippageBps(300_000), 100)
  assert.equal(recommendedSlippageBps(60_000), 200)
  assert.equal(recommendedSlippageBps(3_000), 500)
  assert.equal(recommendedSlippageBps(300_000, [{ id: 'transfer_fee', label: 'Transfer tax 2%', severity: 'warn', detail: '' }]), 300)
})
