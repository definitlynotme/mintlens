import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { handleRequest } from '../src/worker.ts'
import { BONK, GHOST, SKR, SKR_POOL, TEST_KEY, analystFixtures, fixture, jsonResponse, mockFetch, resetAll } from './helpers.mjs'

beforeEach(resetAll)

const get = (path, env, fetchFn) => handleRequest(new Request(`https://api.test${path}`), env, fetchFn)
const ANALYST = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'analyst', SESSION_SECRET: 'test-secret' }
const DEMO = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'demo', SESSION_SECRET: 'test-secret' }

test('X-Ray on the Analyst plan fuses every CoinGecko endpoint with the on-chain mint account', async () => {
  const fetchFn = mockFetch()
  const res = await get(`/v1/xray/${SKR}`, ANALYST, fetchFn)
  assert.equal(res.status, 200)
  const x = await res.json()

  assert.equal(x.tier, 'analyst')
  assert.equal(x.stale, false)
  assert.equal(x.token.symbol, 'SKR')
  assert.equal(x.token.verified, true)
  assert.equal(x.token.coingeckoCoinId, 'seeker')
  assert.ok(x.market.priceUsd > 0)
  assert.ok(x.market.liquidityUsd > 400_000)
  assert.equal(x.market.poolCount, 20)
  assert.ok(x.market.oldestPoolAgeHours > 24 * 30)

  // CoinGecko says "yes"/"no"; the RPC read is the source of truth and agrees.
  assert.equal(x.security.mintAuthority, true)
  assert.equal(x.security.freezeAuthority, false)
  assert.equal(x.security.onchainVerified, true)
  assert.equal(x.security.tokenProgram, 'spl-token')
  assert.equal(x.security.honeypot, null) // "unknown" upstream stays unknown
  assert.ok(Math.abs(x.security.gtScore - 70.49) < 0.01)

  assert.equal(x.holders.count, 46239)
  assert.ok(Math.abs(x.holders.top10Pct - 61.5146) < 1e-6)
  assert.equal(x.holders.topHoldersSource, 'coingecko')
  assert.equal(x.holders.topHolders[0].label, 'Staking Vault')
  assert.equal(x.holders.trend.length, 8)
  assert.ok(x.holders.trendChangePct > 0)

  assert.ok(x.flow.h24.buys > 0 && x.flow.h24.sells > 0)
  assert.ok(x.flow.sellPressure > 0 && x.flow.sellPressure < 1)
  assert.equal(x.pools[0].address, SKR_POOL)
  assert.equal(x.pools[0].dex, 'Orca')
  assert.equal(x.pools[0].quoteSymbol, 'USDC')

  // Only the 24h window counts toward the drain: +5000 / -1200 → no net removal.
  assert.equal(x.liquidity.addedUsd, 5000)
  assert.equal(x.liquidity.removedUsd, 1200)
  assert.equal(x.liquidity.drainPct, 0)
  assert.equal(x.smartMoney.length, 6)
  assert.ok(x.whaleTrades.length > 0 && x.whaleTrades.length <= 8)
  for (let i = 1; i < x.whaleTrades.length; i++) assert.ok(x.whaleTrades[i - 1].usd >= x.whaleTrades[i].usd)

  assert.equal(x.risk.verdict, 'SAFE')
  assert.deepEqual(
    x.sources.filter((s) => s.state !== 'ok').map((s) => `${s.id}:${s.state}`),
    ['onchain_holders:skipped'],
  )
  assert.equal(x.risk.coverage.available, x.risk.coverage.total)
  assert.match(x.attribution.text, /CoinGecko/)
  assert.match(x.attribution.text, /GeckoTerminal/)
  assert.equal(x.attribution.coingecko.url, 'https://www.coingecko.com/en/api')

  // Every CoinGecko call went to the Pro root with the Pro header.
  const cg = fetchFn.cgCalls()
  assert.ok(cg.length >= 8)
  for (const call of cg) {
    assert.equal(call.host, 'pro-api.coingecko.com')
    assert.equal(call.headers['x-cg-pro-api-key'], TEST_KEY)
  }
})

test('on the Demo plan, Analyst-only endpoints are skipped without spending rate limit and reported as plan-restricted', async () => {
  const fetchFn = mockFetch()
  const res = await get(`/v1/xray/${SKR}`, DEMO, fetchFn)
  const x = await res.json()
  assert.equal(res.status, 200)
  assert.equal(x.tier, 'demo')
  assert.equal(x.risk.verdict, 'SAFE')
  assert.equal(x.liquidity, null)
  assert.equal(x.smartMoney, null)
  assert.deepEqual(x.holders.topHolders, [])
  assert.ok(Math.abs(x.holders.top10Pct - 61.5146) < 1e-6, 'top-10 share still comes from the Demo-tier info endpoint')

  const restricted = x.sources.filter((s) => s.state === 'plan_restricted').map((s) => s.id)
  assert.deepEqual(restricted.sort(), ['holders_chart', 'liquidity_events', 'top_holders', 'top_traders'])
  for (const s of x.sources.filter((s) => s.analystOnly)) assert.equal(s.state, 'plan_restricted')
  assert.ok(x.risk.coverage.available < x.risk.coverage.total)

  const paths = fetchFn.cgCalls().map((c) => c.path)
  assert.ok(!paths.some((p) => /top_holders|holders_chart|top_traders|liquidity_events/.test(p)), 'no Analyst-only call was made')
  for (const call of fetchFn.cgCalls()) {
    assert.equal(call.host, 'api.coingecko.com')
    assert.equal(call.headers['x-cg-demo-api-key'], TEST_KEY)
  }
})

test('a Demo key configured as analyst is detected from error 10011 and the proxy switches roots', async () => {
  const fetchFn = mockFetch({
    cg: (call) => (call.host === 'pro-api.coingecko.com' ? jsonResponse({ status: { error_code: 10011, error_message: 'Demo key on pro root' } }, 400) : undefined),
  })
  const x = await (await get(`/v1/xray/${SKR}`, ANALYST, fetchFn)).json()
  assert.equal(x.tier, 'demo')
  assert.equal(x.token.symbol, 'SKR')
  assert.ok(fetchFn.cgCalls().some((c) => c.host === 'api.coingecko.com' && c.headers['x-cg-demo-api-key'] === TEST_KEY))
})

test('the RPC cross-check overrides stale CoinGecko authority flags', async () => {
  const fetchFn = mockFetch({
    rpc: {
      getAccountInfo: () => ({
        value: { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: { parsed: { type: 'mint', info: { decimals: 6, supply: '1000', mintAuthority: null, freezeAuthority: null } } } },
      }),
    },
  })
  const x = await (await get(`/v1/xray/${SKR}`, DEMO, fetchFn)).json()
  assert.equal(x.security.mintAuthority, false, 'chain says revoked')
  assert.equal(x.security.onchainVerified, false, 'disagreement with CoinGecko is surfaced')
  assert.equal(x.risk.checks.find((c) => c.id === 'mint_authority').source, 'solana-rpc')
})

test('dangerous Token-2022 extensions are read from the mint and drive the verdict', async () => {
  const info = fixture('fx_bonk_info.json')
  info.data.attributes.gt_verified = false
  info.data.attributes.coingecko_coin_id = null
  const token = fixture('fx_bonk_token.json')
  token.data.attributes.coingecko_coin_id = null
  const fetchFn = mockFetch({
    cg: (call) => (call.path.endsWith(`/tokens/${BONK}/info`) ? jsonResponse(info) : call.path.endsWith(`/tokens/${BONK}`) ? jsonResponse(token) : undefined),
    rpc: {
      getAccountInfo: () => ({
        value: {
          owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
          data: {
            parsed: {
              type: 'mint',
              info: {
                decimals: 5,
                supply: '1000',
                mintAuthority: null,
                freezeAuthority: null,
                extensions: [
                  { extension: 'permanentDelegate', state: { delegate: GHOST } },
                  { extension: 'transferFeeConfig', state: { newerTransferFee: { transferFeeBasisPoints: 500 } } },
                ],
              },
            },
          },
        },
      }),
    },
  })
  const x = await (await get(`/v1/xray/${BONK}`, DEMO, fetchFn)).json()
  assert.equal(x.security.tokenProgram, 'token-2022')
  assert.deepEqual(x.security.extensions.map((e) => e.id).sort(), ['permanent_delegate', 'transfer_fee'])
  assert.equal(x.risk.verdict, 'DANGER')
  assert.ok(x.risk.criticalFlags.includes('Permanent delegate'))
  assert.ok(x.risk.recommendedSlippageBps >= 550, 'transfer tax is added to slippage')
})

test('a rate-limited upstream returns 503 instead of a made-up verdict', async () => {
  const fetchFn = mockFetch({ cg: () => jsonResponse({ status: { error_code: 429, error_message: 'Rate limit exceeded' } }, 429) })
  const res = await get(`/v1/xray/${SKR}`, DEMO, fetchFn)
  assert.equal(res.status, 503)
  const body = await res.json()
  assert.equal(body.code, 'rate_limited')
  assert.equal(res.headers.get('Retry-After'), '30')
})

test('a partly rate-limited scan is reported as incomplete, never as low risk, and is not cached', async () => {
  let limited = true
  const fetchFn = mockFetch({
    cg: (call) => (limited && /\/tokens\/[^/]+\/(info|pools)$/.test(call.path) ? jsonResponse({ status: { error_code: 429, error_message: 'Rate limit exceeded' } }, 429) : undefined),
    rpc: { getAccountInfo: () => ({ error: 'rpc down' }), getTokenLargestAccounts: () => ({ error: 'rpc down' }) },
  })
  const partial = await (await get(`/v1/xray/${SKR}`, DEMO, fetchFn)).json()
  assert.equal(partial.risk.incomplete, true)
  assert.notEqual(partial.risk.verdict, 'SAFE')
  assert.equal(partial.risk.headline, 'Incomplete scan')
  assert.ok(partial.risk.gaps.includes('pools and order flow'))
  assert.ok(partial.risk.gaps.includes('mint and freeze authority'))
  assert.ok(partial.risk.score <= 74)

  // The very next scan, with the sources back, is complete: nothing incomplete was cached.
  limited = false
  const full = await (await get(`/v1/xray/${SKR}`, DEMO, mockFetch())).json()
  assert.equal(full.risk.incomplete, false)
  assert.equal(full.risk.verdict, 'SAFE')
})

test('when CoinGecko fails after a good response, the cached copy is served and flagged stale', async () => {
  let down = false
  const fetchFn = mockFetch({ cg: () => (down ? jsonResponse({ status: { error_code: 429, error_message: 'Rate limit exceeded' } }, 429) : undefined) })
  const first = await (await get(`/v1/xray/${SKR}`, DEMO, fetchFn)).json()
  assert.equal(first.stale, false)

  // Let every cache entry expire, then take the upstream down.
  const realNow = Date.now
  Date.now = () => realNow() + 10 * 60_000
  try {
    down = true
    const res = await get(`/v1/xray/${SKR}`, DEMO, fetchFn)
    assert.equal(res.status, 200)
    const second = await res.json()
    assert.equal(second.stale, true)
    assert.equal(second.risk.verdict, first.risk.verdict)
    assert.equal(second.market.liquidityUsd, first.market.liquidityUsd)
  } finally {
    Date.now = realNow
  }
})

test('an address that is neither on CoinGecko nor a mint on Solana is a 404', async () => {
  const res = await get(`/v1/xray/${GHOST}`, DEMO, mockFetch())
  assert.equal(res.status, 404)
  assert.equal((await res.json()).code, 'not_found')
})

test('a real mint with no market is judged from chain data alone', async () => {
  const fetchFn = mockFetch({
    rpc: {
      getAccountInfo: () => ({
        value: { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: { parsed: { type: 'mint', info: { decimals: 9, supply: '5000000000', mintAuthority: GHOST, freezeAuthority: GHOST } } } },
      }),
    },
  })
  const res = await get(`/v1/xray/${GHOST}`, DEMO, fetchFn)
  assert.equal(res.status, 200)
  const x = await res.json()
  assert.equal(x.market.poolCount, 0)
  assert.equal(x.security.mintAuthority, true)
  assert.equal(x.risk.verdict, 'DANGER', 'no liquidity + both authorities active')
  assert.ok(x.risk.criticalFlags.includes('No tradable liquidity'))
})

test('invalid addresses are rejected before any upstream call', async () => {
  const fetchFn = mockFetch()
  for (const bad of ['abc', '0x06da0fd433c1a5d7a4faa01111c044910a184553', `${SKR}x`, 'O0Il'.repeat(10)]) {
    const res = await get(`/v1/xray/${bad}`, DEMO, fetchFn)
    assert.equal(res.status, 400)
  }
  assert.equal(fetchFn.calls.length, 0)
})

test('repeat scans are served from cache: one burst of upstream calls for many requests', async () => {
  const fetchFn = mockFetch()
  await Promise.all(Array.from({ length: 5 }, () => get(`/v1/xray/${SKR}`, ANALYST, fetchFn)))
  const afterFirst = fetchFn.cgCalls().length
  await get(`/v1/xray/${SKR}`, ANALYST, fetchFn)
  assert.equal(fetchFn.cgCalls().length, afterFirst)
  assert.ok(afterFirst <= 9, `expected at most 9 upstream calls, saw ${afterFirst}`)
})

test('OHLCV returns candles oldest-first for the deepest pool', async () => {
  const fetchFn = mockFetch()
  const res = await get(`/v1/ohlcv/${SKR}?range=1W`, DEMO, fetchFn)
  const body = await res.json()
  assert.equal(body.range, '1W')
  assert.equal(body.pool, SKR_POOL)
  assert.ok(body.candles.length > 10)
  for (let i = 1; i < body.candles.length; i++) assert.ok(body.candles[i][0] > body.candles[i - 1][0])
  const call = fetchFn.cgCalls().find((c) => c.path.includes('/ohlcv/'))
  assert.match(call.path, /\/ohlcv\/hour$/)
  assert.equal(call.query.token, SKR)
  assert.equal(call.query.currency, 'usd')
  assert.match(body.attribution.text, /CoinGecko/)
})

test('a drained pool on the Analyst plan flips an otherwise fine token to high risk', async () => {
  const fetchFn = mockFetch({
    cg: (call) => (call.path.endsWith('/liquidity_events') ? jsonResponse(analystFixtures.liquidityEvents(900_000, 0)) : undefined),
  })
  const x = await (await get(`/v1/xray/${SKR}`, ANALYST, fetchFn)).json()
  assert.ok(x.liquidity.drainPct > 50)
  assert.equal(x.risk.verdict, 'DANGER')
  assert.ok(x.risk.criticalFlags.some((f) => /liquidity removed/.test(f)))
})

test('a DEX without a liquidity-event feed is reported as not tracked, and not asked again', async () => {
  // The real answer CoinGecko gives for Orca, Raydium, Meteora DLMM and most other Solana DEXes.
  const notTracked = { status: { timestamp: '2026-12-08T05:01:06.676+00:00', error_code: 400, error_message: 'Liquidity events are not tracked for this network or DEX.' } }
  const fetchFn = mockFetch({
    cg: (call) => (call.path.endsWith('/liquidity_events') ? jsonResponse(notTracked, 400) : undefined),
  })
  const asked = () => fetchFn.cgCalls().filter((call) => call.path.endsWith('/liquidity_events')).length

  const first = await (await get(`/v1/xray/${SKR}`, ANALYST, fetchFn)).json()
  assert.equal(first.sources.find((s) => s.id === 'liquidity_events').state, 'not_tracked')
  assert.equal(first.liquidity, null)
  // Nothing failed: the verdict is not held back as an incomplete scan, and a feed that does not exist
  // for this DEX is not counted as a missing source.
  assert.equal(first.risk.incomplete, false)
  assert.equal(first.risk.coverage.available, first.risk.coverage.total)
  assert.equal(asked(), 1)

  // A minute later every response cache has expired; the feed is still not asked for.
  const realNow = Date.now
  Date.now = () => realNow() + 60_000
  try {
    const second = await (await get(`/v1/xray/${SKR}`, ANALYST, fetchFn)).json()
    assert.equal(second.sources.find((s) => s.id === 'liquidity_events').state, 'not_tracked')
    assert.equal(asked(), 1)
  } finally {
    Date.now = realNow
  }
})

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sourceState = (xray, id) => xray.sources.find((s) => s.id === id).state

test('a slow source does not hold the verdict up, and its late answer is in the next scan', async () => {
  const env = { ...ANALYST, SOURCE_TIMEOUT_MS: '500' }
  const fetchFn = mockFetch({
    cg: async (call) => {
      if (call.path.endsWith('/top_traders')) await pause(900)
      return undefined
    },
  })
  const asked = () => fetchFn.cgCalls().filter((call) => call.path.endsWith('/top_traders')).length

  const started = Date.now()
  const res = await get(`/v1/xray/${SKR}`, env, fetchFn)
  const first = await res.json()
  assert.ok(Date.now() - started < 850, 'the verdict waited for the slow source')
  assert.equal(sourceState(first, 'top_traders'), 'unavailable')
  assert.equal(first.smartMoney, null)
  assert.ok(first.risk.coverage.available < first.risk.coverage.total)
  // Clients are told not to keep a scan that is still missing something.
  assert.equal(res.headers.get('Cache-Control'), 'public, max-age=2')

  // The call was left to finish. A few seconds later the same scan is whole, without a second request.
  await pause(600)
  const realNow = Date.now
  Date.now = () => realNow() + 4_000
  try {
    const again = await get(`/v1/xray/${SKR}`, env, fetchFn)
    const second = await again.json()
    assert.equal(sourceState(second, 'top_traders'), 'ok')
    assert.ok(second.smartMoney.length > 0)
    assert.equal(second.risk.coverage.available, second.risk.coverage.total)
    assert.equal(again.headers.get('Cache-Control'), 'public, max-age=15')
    assert.equal(asked(), 1)
  } finally {
    Date.now = realNow
  }
})

test('while a slow source is asked again, what it said a few minutes ago is used', async () => {
  const env = { ...ANALYST, SOURCE_TIMEOUT_MS: '500' }
  let round = 0
  const fetchFn = mockFetch({
    cg: async (call) => {
      if (!call.path.endsWith('/top_traders')) return undefined
      round += 1
      if (round === 1) return undefined
      await pause(800)
      const later = analystFixtures.topTraders()
      later.data.attributes.traders[0].address = BONK
      return jsonResponse(later)
    },
  })

  const first = await (await get(`/v1/xray/${SKR}`, env, fetchFn)).json()
  assert.equal(sourceState(first, 'top_traders'), 'ok')
  const before = first.smartMoney[0].address
  assert.notEqual(before, BONK)

  const realNow = Date.now
  try {
    // Six minutes on, the cached answer has expired and CoinGecko is slow to produce a new one.
    Date.now = () => realNow() + 6 * 60_000
    const started = realNow()
    const second = await (await get(`/v1/xray/${SKR}`, env, fetchFn)).json()
    assert.ok(realNow() - started < 750, 'the scan waited for the slow source')
    assert.equal(sourceState(second, 'top_traders'), 'ok')
    assert.equal(second.smartMoney[0].address, before)
    assert.equal(second.risk.coverage.available, second.risk.coverage.total)

    // The new answer arrives in the background and is served from then on.
    await pause(450)
    Date.now = () => realNow() + 6 * 60_000 + 20_000
    const third = await (await get(`/v1/xray/${SKR}`, env, fetchFn)).json()
    assert.equal(third.smartMoney[0].address, BONK)
    assert.equal(round, 2)
  } finally {
    Date.now = realNow
  }
})

test('shared work that never settles is abandoned instead of blocking every later scan', async () => {
  const env = { ...ANALYST, SOURCE_TIMEOUT_MS: '500' }
  let hang = true
  const fetchFn = mockFetch({
    // What a Worker leaves behind when a request ends with a call still in flight: a promise nobody will settle.
    cg: (call) => (hang && call.path.endsWith('/holders_chart') ? new Promise(() => {}) : undefined),
  })

  const first = await (await get(`/v1/xray/${SKR}`, env, fetchFn)).json()
  assert.equal(sourceState(first, 'holders_chart'), 'unavailable')

  hang = false
  const realNow = Date.now
  Date.now = () => realNow() + 30_000
  try {
    const second = await (await get(`/v1/xray/${SKR}`, env, fetchFn)).json()
    assert.equal(sourceState(second, 'holders_chart'), 'ok')
    assert.equal(second.holders.trend.length, 8)
  } finally {
    Date.now = realNow
  }
})
