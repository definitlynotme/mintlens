// Guarded swap: the CoinGecko fair-price check, the sell side (exit from an alert) and SKR as a pay-with token.
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import {
  EXTREME_IMPACT_BLOCK_PCT,
  EXTREME_ROUNDTRIP_LOSS_BLOCK_PCT,
  FAIR_MIN_LEG_USD,
  FAIR_MIN_OUT_UNITS,
  FAIR_OVERRIDE_PCT,
  FAIR_WARN_PCT,
  buildGuard,
  buildValuation,
  fairPriceOf,
} from '../src/swap.ts'
import { handleRequest } from '../src/worker.ts'
import { BONK, SKR, TEST_KEY, USDC, WSOL, fixture, jsonResponse, makeWallet, mockFetch, resetAll } from './helpers.mjs'

beforeEach(resetAll)

const DEMO = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'demo', SESSION_SECRET: 'test-secret' }

function call(env, fetchFn, method, path, { body } = {}) {
  const headers = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  return handleRequest(new Request(`https://api.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, fetchFn)
}

const quoteUrl = (inputMint, outputMint, amount) => `/v1/swap/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}`

/** A CoinGecko `tokens/multi` row. */
const tokenRow = (address, symbol, decimals, priceUsd) => ({ id: `solana_${address}`, type: 'token', attributes: { address, symbol, name: symbol, decimals, price_usd: String(priceUsd) } })

/** Serves `tokens/multi` from `rows` (mint → row); every other CoinGecko call falls through to the default fixtures. */
const multiFrom = (rows) => (call) => {
  const m = /\/onchain\/networks\/solana\/tokens\/multi\/(.+)$/.exec(call.path)
  if (!m) return undefined
  return jsonResponse({ data: m[1].split(',').map((mint) => rows[mint]).filter(Boolean), included: [] })
}

/** A Jupiter quote for any pair, shaped like the recorded fixture. */
const jupQuote = (inputMint, outputMint, inAmount, outAmount, extra = {}) => ({
  ...fixture('jup_quote.json'),
  inputMint,
  outputMint,
  inAmount,
  outAmount,
  otherAmountThreshold: String(Math.floor(Number(outAmount) * 0.99)),
  routePlan: [{ swapInfo: { label: 'Meteora DLMM', inputMint, outputMint, inAmount, outAmount }, percent: 100, bps: null }],
  ...extra,
})

// ── The rule ─────────────────────────────────────────────────────────────────

test('fair price: a buy compares what you pay with what CoinGecko says the tokens are worth', () => {
  // 1 SOL at $100 for 9,500 tokens CoinGecko prices at $0.01 = $95 of tokens: 5.26% over.
  const buy = fairPriceOf({ inAmount: '1000000000', outAmount: '9500000000' }, { priceUsd: 100, decimals: 9 }, { priceUsd: 0.01, decimals: 6 }, false)
  assert.equal(buy.inUsd, 100)
  assert.equal(buy.outUsd, 95)
  assert.equal(buy.premiumPct, 5.26)
  // A sell compares what you receive with what you give up: $100 of tokens for $96 of USDC is 4% less.
  const sell = fairPriceOf({ inAmount: '10000000000', outAmount: '96000000' }, { priceUsd: 0.01, decimals: 6 }, { priceUsd: 1, decimals: 6 }, true)
  assert.equal(sell.premiumPct, 4)
  // Beating CoinGecko's price is negative, never a warning.
  assert.ok(fairPriceOf({ inAmount: '1000000', outAmount: '1100000' }, { priceUsd: 1, decimals: 6 }, { priceUsd: 1, decimals: 6 }, false).premiumPct < 0)
  // Dust is not compared: a leg under $1, or an output of fewer than 1,000 base units, rounds too coarsely.
  assert.equal(fairPriceOf({ inAmount: '500000', outAmount: '450000' }, { priceUsd: 1, decimals: 6 }, { priceUsd: 1, decimals: 6 }, false), null, 'a $0.50 leg')
  assert.equal(FAIR_MIN_LEG_USD, 1)
  assert.equal(fairPriceOf({ inAmount: '2000000', outAmount: String(FAIR_MIN_OUT_UNITS - 1) }, { priceUsd: 1, decimals: 6 }, { priceUsd: 2000, decimals: 0 }, false), null, 'too few output units')
  assert.ok(fairPriceOf({ inAmount: '2000000', outAmount: '1000' }, { priceUsd: 1, decimals: 6 }, { priceUsd: 0.002, decimals: 0 }, false))
  // No price for a side, or nothing to value, means no measurement — never a made-up 0%.
  assert.equal(fairPriceOf({ inAmount: '1', outAmount: '1' }, undefined, { priceUsd: 1, decimals: 6 }, false), null)
  assert.equal(fairPriceOf({ inAmount: '1000', outAmount: '0' }, { priceUsd: 1, decimals: 6 }, { priceUsd: 1, decimals: 6 }, false), null)
})

test(`the guard warns from ${FAIR_WARN_PCT}% over CoinGecko and needs an override from ${FAIR_OVERRIDE_PCT}%`, () => {
  const xray = {
    token: { symbol: 'PUMP' },
    market: { liquidityUsd: 500_000 },
    security: { honeypot: false, extensions: [] },
    risk: { verdict: 'SAFE', score: 90, summary: 'Fine.', checks: [], criticalFlags: [] },
  }
  const guard = (premiumPct, buyingRisk = true) => buildGuard({ xray, buyingRisk, priceImpactPct: 0.2, tradeUsd: 50, slippageBps: 100, fair: { inUsd: 50, outUsd: 48, premiumPct } })

  const fine = guard(1.99)
  assert.equal(fine.premiumVsCoinGeckoPct, 1.99)
  assert.equal(fine.warnings.length, 0)
  assert.equal(fine.requiresOverride, false)

  const warned = guard(2)
  assert.equal(warned.requiresOverride, false)
  assert.match(warned.warnings.join(' '), /pays 2% more than CoinGecko's on-chain price for PUMP/)

  const stopped = guard(5)
  assert.equal(stopped.requiresOverride, true)
  assert.equal(stopped.blocked, false, 'an overpriced route needs a decision, it is not blocked')
  assert.equal(stopped.fairInUsd, 50)
  assert.equal(stopped.fairOutUsd, 48)

  // On a sell the same number reads as receiving less, and only warns: CoinGecko's price can lag, and an exit is never
  // held back behind the override by it.
  assert.match(guard(6.4, false).warnings.join(' '), /receive 6.4% less than CoinGecko's on-chain price for PUMP/)
  assert.equal(guard(6.4, false).requiresOverride, false)
  assert.equal(guard(40, false).requiresOverride, false)

  // The text rounds down: just under the threshold never reads "5%".
  const under = guard(4.97)
  assert.equal(under.requiresOverride, false)
  assert.match(under.warnings.join(' '), /pays 4.9% more/)
  assert.match(guard(5.04).warnings.join(' '), /pays 5% more/)

  // Not measured: the fields are null and nothing is claimed.
  const unmeasured = buildGuard({ xray, buyingRisk: true, priceImpactPct: 0.2, tradeUsd: 50, slippageBps: 100 })
  assert.equal(unmeasured.premiumVsCoinGeckoPct, null)
  assert.equal(unmeasured.fairInUsd, null)
  assert.equal(unmeasured.warnings.length, 0)
})

// ── The quote endpoint ───────────────────────────────────────────────────────

test('a dust-sized quote carries no fair-price check', async () => {
  // 0.0001 SOL ≈ $0.006: the legs are too small to compare.
  const fetchFn = mockFetch({ jupiter: (c) => (c.path.endsWith('/quote') ? jsonResponse(jupQuote(WSOL, SKR, '100000', '697287')) : undefined) })
  const q = await (await call(DEMO, fetchFn, 'GET', quoteUrl(WSOL, SKR, '100000'))).json()
  assert.equal(q.guard.premiumVsCoinGeckoPct, null)
  assert.equal(q.guard.fairInUsd, null)
  assert.equal(q.quote._mintlens.fair, undefined)
})

test('the CoinGecko price behind the check is at most about 10 seconds old in this server\'s cache', async () => {
  const fetchFn = mockFetch()
  await call(DEMO, fetchFn, 'GET', quoteUrl(WSOL, SKR, '100000000'))
  const realNow = Date.now
  Date.now = () => realNow() + 11_000
  try {
    await call(DEMO, fetchFn, 'GET', quoteUrl(WSOL, SKR, '100000000'))
  } finally {
    Date.now = realNow
  }
  assert.equal(fetchFn.cgCalls().filter((c) => c.path.includes('/tokens/multi/')).length, 2, 'refetched after 11 s')
})

test('a quote carries the fair-price check measured from CoinGecko on-chain prices', async () => {
  const fetchFn = mockFetch()
  const q = await (await call(DEMO, fetchFn, 'GET', quoteUrl(WSOL, SKR, '100000000'))).json()
  // 0.1 SOL at $61 = $6.10 paid; 697.287859 SKR at CoinGecko's fixture price ≈ $6.09.
  assert.equal(q.guard.fairInUsd, 6.1)
  assert.ok(Math.abs(q.guard.fairOutUsd - 697.287859 * 0.008730615812) < 0.001)
  assert.ok(q.guard.premiumVsCoinGeckoPct > 0 && q.guard.premiumVsCoinGeckoPct < FAIR_WARN_PCT)
  assert.equal(q.guard.requiresOverride, false)
  const multi = fetchFn.cgCalls().filter((c) => c.path.includes('/tokens/multi/'))
  assert.equal(multi.length, 1, 'both sides are priced in one CoinGecko call')
  assert.match(multi[0].path, new RegExp(`${WSOL},${SKR}$`))
})

test('a route far above CoinGecko needs the override at build time too, and the sealed check cannot be edited', async () => {
  // CoinGecko values SKR 10% below what this route charges.
  const rows = { [WSOL]: tokenRow(WSOL, 'SOL', 9, 61), [SKR]: tokenRow(SKR, 'SKR', 6, 0.0079) }
  const fetchFn = mockFetch({ cg: multiFrom(rows) })
  const wallet = await makeWallet()
  const q = await (await call(DEMO, fetchFn, 'GET', quoteUrl(WSOL, SKR, '100000000'))).json()
  assert.ok(q.guard.premiumVsCoinGeckoPct >= 10, `premium ${q.guard.premiumVsCoinGeckoPct}`)
  assert.equal(q.guard.requiresOverride, true)
  assert.match(q.guard.warnings.join(' '), /more than CoinGecko's on-chain price for SKR/)

  const refused = await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote: q.quote, userPublicKey: wallet.address } })
  assert.equal(refused.status, 409)
  assert.equal((await refused.json()).code, 'override_required')
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote: q.quote, userPublicKey: wallet.address, override: true } })).status, 200)

  // Lowering the sealed premium to dodge the override breaks the seal; so does dropping the check.
  const seal = q.quote._mintlens
  const lowered = { ...q.quote, _mintlens: { ...seal, fair: { ...seal.fair, premiumPct: 0.1 } } }
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote: lowered, userPublicKey: wallet.address } })).status, 403)
  const { fair: _dropped, ...withoutFair } = seal
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote: { ...q.quote, _mintlens: withoutFair }, userPublicKey: wallet.address } })).status, 403)
  const mangled = { ...q.quote, _mintlens: { ...seal, fair: 'cheap' } }
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote: mangled, userPublicKey: wallet.address } })).status, 403)
})

test('no CoinGecko price means no fair-price claim — the swap still quotes', async () => {
  const fetchFn = mockFetch({ cg: (c) => (c.path.includes('/tokens/multi/') ? jsonResponse({ status: { error_code: 429 } }, 429) : undefined) })
  const res = await call(DEMO, fetchFn, 'GET', quoteUrl(WSOL, SKR, '100000000'))
  assert.equal(res.status, 200)
  const q = await res.json()
  assert.equal(q.guard.premiumVsCoinGeckoPct, null)
  assert.equal(q.guard.fairInUsd, null)
  assert.equal(q.quote._mintlens.fair, undefined, 'a quote without a check seals exactly as before')
  const wallet = await makeWallet()
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote: q.quote, userPublicKey: wallet.address } })).status, 200)
})

test('majors-only pairs still make no CoinGecko call at all', async () => {
  const fetchFn = mockFetch({ jupiter: (c) => (c.path.endsWith('/quote') ? jsonResponse(jupQuote(WSOL, USDC, '100000000', '6100000')) : undefined) })
  const q = await (await call(DEMO, fetchFn, 'GET', quoteUrl(WSOL, USDC, '100000000'))).json()
  assert.equal(q.guard.premiumVsCoinGeckoPct, null)
  assert.equal(fetchFn.cgCalls().length, 0)
})

// ── The sell side: "Exit to USDC" from a Watchdog alert ──────────────────────

test('exit to USDC: the sold token is X-Rayed as a sell and priced against CoinGecko', async () => {
  // 1,000,000 BONK (5 decimals) for 1.80 USDC; CoinGecko values it at about $1.95, so the route gives ~7.6% less.
  const inAmount = String(1_000_000 * 1e5)
  const rows = { [BONK]: tokenRow(BONK, 'Bonk', 5, 0.000001947885286), [USDC]: tokenRow(USDC, 'USDC', 6, 1) }
  const fetchFn = mockFetch({
    cg: multiFrom(rows),
    jupiter: (c) => (c.path.endsWith('/quote') ? jsonResponse(jupQuote(BONK, USDC, inAmount, '1800000')) : undefined),
  })
  const res = await call(DEMO, fetchFn, 'GET', quoteUrl(BONK, USDC, inAmount))
  assert.equal(res.status, 200)
  const q = await res.json()
  assert.ok(fetchFn.cgCalls().some((c) => c.path.endsWith(`/tokens/${BONK}/info`)), 'the token being sold is the one X-Rayed')
  assert.equal(q.guard.blocked, false, 'selling is never blocked')
  assert.ok(Math.abs(q.guard.premiumVsCoinGeckoPct - (1 - 1.8 / 1.947885286) * 100) < 0.01)
  assert.match(q.guard.warnings.join(' '), /You would receive 7.5% less than CoinGecko's on-chain price for/)
  // BONK's own verdict sets the override; the fair-price gap alone never does on a sell.
  const rested = buildGuard({ xray: null, buyingRisk: false, priceImpactPct: 0.5, tradeUsd: 1.95, slippageBps: 100, fair: { inUsd: 1.95, outUsd: 1.8, premiumPct: q.guard.premiumVsCoinGeckoPct } })
  assert.equal(rested.requiresOverride, false)
})

test('a sell of a token nobody can buy back is still allowed: the unsellable block is for buys only', () => {
  const trap = {
    token: { symbol: 'TRAP' },
    market: { liquidityUsd: 20_000 },
    security: { honeypot: true, extensions: [{ id: 'default_frozen' }] },
    risk: { verdict: 'DANGER', score: 4, summary: 'Red flags.', checks: [{ id: 'no_sells' }], criticalFlags: [] },
  }
  const exit = buildGuard({ xray: trap, buyingRisk: false, priceImpactPct: 1, tradeUsd: 20, slippageBps: 500, fair: { inUsd: 20, outUsd: 19.8, premiumPct: 1 } })
  assert.equal(exit.blocked, false)
  assert.equal(exit.requiresOverride, true, 'a HIGH RISK token still needs the explicit decision')
  assert.equal(exit.premiumVsCoinGeckoPct, 1)
})

// ── SKR as a pay-with token ──────────────────────────────────────────────────

test('paying with SKR checks the token being bought, not SKR', async () => {
  const fetchFn = mockFetch({
    jupiter: (c) => {
      if (!c.path.endsWith('/quote')) return undefined
      if (c.query.inputMint === SKR) return jsonResponse(jupQuote(SKR, BONK, '1000000000', '448000000000'))
      return jsonResponse(jupQuote(BONK, SKR, '448000000000', '992000000'))
    },
  })
  const q = await (await call(DEMO, fetchFn, 'GET', quoteUrl(SKR, BONK, '1000000000'))).json()
  const infos = fetchFn.cgCalls().filter((c) => c.path.endsWith('/info'))
  assert.ok(infos.some((c) => c.path.includes(BONK)))
  assert.ok(!infos.some((c) => c.path.includes(SKR)), 'SKR is the payment, not the risk')
  // 1,000 SKR ≈ $8.73 at CoinGecko for 4,480,000 BONK ≈ $8.73.
  assert.ok(Math.abs(q.guard.premiumVsCoinGeckoPct) < 0.5, `premium ${q.guard.premiumVsCoinGeckoPct}`)
  assert.equal(q.guard.verdict === 'UNKNOWN', false)
  assert.equal(q.exitQuote.status, 'ok')
})

test('receiving SKR for a long-tail token X-Rays the token sold, as a sell', async () => {
  const fetchFn = mockFetch({ jupiter: (c) => (c.path.endsWith('/quote') ? jsonResponse(jupQuote(BONK, SKR, '448000000000', '1000000000')) : undefined) })
  const q = await (await call(DEMO, fetchFn, 'GET', quoteUrl(BONK, SKR, '448000000000'))).json()
  const infos = fetchFn.cgCalls().filter((c) => c.path.endsWith('/info'))
  assert.ok(infos.some((c) => c.path.includes(BONK)))
  assert.ok(!infos.some((c) => c.path.includes(SKR)))
  assert.equal(q.guard.blocked, false)
})

test('SKR against SOL or USDC is still X-Rayed: it is not a major', async () => {
  const fetchFn = mockFetch()
  const q = await (await call(DEMO, fetchFn, 'GET', quoteUrl(WSOL, SKR, '100000000'))).json()
  assert.ok(fetchFn.cgCalls().some((c) => c.path.endsWith(`/tokens/${SKR}/info`)))
  assert.equal(q.guard.verdict, 'SAFE')
})

// ── Valuation conflicts, reverse exit quotes, and quote/build parity ─────────

test('extreme 100% impact with contradicting CoinGecko price flags conflict, never shows $0, and blocks buy identically at quote and build', async () => {
  // Mirrors the real lookalike SKR bug: 0.1 SOL ($5.75) -> 283.93 SKR valued at $5.75 on CoinGecko,
  // while Jupiter reports 100% priceImpactPct.
  const rows = { [WSOL]: tokenRow(WSOL, 'SOL', 9, 57.5), [SKR]: tokenRow(SKR, 'SKR', 6, 0.02025) }
  const fetchFn = mockFetch({
    cg: multiFrom(rows),
    jupiter: (c) => {
      if (!c.path.endsWith('/quote')) return undefined
      if (c.query.inputMint === WSOL) {
        return jsonResponse(jupQuote(WSOL, SKR, '100000000', '283930000', { priceImpactPct: '1.0', swapUsdValue: '5.75' }))
      }
      // Reverse exit quote returns no route.
      return jsonResponse({ errorCode: 'COULD_NOT_FIND_ANY_ROUTE' }, 400)
    },
  })
  const res = await call(DEMO, fetchFn, 'GET', quoteUrl(WSOL, SKR, '100000000'))
  assert.equal(res.status, 200)
  const q = await res.json()
  assert.equal(q.outUsd, null, 'never fabricates $0.00 from inUsd * (1 - 100%)')
  assert.equal(q.valuation.status, 'conflict')
  assert.equal(q.valuation.refOutUsd, 5.75)
  assert.match(q.valuation.note, /Cannot value reliably/)
  assert.equal(q.exitQuote.status, 'no_route')
  assert.equal(q.guard.blocked, true)
  assert.equal(q.guard.blockReason, 'extreme_impact')
  assert.equal(q.guard.priceImpactPct, 100)

  // /v1/swap/build enforces the exact same block even when override is true.
  const wallet = await makeWallet()
  const built = await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote: q.quote, userPublicKey: wallet.address, override: true } })
  assert.equal(built.status, 403)
  assert.equal((await built.json()).code, 'swap_blocked')

  // Editing or stripping the sealed exit/valuation check breaks the HMAC seal.
  const seal = q.quote._mintlens
  const tamperedExit = { ...q.quote, _mintlens: { ...seal, exit: { status: 'ok', roundTripLossPct: 0.5 } } }
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote: tamperedExit, userPublicKey: wallet.address, override: true } })).status, 403)
  const { val: _dropVal, ...withoutVal } = seal
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote: { ...q.quote, _mintlens: withoutVal }, userPublicKey: wallet.address, override: true } })).status, 403)
})

test('reverse exit quote measures round-trip exitability: healthy buys pass, no-route and >=90% loss buys pause, sells stay open', async () => {
  const wallet = await makeWallet()
  // 1. Healthy buy: 0.1 SOL -> SKR -> 0.099 SOL back (1% round-trip loss) passes quote and build.
  const healthyFetch = mockFetch({
    jupiter: (c) => {
      if (!c.path.endsWith('/quote')) return undefined
      if (c.query.inputMint === WSOL) return jsonResponse(jupQuote(WSOL, SKR, '100000000', '697287859', { priceImpactPct: '0.004' }))
      return jsonResponse(jupQuote(SKR, WSOL, '697287859', '99000000', { priceImpactPct: '0.005' }))
    },
  })
  const healthy = await (await call(DEMO, healthyFetch, 'GET', quoteUrl(WSOL, SKR, '100000000'))).json()
  assert.equal(healthy.valuation.status, 'ok')
  assert.equal(healthy.valuation.source, 'coingecko')
  assert.ok(healthy.outUsd > 5)
  assert.equal(healthy.exitQuote.status, 'ok')
  assert.equal(healthy.exitQuote.roundTripLossPct, 1)
  assert.equal(healthy.guard.blocked, false)
  assert.equal((await call(DEMO, healthyFetch, 'POST', '/v1/swap/build', { body: { quote: healthy.quote, userPublicKey: wallet.address } })).status, 200)

  // 2. Normal buy quote but reverse exit has no route -> paused identically at quote and build.
  resetAll()
  const trapFetch = mockFetch({
    jupiter: (c) => {
      if (!c.path.endsWith('/quote')) return undefined
      if (c.query.inputMint === WSOL) return jsonResponse(jupQuote(WSOL, SKR, '100000000', '697287859', { priceImpactPct: '0.01' }))
      return jsonResponse({ errorCode: 'COULD_NOT_FIND_ANY_ROUTE' }, 400)
    },
  })
  const noExit = await (await call(DEMO, trapFetch, 'GET', quoteUrl(WSOL, SKR, '100000000'))).json()
  assert.equal(noExit.exitQuote.status, 'no_route')
  assert.equal(noExit.guard.blocked, true)
  assert.equal(noExit.guard.blockReason, 'no_exit_route')
  const noExitBuild = await call(DEMO, trapFetch, 'POST', '/v1/swap/build', { body: { quote: noExit.quote, userPublicKey: wallet.address, override: true } })
  assert.equal(noExitBuild.status, 403)
  assert.equal((await noExitBuild.json()).code, 'swap_blocked')

  // 3. Reverse exit returns <10% of input (>=90% round-trip loss) -> paused identically at quote and build.
  resetAll()
  const wipeoutFetch = mockFetch({
    jupiter: (c) => {
      if (!c.path.endsWith('/quote')) return undefined
      if (c.query.inputMint === WSOL) return jsonResponse(jupQuote(WSOL, SKR, '100000000', '697287859', { priceImpactPct: '0.02' }))
      return jsonResponse(jupQuote(SKR, WSOL, '697287859', '5000000', { priceImpactPct: '0.95' }))
    },
  })
  const wipeout = await (await call(DEMO, wipeoutFetch, 'GET', quoteUrl(WSOL, SKR, '100000000'))).json()
  assert.equal(wipeout.exitQuote.status, 'ok')
  assert.ok(wipeout.exitQuote.roundTripLossPct >= EXTREME_ROUNDTRIP_LOSS_BLOCK_PCT)
  assert.equal(wipeout.guard.blocked, true)
  assert.equal(wipeout.guard.blockReason, 'extreme_roundtrip_loss')
  assert.equal((await call(DEMO, wipeoutFetch, 'POST', '/v1/swap/build', { body: { quote: wipeout.quote, userPublicKey: wallet.address, override: true } })).status, 403)

  // 4. Selling out of an existing position is NEVER blocked, even at extreme 100% impact.
  resetAll()
  const sellFetch = mockFetch({
    jupiter: (c) => (c.path.endsWith('/quote') ? jsonResponse(jupQuote(SKR, WSOL, '697287859', '1000000', { priceImpactPct: '1.0' })) : undefined),
  })
  const sell = await (await call(DEMO, sellFetch, 'GET', quoteUrl(SKR, WSOL, '697287859'))).json()
  assert.equal(sell.exitQuote, null, 'sells do not run a reverse exit check')
  assert.equal(sell.guard.blocked, false, 'existing holders can always exit')
  assert.equal(sell.guard.requiresOverride, true)
  assert.equal((await call(DEMO, sellFetch, 'POST', '/v1/swap/build', { body: { quote: sell.quote, userPublicKey: wallet.address, override: true } })).status, 200)
})

test('swap handles no-route (422), upstream timeout (502), and expired quotes (410) cleanly', async () => {
  // No route on forward quote
  const noRouteFetch = mockFetch({ jupiter: () => jsonResponse({ errorCode: 'COULD_NOT_FIND_ANY_ROUTE' }, 400) })
  const noRoute = await call(DEMO, noRouteFetch, 'GET', quoteUrl(WSOL, SKR, '100000000'))
  assert.equal(noRoute.status, 422)
  assert.equal((await noRoute.json()).code, 'no_route')

  // Timeout / network abort on Jupiter
  resetAll()
  const timeoutFetch = mockFetch({
    jupiter: () => {
      const err = new Error('The operation was aborted')
      err.name = 'AbortError'
      throw err
    },
  })
  const timedOut = await call(DEMO, timeoutFetch, 'GET', quoteUrl(WSOL, SKR, '100000000'))
  assert.equal(timedOut.status, 502)
  assert.equal((await timedOut.json()).code, 'swap_unavailable')

  // Valuation helper directly: never returns $0 on extreme impact even without CoinGecko prices
  const v = buildValuation({
    checked: true,
    tradeUsd: 10,
    priceImpactPct: EXTREME_IMPACT_BLOCK_PCT,
    inAmount: '100000000',
    outAmount: '1000000',
    inputToken: undefined,
    outputToken: undefined,
  })
  assert.equal(v.status, 'unavailable')
  assert.equal(v.refOutUsd, null)
})

test('unverified reverse exit quote (timeout/error) never passes green: warns, sets exitUnverified, and requires explicit override at quote and build', async () => {
  const wallet = await makeWallet()
  const fetchFn = mockFetch({
    jupiter: (c) => {
      if (!c.path.endsWith('/quote')) return undefined
      if (c.query.inputMint === WSOL) return jsonResponse(jupQuote(WSOL, SKR, '100000000', '697287859', { priceImpactPct: '0.004' }))
      const err = new Error('Reverse quote timed out')
      err.name = 'AbortError'
      throw err
    },
  })
  const res = await call(DEMO, fetchFn, 'GET', quoteUrl(WSOL, SKR, '100000000'))
  assert.equal(res.status, 200)
  const q = await res.json()
  assert.equal(q.exitQuote.status, 'unavailable')
  assert.equal(q.guard.verdict, 'SAFE')
  assert.equal(q.guard.blocked, false)
  assert.equal(q.guard.exitUnverified, true)
  assert.equal(q.guard.requiresOverride, true)
  assert.match(q.guard.warnings.join(' '), /Immediate exit quote could not be verified/)

  // Building without explicit override is refused with 409 override_required.
  const refused = await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote: q.quote, userPublicKey: wallet.address } })
  assert.equal(refused.status, 409)
  assert.equal((await refused.json()).code, 'override_required')

  // Explicit override allows building.
  const allowed = await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote: q.quote, userPublicKey: wallet.address, override: true } })
  assert.equal(allowed.status, 200)

  // Tampering the sealed exit status from unavailable -> ok is caught by the HMAC seal.
  const seal = q.quote._mintlens
  const tampered = { ...q.quote, _mintlens: { ...seal, exit: { status: 'ok', roundTripLossPct: 0.2 } } }
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote: tampered, userPublicKey: wallet.address } })).status, 403)
})
