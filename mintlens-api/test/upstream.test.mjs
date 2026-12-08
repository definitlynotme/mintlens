// Upstream protection: token bucket, 429 cooldown, negative cache, per-client scan budget, honest 503s.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { CoinGeckoClient } from '../src/upstream.ts'
import { handleRequest } from '../src/worker.ts'
import { GHOST, SKR, TEST_KEY, jsonResponse, makeWallet, mockFetch, resetAll } from './helpers.mjs'

const ANALYST = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'analyst', SESSION_SECRET: 'test-secret' }
const DEMO = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'demo', SESSION_SECRET: 'test-secret' }
const get = (path, env, fetchFn) => handleRequest(new Request(`https://api.test${path}`), env, fetchFn)

const realNow = Date.now
beforeEach(resetAll)
afterEach(() => {
  Date.now = realNow
})

const NET = '/onchain/networks/solana'

test('the token bucket stops a burst before it reaches CoinGecko', async () => {
  const fetchFn = mockFetch()
  // Six calls a minute: a burst of five, then the next token is ten seconds away.
  const cg = new CoinGeckoClient({ ...ANALYST, COINGECKO_RATE_PER_MIN: '6' }, fetchFn)
  const results = []
  for (let page = 1; page <= 6; page++) results.push(await cg.get(`${NET}/trending_pools`, { ttl: 60, query: { page } }))
  assert.deepEqual(results.map((r) => r.ok), [true, true, true, true, true, false])
  assert.equal(results[5].state, 'rate_limited')
  assert.equal(fetchFn.cgCalls().length, 5, 'the sixth call never left the Worker')
})

test('after a 429, requests that have a cached copy are answered from it instead of asking again', async () => {
  let limited = false
  const fetchFn = mockFetch({ cg: () => (limited ? jsonResponse({ status: { error_code: 429, error_message: 'Rate limit exceeded' } }, 429) : undefined) })
  const cg = new CoinGeckoClient(DEMO, fetchFn)
  assert.equal((await cg.get(`${NET}/trending_pools`, { ttl: 30 })).ok, true)

  Date.now = () => realNow() + 60_000
  limited = true
  const refused = await cg.get(`${NET}/new_pools`, { ttl: 30 })
  assert.equal(refused.ok, false)
  assert.equal(refused.state, 'rate_limited')

  const before = fetchFn.cgCalls().length
  const served = await cg.get(`${NET}/trending_pools`, { ttl: 30 })
  assert.equal(served.ok, true)
  assert.equal(served.stale, true)
  assert.equal(fetchFn.cgCalls().length, before, 'no call during the cooldown')
})

test('"no such token" is remembered for a minute', async () => {
  const fetchFn = mockFetch()
  const cg = new CoinGeckoClient(DEMO, fetchFn)
  const first = await cg.get(`${NET}/tokens/${GHOST}`, { ttl: 60 })
  assert.equal(first.state, 'not_found')
  const calls = fetchFn.cgCalls().length
  assert.equal((await cg.get(`${NET}/tokens/${GHOST}`, { ttl: 60 })).state, 'not_found')
  assert.equal(fetchFn.cgCalls().length, calls)
  Date.now = () => realNow() + 61_000
  await cg.get(`${NET}/tokens/${GHOST}`, { ttl: 60 })
  assert.equal(fetchFn.cgCalls().length, calls + 1)
})

test('one client may X-Ray at most 20 different tokens a minute; rescans do not count', async () => {
  const fetchFn = mockFetch()
  const mints = []
  for (let i = 0; i < 21; i++) mints.push((await makeWallet()).address)
  for (const mint of mints.slice(0, 20)) assert.equal((await get(`/v1/xray/${mint}`, DEMO, fetchFn)).status, 404)
  const over = await get(`/v1/xray/${mints[20]}`, DEMO, fetchFn)
  assert.equal(over.status, 429)
  assert.equal((await over.json()).code, 'client_rate_limited')
  assert.equal((await get(`/v1/xray/${mints[0]}`, DEMO, fetchFn)).status, 404, 'a token already scanned this minute is not counted again')
  Date.now = () => realNow() + 61_000
  assert.equal((await get(`/v1/xray/${mints[20]}`, DEMO, fetchFn)).status, 404)
})

test('a chart that failed to load is a 503, not an empty chart', async () => {
  const fetchFn = mockFetch({ cg: (c) => (c.path.includes('/ohlcv/') ? jsonResponse({ status: { error_code: 500, error_message: 'boom' } }, 500) : undefined) })
  const res = await get(`/v1/ohlcv/${SKR}?range=1D`, DEMO, fetchFn)
  assert.equal(res.status, 503)
  assert.equal((await res.json()).code, 'upstream_unavailable')
})

test('a scan with gaps is sent with no-store', async () => {
  const fetchFn = mockFetch({
    cg: (c) => (/\/tokens\/[^/]+\/(info|pools)$/.test(c.path) ? jsonResponse({ status: { error_code: 429, error_message: 'Rate limit exceeded' } }, 429) : undefined),
    rpc: { getAccountInfo: () => ({ error: 'rpc down' }), getTokenLargestAccounts: () => ({ error: 'rpc down' }) },
  })
  const res = await get(`/v1/xray/${SKR}`, DEMO, fetchFn)
  assert.equal((await res.json()).risk.incomplete, true)
  assert.equal(res.headers.get('Cache-Control'), 'no-store')
})
