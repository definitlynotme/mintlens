// Verdict trustworthiness: what may and may not be called "low risk", and what trust excuses.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scoreRisk, trustLevel } from '../src/scoring.ts'
import { quickRisk } from '../src/pools.ts'
import { buildGuard } from '../src/swap.ts'

/** A healthy, established token listed on CoinGecko. */
function listed(overrides = {}) {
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

/** The same token with no CoinGecko listing: every allowance for established projects is gone. */
const unlisted = (overrides = {}) => listed({ listedOnCoinGecko: false, gtVerified: false, ...overrides })

const check = (risk, id) => risk.checks.find((c) => c.id === id)

// ── Fixtures shaped after live scans (2026-12-08) ────────────────────────────

test('UBF-type launch (unlisted, 23 h old, $3.7B FDV on $2M liquidity) is not low risk', () => {
  const risk = scoreRisk(
    unlisted({ liquidityUsd: 1_948_927, fdvUsd: 3_666_298_476, oldestPoolAgeHours: 23, top10Pct: 0.5, holderCount: 4962, holderTrendPct: null, gtScore: null, sellPressure: 0.144, buyers24h: 4735, sellers24h: 3840 }),
  )
  assert.notEqual(risk.verdict, 'SAFE')
  assert.ok(['CAUTION', 'DANGER'].includes(risk.verdict))
  assert.equal(risk.trusted, false)
  assert.match(check(risk, 'fdv_liquidity').label, /1,881× liquidity/)
  assert.match(risk.summary, /valuation/)
  assert.match(risk.summary, /23 h-old pool/)
})

test('LIANG-type token (listed, $33K liquidity, 6 days old) is caution, and says why', () => {
  const risk = scoreRisk(listed({ liquidityUsd: 32_747, fdvUsd: 636_495, oldestPoolAgeHours: 137, top10Pct: 23.8, holderCount: 1746, holderTrendPct: null, developerHoldingPct: 0.14 }))
  assert.equal(risk.verdict, 'CAUTION')
  assert.equal(risk.trusted, false, 'a CoinGecko listing alone does not earn trust')
  assert.equal(risk.headline, 'Caution')
  assert.match(risk.summary, /^Not low risk yet: /)
  assert.match(risk.summary, /modest liquidity \(\$32\.7K\)/)
  assert.match(risk.summary, /only 6 days of trading history/)
  assert.ok(risk.score <= 74)
})

test('none of the reviewer scenarios is ever low risk, listed or not', () => {
  const scenarios = {
    'a 40-minute pool': { oldestPoolAgeHours: 0.67 },
    'down 35% in 1h with 85% sells': { changeH1: -35, sellPressure: 0.85 },
    'creator holds 35%': { developerHoldingPct: 35 },
    'down 60% in 24h': { changeH24: -60 },
    'only 30 holders': { holderCount: 30 },
    '49% of liquidity pulled': { liquidityDrainPct: 49 },
  }
  for (const [name, change] of Object.entries(scenarios)) {
    for (const base of [listed, unlisted]) {
      const risk = scoreRisk(base(change))
      assert.notEqual(risk.verdict, 'SAFE', `${name} (${base.name})`)
      assert.ok(risk.score <= 74, `${name} (${base.name}) score ${risk.score}`)
      assert.notEqual(risk.headline, 'Low risk')
    }
  }
})

test('a token that has not earned trust needs two weeks of trading before it can be low risk', () => {
  const young = scoreRisk(unlisted({ oldestPoolAgeHours: 24 * 10 }))
  assert.equal(young.verdict, 'CAUTION')
  assert.match(young.summary, /only 10 days of trading history/)
  const proven = scoreRisk(unlisted({ oldestPoolAgeHours: 24 * 15 }))
  assert.equal(proven.verdict, 'SAFE')
})

test('red-line tokens keep their verdicts: SKR, BONK, JUP, NVDAx no worse; USDC, wSOL, JitoSOL never high risk', () => {
  const tokens = {
    SKR: { want: 'SAFE', min: 87, facts: listed({ liquidityUsd: 508_963, oldestPoolAgeHours: 7750, poolAgeIsLowerBound: true, mintAuthority: true, top10Pct: 61.3, holderCount: 46_216, gtScore: 70, communitySusReports: 4, buyers24h: 816, sellers24h: 944 }) },
    BONK: { want: 'SAFE', min: 98, facts: listed({ liquidityUsd: 1_300_688, oldestPoolAgeHours: 34_400, poolAgeIsLowerBound: true, top10Pct: 41.04, holderCount: 1_015_268 }) },
    JUP: { want: 'SAFE', min: 93, facts: listed({ liquidityUsd: 3_142_903, oldestPoolAgeHours: 24_830, poolAgeIsLowerBound: true, top10Pct: 64.69 }) },
    NVDAx: {
      want: 'SAFE',
      min: 77,
      facts: listed({
        liquidityUsd: 3_904_756,
        oldestPoolAgeHours: 12_699,
        poolAgeIsLowerBound: true,
        mintAuthority: true,
        freezeAuthority: true,
        top10Pct: 65.64,
        extensions: [
          { id: 'permanent_delegate', label: 'Permanent delegate', severity: 'fail', detail: 'An authority can move or burn tokens.' },
          { id: 'pausable', label: 'Pausable', severity: 'warn', detail: 'The issuer can pause all transfers.' },
          { id: 'confidential', label: 'Confidential transfers', severity: 'info', detail: 'Balances can be hidden.' },
        ],
      }),
    },
    USDC: { want: 'SAFE', facts: listed({ liquidityUsd: 297_010_286, oldestPoolAgeHours: 5320, poolAgeIsLowerBound: true, mintAuthority: true, freezeAuthority: true, top10Pct: 39.2 }) },
    wSOL: { want: 'SAFE', facts: listed({ liquidityUsd: 16_048_271_130, fdvUsd: 815_571_757, oldestPoolAgeHours: 5320, poolAgeIsLowerBound: true, top10Pct: 59.1, communitySusReports: 13 }) },
    JitoSOL: { want: 'SAFE', facts: listed({ liquidityUsd: 4_835_706, oldestPoolAgeHours: 30_050, poolAgeIsLowerBound: true, mintAuthority: true, top10Pct: 37.07 }) },
  }
  for (const [name, { want, min, facts }] of Object.entries(tokens)) {
    const risk = scoreRisk(facts)
    assert.equal(risk.verdict, want, `${name}: ${risk.verdict} ${risk.score} ${risk.summary}`)
    assert.equal(risk.trusted, true, name)
    if (min !== undefined) assert.ok(risk.score >= min, `${name} score ${risk.score} < ${min}`)
  }
  // Community reports on a trusted token are noise from junk pools, not a penalty.
  const sol = scoreRisk(tokens.wSOL.facts)
  assert.equal(check(sol, 'sus_reports').severity, 'info')
  assert.equal(check(sol, 'sus_reports').impact, 0)
})

test('trust needs a CoinGecko listing, 30 days of trading and $100K of liquidity; GeckoTerminal verification alone gives none', () => {
  assert.equal(trustLevel({ listedOnCoinGecko: true, oldestPoolAgeHours: 24 * 31, liquidityUsd: 150_000 }), 'trusted')
  assert.equal(trustLevel({ listedOnCoinGecko: true, oldestPoolAgeHours: 24 * 20, liquidityUsd: 5_000_000 }), 'untrusted')
  assert.equal(trustLevel({ listedOnCoinGecko: true, oldestPoolAgeHours: 24 * 300, liquidityUsd: 60_000 }), 'untrusted')
  assert.equal(trustLevel({ listedOnCoinGecko: false, oldestPoolAgeHours: 24 * 300, liquidityUsd: 9_000_000 }), 'untrusted')
  assert.equal(trustLevel({ listedOnCoinGecko: true, oldestPoolAgeHours: null, liquidityUsd: 9_000_000 }), 'undetermined')

  const gtOnly = scoreRisk(unlisted({ gtVerified: true, mintAuthority: true, freezeAuthority: true }))
  assert.equal(gtOnly.verdict, 'DANGER', 'a GT-verified but unlisted token gets no allowance for active authorities')
  assert.equal(check(gtOnly, 'mint_authority').severity, 'fail')
  assert.match(check(gtOnly, 'listing').detail, /verified on GeckoTerminal/)

  const tooYoung = scoreRisk(listed({ oldestPoolAgeHours: 24 * 20, mintAuthority: true, freezeAuthority: true }))
  assert.equal(tooYoung.verdict, 'DANGER', 'a listed token younger than 30 days is not excused')
})

test('when trust cannot be read, issuer powers are warnings: no free pass, and no false alarm on a blue chip', () => {
  const usdcDuringOutage = scoreRisk(listed({ liquidityUsd: null, mintAuthority: true, freezeAuthority: true, unavailable: ['price data'] }))
  assert.notEqual(usdcDuringOutage.verdict, 'DANGER')
  assert.notEqual(usdcDuringOutage.verdict, 'SAFE')
  assert.equal(check(usdcDuringOutage, 'mint_authority').severity, 'warn')
  assert.equal(check(usdcDuringOutage, 'freeze_authority').severity, 'warn')
  assert.equal(usdcDuringOutage.criticalFlags.length, 0)
})

test('some powers are never excused, however established the token', () => {
  const ext = (id, label, severity = 'fail', extra = {}) => ({ id, label, severity, detail: label, ...extra })
  for (const extension of [ext('non_transferable', 'Non-transferable'), ext('default_frozen', 'Accounts frozen by default')]) {
    const risk = scoreRisk(listed({ extensions: [extension] }))
    assert.equal(risk.verdict, 'DANGER', extension.id)
    assert.ok(risk.criticalFlags.includes(extension.label))
  }
  const taxed = scoreRisk(listed({ extensions: [ext('transfer_fee', 'Transfer tax 12%', 'fail', { feeBps: 1200 })] }))
  assert.notEqual(taxed.verdict, 'SAFE')
  assert.equal(check(taxed, 'ext_transfer_fee').severity, 'fail')
  const confiscatory = scoreRisk(listed({ extensions: [ext('transfer_fee', 'Transfer tax 30%', 'fail', { feeBps: 3000 })] }))
  assert.equal(confiscatory.verdict, 'DANGER')
  assert.ok(confiscatory.criticalFlags.some((f) => /Transfer tax of 30%/.test(f)))
  // Ten wallets holding the whole supply is a deal-breaker on any token that has not earned trust...
  const concentrated = scoreRisk(unlisted({ top10Pct: 96 }))
  assert.equal(concentrated.verdict, 'DANGER')
  assert.ok(concentrated.criticalFlags.some((f) => /96%/.test(f)))
  // ...and on an established one (issuer, custody and exchange wallets) it still keeps the token out of "low risk".
  const custodied = scoreRisk(listed({ top10Pct: 96 }))
  assert.equal(custodied.verdict, 'CAUTION')
  assert.deepEqual(custodied.criticalFlags, [])
})

test('valuation against liquidity is judged at any depth for an unlisted token, and the multiple is capped in text', () => {
  const deep = scoreRisk(unlisted({ liquidityUsd: 2_000_000, fdvUsd: 3_600_000_000 }))
  assert.equal(check(deep, 'fdv_liquidity').severity, 'fail')
  assert.match(check(deep, 'fdv_liquidity').label, /1,800×/)
  const absurd = scoreRisk(unlisted({ liquidityUsd: 6_000, fdvUsd: 900_000_000 }))
  assert.match(check(absurd, 'fdv_liquidity').label, /over 10,000×/)
  assert.equal(check(scoreRisk(listed({ liquidityUsd: 2_000_000, fdvUsd: 3_600_000_000 })), 'fdv_liquidity'), undefined)
})

test('a full page of pools gives only a lower bound on age: no age penalty and no "Trading for" claim', () => {
  const risk = scoreRisk(unlisted({ oldestPoolAgeHours: 100, poolAgeIsLowerBound: true }))
  const age = check(risk, 'age')
  assert.equal(age.impact, 0)
  assert.doesNotMatch(age.label, /^Trading for \d/)
  assert.equal(risk.verdict, 'CAUTION')
  assert.match(risk.summary, /confirmed trading history/)
  assert.match(check(scoreRisk(listed({ poolAgeIsLowerBound: true })), 'age').label, /^Trading for at least/)
})

test('top traders no longer move the verdict', () => {
  const risk = scoreRisk(listed({ smartMoneySellShare: 0.97 }))
  assert.equal(check(risk, 'smart_money'), undefined)
  assert.ok(!risk.checks.some((c) => /top traders/i.test(c.label)))
})

test('a behavioural honeypot: hundreds of buyers and almost no sellers', () => {
  const few = scoreRisk(unlisted({ buyers24h: 400, sellers24h: 15 }))
  assert.equal(check(few, 'sell_ratio').severity, 'fail')
  assert.equal(few.criticalFlags.length, 0)
  assert.notEqual(few.verdict, 'SAFE')
  const none = scoreRisk(unlisted({ buyers24h: 400, sellers24h: 5 }))
  assert.equal(none.verdict, 'DANGER')
  assert.equal(check(none, 'no_sells').severity, 'fail', 'treated like zero sells so the swap guard refuses buys')
  assert.ok(none.criticalFlags.some((f) => /Almost nobody sells/.test(f)))
  const small = scoreRisk(unlisted({ buyers24h: 150, sellers24h: 2 }))
  assert.equal(check(small, 'sell_ratio'), undefined, 'too few buyers to judge')
})

test('a missing honeypot flag is said out loud, not passed', () => {
  const risk = scoreRisk(listed({ honeypot: null }))
  const hp = check(risk, 'honeypot')
  assert.equal(hp.severity, 'info')
  assert.equal(hp.impact, 0)
  assert.match(hp.detail, /no honeypot check/i)
})

test('unknown liquidity is a gap, not a number made up from pools', () => {
  const risk = scoreRisk(listed({ liquidityUsd: null, unavailable: ['token liquidity'] }))
  assert.equal(check(risk, 'liquidity').label, 'Liquidity unknown')
  assert.equal(risk.incomplete, true)
  assert.notEqual(risk.verdict, 'SAFE')
  assert.equal(risk.criticalFlags.length, 0)
})

test('coverage never claims a signal that is listed as a gap', () => {
  const one = scoreRisk(listed({ unavailable: ['token security info'] }))
  assert.equal(one.coverage.total, 10)
  assert.ok(one.coverage.available <= 9)
  const three = scoreRisk(listed({ top10Pct: null, mintAuthority: null, unavailable: ['token security info'] }))
  assert.deepEqual(three.gaps, ['token security info', 'mint and freeze authority', 'holder concentration'])
  assert.ok(three.coverage.available <= 7)
  assert.equal(scoreRisk(listed()).coverage.available, 10)
})

test('liquidity removal is graded, and its window is stated when the events cover less than a day', () => {
  assert.equal(check(scoreRisk(listed({ liquidityDrainPct: 12 })), 'lp_drain').severity, 'warn')
  assert.equal(check(scoreRisk(listed({ liquidityDrainPct: 30 })), 'lp_drain').severity, 'fail')
  const pulled = scoreRisk(listed({ liquidityDrainPct: 60, liquidityDrainWindowHours: 6 }))
  assert.equal(pulled.verdict, 'DANGER')
  assert.ok(pulled.criticalFlags.some((f) => /removed in the last 6 h/.test(f)))
})

test('holder labels: real plurals, the actual trend span, and no "0 holders"', () => {
  assert.equal(check(scoreRisk(listed({ holderCount: 1 })), 'holders').label, '1 holder')
  assert.equal(check(scoreRisk(listed({ holderCount: 0 })), 'holders'), undefined)
  assert.equal(check(scoreRisk(listed({ holderCount: 2400 })), 'holders').label, '2,400 holders')
  assert.match(check(scoreRisk(listed({ holderTrendPct: 4, holderTrendDays: 5 })), 'holder_trend').label, /in 5d$/)
})

test('radar quick-risk flags valuation only on small unlisted tokens, with the multiple capped', () => {
  const pool = (fdv, reserve, coinId = null) => ({
    address: 'p',
    name: 'X / SOL',
    dex: 'Raydium',
    createdAt: null,
    ageHours: 500,
    reserveUsd: reserve,
    baseAddress: 'x',
    quoteAddress: 'sol',
    base: { address: 'x', symbol: 'X', name: 'X', imageUrl: null, coingeckoCoinId: coinId },
    quote: null,
    attrs: { fdv_usd: String(fdv), transactions: { h24: { buys: 10, sells: 10 } } },
  })
  assert.deepEqual(quickRisk(pool(5_000_000_000, 100_000)).reasons, ['FDV over 10,000× liquidity'])
  assert.deepEqual(quickRisk(pool(60_000_000, 100_000)).reasons, ['FDV 600× liquidity'])
  assert.deepEqual(quickRisk(pool(5_000_000_000, 300_000)).reasons, [], 'deep pools are left to the full scan')
  assert.deepEqual(quickRisk(pool(57_000_000, 100_000, 'raydium')).reasons, [], 'listed tokens are not flagged for valuation')
})

test('the swap guard refuses buys of tokens that tax every transfer 30% or more, or that almost nobody can sell', () => {
  const xray = (extensions, checks = []) => ({
    token: { symbol: 'TAX' },
    market: { liquidityUsd: 200_000 },
    security: { honeypot: null, extensions },
    risk: { verdict: 'DANGER', score: 20, summary: 'Red flags.', checks, criticalFlags: [] },
  })
  const tax = (bps) => [{ id: 'transfer_fee', label: `Transfer tax ${bps / 100}%`, severity: 'fail', detail: '', feeBps: bps }]
  const args = { buyingRisk: true, priceImpactPct: 0.1, tradeUsd: 50, slippageBps: 100 }
  assert.equal(buildGuard({ ...args, xray: xray(tax(3500)) }).blocked, true)
  assert.equal(buildGuard({ ...args, xray: xray(tax(1200)) }).blocked, false)
  assert.equal(buildGuard({ ...args, xray: xray(tax(3500)), buyingRisk: false }).blocked, false, 'selling out is never blocked')
  assert.equal(buildGuard({ ...args, xray: xray([{ id: 'default_frozen', label: 'Accounts frozen by default', severity: 'fail', detail: '' }]) }).blocked, true)
  assert.equal(buildGuard({ ...args, xray: xray([], [{ id: 'no_sells', label: '5 sellers for 400 buyers', severity: 'fail', impact: -40 }]) }).blocked, true)
})
