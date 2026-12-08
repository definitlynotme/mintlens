// "Not on this plan" versus "did not answer this time", this server's own rate limit, and pasted pool addresses.
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { handleRequest } from '../src/worker.ts'
import { GHOST, SKR, SKR_POOL, TEST_KEY, fixture, jsonResponse, makeWallet, mockFetch, resetAll } from './helpers.mjs'

beforeEach(resetAll)

const ANALYST = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'analyst', SESSION_SECRET: 'test-secret' }
const DEMO = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'demo', SESSION_SECRET: 'test-secret' }

function call(env, fetchFn, method, path) {
  return handleRequest(new Request(`https://api.test${path}`, { method }), env, fetchFn)
}

const fail500 = () => jsonResponse({ status: { error_code: 500, error_message: 'Internal error' } }, 500)

test('radar says why the vetted list is missing: not on this plan, or not this time', async () => {
  const demo = await (await call(DEMO, mockFetch(), 'GET', '/v1/radar')).json()
  assert.equal(demo.vetted, null)
  assert.equal(demo.vettedState, 'plan_restricted')

  resetAll()
  const ok = await (await call(ANALYST, mockFetch(), 'GET', '/v1/radar')).json()
  assert.equal(ok.vettedState, 'ok')
  assert.ok(Array.isArray(ok.vetted))

  resetAll()
  const down = await (await call(ANALYST, mockFetch({ cg: (c) => (c.path.endsWith('/pools/megafilter') ? fail500() : undefined) }), 'GET', '/v1/radar')).json()
  assert.equal(down.vetted, null)
  assert.equal(down.vettedState, 'unavailable')
})

test('radar answers 503 when both pool lists failed, instead of two empty lists', async () => {
  const fetchFn = mockFetch({ cg: (c) => (c.path.endsWith('/trending_pools') || c.path.endsWith('/new_pools') ? fail500() : undefined) })
  const res = await call(ANALYST, fetchFn, 'GET', '/v1/radar')
  assert.equal(res.status, 503)
  assert.equal((await res.json()).code, 'upstream_unavailable')
})

test('tokenized stock detail says why its venue list is missing', async () => {
  const rwa = (tickers) =>
    mockFetch({
      cg: (c) => {
        if (c.path.endsWith('/rwas/nvidia')) return jsonResponse({ id: 'nvidia', symbol: 'nvda', name: 'Nvidia', asset_type: 'stock', tokens: [], tokenized_market_data: { current_price: 100 } })
        if (c.path.endsWith('/rwas/nvidia/tickers')) return tickers()
        return undefined
      },
    })
  const demo = await (await call(DEMO, rwa(() => undefined), 'GET', '/v1/rwa/nvidia')).json()
  assert.equal(demo.venues, null)
  assert.equal(demo.venuesState, 'plan_restricted')

  resetAll()
  const down = await (await call(ANALYST, rwa(fail500), 'GET', '/v1/rwa/nvidia')).json()
  assert.equal(down.venues, null)
  assert.equal(down.venuesState, 'unavailable')

  resetAll()
  const ok = await (await call(ANALYST, rwa(() => jsonResponse({ tickers: [] })), 'GET', '/v1/rwa/nvidia')).json()
  assert.deepEqual(ok.venues, [])
  assert.equal(ok.venuesState, 'ok')
})

test('wallet audit says where balances came from and why PnL is missing', async () => {
  const wallet = await makeWallet()
  const audit = async (env, fetchFn) => {
    resetAll()
    return (await call(env, fetchFn, 'GET', `/v1/wallet/${wallet.address}`)).json()
  }

  const demo = await audit(DEMO, mockFetch())
  assert.equal(demo.source, 'solana-rpc')
  assert.equal(demo.balancesState, 'plan_restricted')
  assert.equal(demo.pnlState, 'plan_restricted')
  assert.equal(demo.pnl, null)

  const ok = await audit(ANALYST, mockFetch())
  assert.equal(ok.source, 'coingecko')
  assert.equal(ok.balancesState, 'ok')
  assert.equal(ok.pnlState, 'ok')

  const noPnl = await audit(ANALYST, mockFetch({ cg: (c) => (c.path.endsWith('/pnl') ? fail500() : undefined) }))
  assert.equal(noPnl.source, 'coingecko')
  assert.equal(noPnl.pnl, null)
  assert.equal(noPnl.pnlState, 'unavailable')

  // Balances fell back to the chain, but the trading record still came from CoinGecko.
  const noBalances = await audit(ANALYST, mockFetch({ cg: (c) => (c.path.endsWith('/balances') ? fail500() : undefined) }))
  assert.equal(noBalances.source, 'solana-rpc')
  assert.equal(noBalances.balancesState, 'unavailable')
  assert.equal(noBalances.pnlState, 'ok')
  assert.equal(noBalances.pnl.realizedUsd, 820.5)
})

test("this server's own rate limit has a code of its own, distinct from CoinGecko's", async () => {
  const fetchFn = mockFetch()
  let last = null
  for (let i = 0; i < 41; i++) last = await call(DEMO, fetchFn, 'POST', '/v1/alerts/check')
  assert.equal(last.status, 429)
  const body = await last.json()
  assert.equal(body.code, 'client_rate_limited')
  assert.match(body.error, /from this device/)
  assert.ok(Number(last.headers.get('Retry-After')) > 0)
})

test('a pasted pool address leads to the token it trades', async () => {
  const pools = fixture('fx_skr_pools.json')
  const single = { data: pools.data.find((pool) => pool.id === `solana_${SKR_POOL}`), included: pools.included }

  // Search results that contain the pool itself.
  const viaSearch = mockFetch({ cg: (c) => (c.path.endsWith('/search/pools') ? jsonResponse(pools) : undefined) })
  const found = await (await call(DEMO, viaSearch, 'GET', `/v1/search?q=${SKR_POOL}`)).json()
  assert.equal(found.hits.length, 1)
  assert.equal(found.hits[0].mint, SKR)
  assert.equal(found.hits[0].topPool, SKR_POOL)

  // Search that does not index pool addresses: the address is looked up as a pool.
  resetAll()
  const viaLookup = mockFetch({
    cg: (c) => {
      if (c.path.endsWith('/search/pools')) return jsonResponse({ data: [], included: [] })
      if (c.path.endsWith(`/pools/${SKR_POOL}`)) return jsonResponse(single)
      return undefined
    },
  })
  const looked = await (await call(DEMO, viaLookup, 'GET', `/v1/search?q=${SKR_POOL}`)).json()
  assert.equal(looked.hits.length, 1)
  assert.equal(looked.hits[0].mint, SKR)
  assert.equal(looked.hits[0].topPool, SKR_POOL)

  // Scanning the pool address itself: still a 404, now naming the token to open instead.
  const res = await call(DEMO, viaLookup, 'GET', `/v1/xray/${SKR_POOL}`)
  assert.equal(res.status, 404)
  const body = await res.json()
  assert.equal(body.code, 'not_found')
  assert.deepEqual(body.pool, { mint: SKR, symbol: 'SKR' })
})

// CoinGecko's pool search ignores case: a lowercased address still finds the pools it names.
function caseInsensitiveSearch(pools) {
  const id = (rel) => String(rel?.data?.id ?? '').replace(/^solana_/, '').toLowerCase()
  return (c) => {
    if (!c.path.endsWith('/search/pools')) return undefined
    const q = String(c.query.query ?? '').toLowerCase()
    const data = pools.data.filter((p) => p.attributes.address.toLowerCase() === q || id(p.relationships.base_token) === q || id(p.relationships.quote_token) === q)
    return jsonResponse({ data, included: pools.included })
  }
}

const SKR_SOL_POOL = 'CFC6n181TdaxSZWNxYH5MmoLsVAf2V94bzWSbdhu8TgH'

test('a lowercased share link resolves to the real pool or token, and says which', async () => {
  const pools = fixture('fx_skr_pools.json')
  const fetchFn = mockFetch({ cg: caseInsensitiveSearch(pools) })
  const search = async (q) => (await call(DEMO, fetchFn, 'GET', `/v1/search?q=${q}`)).json()

  // DexScreener's link to the SKR/USDC pool, which it lowercases.
  const pool = await search(SKR_POOL.toLowerCase())
  assert.deepEqual(pool.addressMatch, { kind: 'pool', mint: SKR, pool: SKR_POOL })
  assert.equal(pool.hits[0].mint, SKR)
  assert.equal(pool.hits[0].topPool, SKR_POOL)

  // The SKR/SOL pool: lowercased, it holds an "l", which base58 does not have.
  const withL = await search(SKR_SOL_POOL.toLowerCase())
  assert.deepEqual(withL.addressMatch, { kind: 'pool', mint: SKR, pool: SKR_SOL_POOL })
  assert.equal(withL.hits[0].topPool, SKR_SOL_POOL)

  // The mint, lowercased: that token, correctly cased.
  const token = await search(SKR.toLowerCase())
  assert.deepEqual(token.addressMatch, { kind: 'token', mint: SKR })
  assert.equal(token.hits.length, 1)
  assert.equal(token.hits[0].mint, SKR)

  // Correctly cased addresses say what they are too.
  assert.deepEqual((await search(SKR_POOL)).addressMatch, { kind: 'pool', mint: SKR, pool: SKR_POOL })
  assert.deepEqual((await search(SKR)).addressMatch, { kind: 'token', mint: SKR })
})

test('a pool listed with SOL first still opens the other token', async () => {
  const pools = structuredClone(fixture('fx_skr_pools.json'))
  const flipped = pools.data.find((p) => p.attributes.address === SKR_SOL_POOL)
  ;[flipped.relationships.base_token, flipped.relationships.quote_token] = [flipped.relationships.quote_token, flipped.relationships.base_token]
  const fetchFn = mockFetch({ cg: caseInsensitiveSearch(pools) })
  const found = await (await call(DEMO, fetchFn, 'GET', `/v1/search?q=${SKR_SOL_POOL.toLowerCase()}`)).json()
  assert.deepEqual(found.addressMatch, { kind: 'pool', mint: SKR, pool: SKR_SOL_POOL })
  assert.equal(found.hits[0].mint, SKR)
})

test('an address that resolves to nothing is not echoed back unless it looks like a real paste', async () => {
  const fetchFn = mockFetch({ cg: caseInsensitiveSearch(fixture('fx_skr_pools.json')) })
  const search = async (q) => (await call(DEMO, fetchFn, 'GET', `/v1/search?q=${q}`)).json()

  // Lowercased: with an "l" (not base58), and without one (valid base58, but nobody pastes that).
  for (const mangled of [GHOST.toLowerCase(), 'vy1zqxjqbwvuwgvftfhqanje96ggoqrx7xzzdrwpgiu']) {
    const body = await search(mangled)
    assert.deepEqual(body.hits, [], mangled)
    assert.equal(body.addressMatch, undefined)
  }

  // A valid, mixed-case address CoinGecko does not know yet can still be scanned.
  const pasted = await search(GHOST)
  assert.equal(pasted.hits.length, 1)
  assert.equal(pasted.hits[0].mint, GHOST)
  assert.equal(pasted.addressMatch, undefined)

  // A failed search is an error, not "no results".
  resetAll()
  const down = mockFetch({ cg: (c) => (c.path.endsWith('/search/pools') ? fail500() : undefined) })
  const failed = await call(DEMO, down, 'GET', `/v1/search?q=${SKR_POOL.toLowerCase()}`)
  assert.equal(failed.status, 503)
  assert.equal((await failed.json()).code, 'upstream_unavailable')
})
