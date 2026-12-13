// Search: the real token first, copycats after, and no borrowed liquidity figures.
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { handleRequest } from '../src/worker.ts'
import { encodeBase58 } from '../src/solana.ts'
import { tickerKey } from '../src/market.ts'
import { BONK, SKR, TEST_KEY, USDC, WSOL, jsonResponse, mockFetch, resetAll } from './helpers.mjs'

beforeEach(resetAll)

const DEMO = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'demo', SESSION_SECRET: 'test-secret' }
const search = async (q, fetchFn) => handleRequest(new Request(`https://api.test/v1/search?q=${encodeURIComponent(q)}`), DEMO, fetchFn)
const fake = (n) => encodeBase58(new Uint8Array(32).fill(200 + n))

const token = (address, symbol, name, coinId = null) => ({ address, symbol, name, coinId })
const REAL = {
  SKR: token(SKR, 'SKR', 'Seeker', 'seeker'),
  BONK: token(BONK, 'Bonk', 'Bonk', 'bonk'),
  SOL: token(WSOL, 'SOL', 'Wrapped SOL', 'wrapped-solana'),
  USDC: token(USDC, 'USDC', 'USD Coin', 'usd-coin'),
}

/** A GeckoTerminal search answer built from [base, quote, reserve, volume] rows. */
function payload(rows) {
  const included = new Map()
  const data = rows.map(([base, quote, reserve, volume], i) => {
    for (const t of [base, quote]) {
      included.set(t.address, { id: `solana_${t.address}`, type: 'token', attributes: { address: t.address, symbol: t.symbol, name: t.name, image_url: null, coingecko_coin_id: t.coinId } })
    }
    const address = encodeBase58(new Uint8Array(32).fill(i + 1))
    return {
      id: `solana_${address}`,
      type: 'pool',
      attributes: { address, name: `${base.symbol} / ${quote.symbol}`, reserve_in_usd: String(reserve), volume_usd: { h24: String(volume) }, base_token_price_usd: '1', quote_token_price_usd: '1', price_change_percentage: { h24: '1' } },
      relationships: { base_token: { data: { id: `solana_${base.address}` } }, quote_token: { data: { id: `solana_${quote.address}` } }, dex: { data: { id: 'raydium' } } },
    }
  })
  return { data, included: [...included.values()] }
}

const answering = (body) => mockFetch({ cg: (call) => (call.path.endsWith('/search/pools') ? jsonResponse(body) : undefined) })

test('the real SKR comes first even when copycats report far more liquidity', async () => {
  const body = payload([
    [token(fake(1), 'SKR', 'Seeker'), REAL.USDC, 19_470_000, 900],
    [token(fake(2), 'SKR', 'SKR Token'), REAL.SOL, 2_100_000, 40],
    [REAL.SKR, REAL.USDC, 481_000, 42_000],
    [REAL.SKR, REAL.SOL, 6_600, 55_000],
  ])
  const hits = (await (await search('SKR', answering(body))).json()).hits
  assert.equal(hits[0].mint, SKR)
  assert.equal(hits[0].verified, true)
  assert.equal(hits[0].liquidityUsd, 481_000, 'taken from its busiest real pool, not the churned one')
  for (const hit of hits.slice(1)) {
    assert.equal(hit.verified, false)
    assert.equal(hit.liquidityUsd, null, 'a copycat shows no liquidity figure')
  }
})

test('bonk, JUP, USDC and SOL put the real token first', async () => {
  const jup = token('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', 'JUP', 'Jupiter', 'jupiter-exchange-solana')
  const cases = {
    bonk: [[token(fake(3), 'BONK', 'Bonk'), REAL.SOL, 50_000_000, 0.63], [REAL.BONK, REAL.SOL, 195_000, 351_000]],
    JUP: [[token(fake(4), 'JUP', 'Jupiter AI'), REAL.SOL, 9_000_000, 12], [jup, REAL.USDC, 2_000_000, 1_500_000]],
    USDC: [[token(fake(5), 'GRAM', 'Gram'), REAL.USDC, 9_820_000_000, 150_000], [token(fake(6), 'USDC', 'USD Coin'), REAL.SOL, 3_000_000, 10], [REAL.SOL, REAL.USDC, 14_100_000, 66_600_000]],
    SOL: [[token(fake(7), 'SOL', 'Solana'), REAL.USDC, 5_000_000, 100], [token(fake(8), 'SOL', 'SOL'), REAL.SOL, 900_000, 20], [REAL.SOL, REAL.USDC, 14_100_000, 66_600_000]],
  }
  const real = { bonk: BONK, JUP: jup.address, USDC, SOL: WSOL }
  for (const [q, rows] of Object.entries(cases)) {
    resetAll()
    const hits = (await (await search(q, answering(payload(rows)))).json()).hits
    assert.equal(hits[0].mint, real[q], `${q}: ${hits.map((h) => `${h.symbol}:${h.verified}`).join(', ')}`)
  }
})

test('a listed token whose only big pool is mispriced shows the busy pool, not the absurd one', async () => {
  const body = payload([
    [token(fake(9), 'GRAM', 'Gram'), REAL.USDC, 9_820_000_000, 150_000],
    [REAL.SOL, REAL.USDC, 14_100_000, 66_600_000],
  ])
  const hits = (await (await search('USDC', answering(body))).json()).hits
  const usdc = hits.find((h) => h.mint === USDC)
  assert.equal(usdc.liquidityUsd, 14_100_000)
})

test('a search that fails upstream is a retryable 503, not an empty result', async () => {
  const down = mockFetch({ cg: (call) => (call.path.endsWith('/search/pools') ? jsonResponse({ error: 'boom' }, 500) : undefined) })
  const res = await search('bonk', down)
  assert.equal(res.status, 503)
  assert.equal((await res.json()).code, 'upstream_unavailable')
})

// Live order for "WIF" on 2026-12-08: four small copycats, then dogwifhat fifth. Every one of them is listed.
const WIF_MINT = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm'
const listedAs = (n, symbol, name) => token(fake(n), symbol, name, `coin-${n}`)
const WIF_ROWS = [
  [listedAs(20, 'Wif', 'Dog wif hat'), REAL.SOL, 19_300, 31],
  [listedAs(21, 'wifout', 'wifout'), REAL.SOL, 40_000, 257],
  [listedAs(22, 'wifbag', 'penguin wif backpack'), REAL.SOL, 8_000, 12],
  [listedAs(23, 'WIFE', 'wifejak'), REAL.SOL, 3_000, 2],
  [token(WIF_MINT, '$WIF', 'dogwifhat', 'dogwifcoin'), REAL.SOL, 3_400_000, 220_800],
]

/** Answers the search with `body` and records what was asked upstream. */
function recording(body) {
  const asked = []
  const fetchFn = mockFetch({
    cg: (call) => {
      if (!call.path.endsWith('/search/pools')) return undefined
      asked.push(call.query.query)
      return jsonResponse(body)
    },
  })
  return { asked, fetchFn }
}

test('tickers are matched bare: "$WIF" is as exact as "Wif", so dogwifhat leads on volume for WIF, wif and $WIF', async () => {
  for (const q of ['WIF', 'wif', '$WIF', '$wif']) {
    resetAll()
    const { asked, fetchFn } = recording(payload(WIF_ROWS))
    const body = await (await search(q, fetchFn)).json()
    assert.deepEqual(body.hits.map((h) => h.symbol), ['$WIF', 'Wif', 'wifout', 'wifbag', 'WIFE'], q)
    assert.equal(body.hits[0].mint, WIF_MINT)
    assert.equal(body.query, q, 'the query is echoed as typed')
    assert.deepEqual(asked, [q.replace(/^\$/, '')], 'the cashtag is not sent upstream')
    assert.equal(body.addressMatch, undefined)
  }
})

test('"$JUP" puts Jupiter first, ahead of busier tokens whose names only start with "Jup"', async () => {
  const jup = token('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', 'JUP', 'Jupiter', 'jupiter-exchange-solana')
  const rows = [
    [listedAs(24, 'JLP', 'Jupiter Perps LP'), REAL.USDC, 900_000, 3_057_294],
    [listedAs(25, 'JupUSD', 'Jupiter USD'), REAL.USDC, 800_000, 2_274_488],
    [jup, REAL.USDC, 2_000_000, 1_302_121],
  ]
  const hits = (await (await search('$JUP', answering(payload(rows)))).json()).hits
  assert.deepEqual(hits.map((h) => h.symbol), ['JUP', 'JLP', 'JupUSD'])
})

test('a name equal to the query counts as an exact match', async () => {
  const rows = [
    [listedAs(26, 'SEEKR', 'Seeker Pro'), REAL.SOL, 900_000, 90_000],
    [REAL.SKR, REAL.USDC, 481_000, 42_000],
  ]
  const hits = (await (await search('seeker', answering(payload(rows)))).json()).hits
  assert.equal(hits[0].mint, SKR, 'name "Seeker" beats the busier prefix match')
})

test('ticker keys drop cashtags, punctuation, spaces and case, and keep other scripts and emoji', () => {
  assert.equal(tickerKey('$WIF'), 'wif')
  assert.equal(tickerKey(' Dog wif hat '), 'dogwifhat')
  assert.equal(tickerKey('BONK2.0'), 'bonk20')
  assert.equal(tickerKey('狗狗币'), '狗狗币')
  assert.equal(tickerKey('🐶'), '🐶', 'a symbol of emoji alone is compared as it is, not as an empty string')
  assert.notEqual(tickerKey('🐶'), tickerKey('🐸'))
})

test('address queries and bare cashtags go upstream unchanged', async () => {
  for (const q of [SKR, '$X', '$$']) {
    resetAll()
    const { asked, fetchFn } = recording(payload([]))
    await search(q, fetchFn)
    assert.deepEqual(asked, [q], q)
  }
})
