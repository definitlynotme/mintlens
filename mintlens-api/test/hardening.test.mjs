// Signed actions on a server without a secret, oversized request bodies, and how money is written.
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { fmtPrice, fmtUsd } from '../src/util.ts'
import { handleRequest } from '../src/worker.ts'
import { SKR, TEST_KEY, WSOL, mockFetch, resetAll } from './helpers.mjs'

beforeEach(resetAll)

const DEMO = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'demo', SESSION_SECRET: 'test-secret' }
const NO_SECRET = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'demo' }

const get = (env, fetchFn, path, headers = {}) => handleRequest(new Request(`https://api.test${path}`, { headers }), env, fetchFn)

test('without SESSION_SECRET, signed features answer 503 and health says they are off', async () => {
  const fetchFn = mockFetch()
  const health = await (await get(NO_SECRET, fetchFn, '/v1/health')).json()
  assert.equal(health.features.sessions, false)
  assert.equal(health.features.swap, false)
  assert.equal(health.features.sponsoredStamps, false)

  const nonce = await get(NO_SECRET, fetchFn, '/v1/auth/nonce')
  assert.equal(nonce.status, 503)
  assert.equal((await nonce.json()).code, 'sessions_unavailable')
  // A token is not "invalid" when the server cannot check any token.
  const alerts = await get(NO_SECRET, fetchFn, '/v1/alerts', { Authorization: 'Bearer a.b.c' })
  assert.equal(alerts.status, 503)
  assert.equal((await alerts.json()).code, 'sessions_unavailable')
  const quote = await get(NO_SECRET, fetchFn, `/v1/swap/quote?inputMint=${WSOL}&outputMint=${SKR}&amount=100000000`)
  assert.equal(quote.status, 503)

  resetAll()
  const configured = await (await get(DEMO, mockFetch(), '/v1/health')).json()
  assert.equal(configured.features.sessions, true)
  assert.equal(configured.features.swap, true)
})

test('request bodies over 64 KB are refused without being read whole', async () => {
  const fetchFn = mockFetch()
  const post = (init) => handleRequest(new Request('https://api.test/v1/auth/siws', { method: 'POST', ...init }), DEMO, fetchFn)

  const declared = await post({ body: '{}', headers: { 'Content-Length': '100000' } })
  assert.equal(declared.status, 413)
  assert.equal((await declared.json()).code, 'body_too_large')

  // No length declared: reading stops at the cap and the rest of the stream is cancelled.
  let pulled = 0
  let cancelled = false
  const endless = new ReadableStream({
    pull(controller) {
      pulled += 1
      controller.enqueue(new Uint8Array(16_384).fill(32))
    },
    cancel() {
      cancelled = true
    },
  })
  const streamed = await post({ body: endless, duplex: 'half' })
  assert.equal(streamed.status, 413)
  assert.equal((await streamed.json()).code, 'body_too_large')
  assert.ok(pulled < 10, `read ${pulled} chunks of an endless body`)
  assert.ok(cancelled)

  // A body under the cap still reaches the handler.
  const small = await post({ body: JSON.stringify({ message: 'x'.repeat(1000) }) })
  assert.notEqual(small.status, 413)
})

test('dollar amounts carry into the next unit and never use exponents', () => {
  assert.equal(fmtUsd(999_960), '$1.00M')
  assert.equal(fmtUsd(999.999), '$1.00K')
  assert.equal(fmtUsd(9_999), '$10.0K')
  assert.equal(fmtUsd(1_234_567), '$1.23M')
  assert.equal(fmtUsd(45_600_000), '$45.6M')
  assert.equal(fmtUsd(2.5e12), '$2.50T')
  assert.equal(fmtUsd(-1_500), '-$1.50K')
  assert.equal(fmtUsd(12.5), '$12.50')
  assert.equal(fmtUsd(7.9e-7), '$0')
  assert.equal(fmtUsd(null), '—')

  assert.equal(fmtPrice(4.2e-7), '$0.0000004200')
  assert.equal(fmtPrice(0.0087), '$0.008700')
  assert.equal(fmtPrice(0.5), '$0.5000')
  assert.equal(fmtPrice(0.99999), '$1.00')
  assert.equal(fmtPrice(1.5), '$1.50')
  assert.equal(fmtPrice(999.999), '$1,000')
  assert.equal(fmtPrice(64_250.5), '$64,250.5')
  assert.equal(fmtPrice(0), '$0')
  assert.equal(fmtPrice(null), '—')
})

test('HEAD is a GET without the body, and it counts as a read', async () => {
  const fetchFn = mockFetch()
  const head = (path) => handleRequest(new Request(`https://api.test${path}`, { method: 'HEAD' }), DEMO, fetchFn)
  for (const path of ['/', '/privacy', '/terms', '/icon.png', '/.well-known/assetlinks.json', '/v1/health']) {
    const res = await head(path)
    assert.equal(res.status, 200, path)
    assert.equal(await res.text(), '', path)
  }
  assert.match((await head('/privacy')).headers.get('Content-Type') ?? '', /^text\/html/)
  assert.equal((await head('/nowhere')).status, 404)
  // Writes are held to 40 a minute, reads to 180: fifty HEADs in a row all answer.
  for (let i = 0; i < 50; i++) assert.equal((await head('/v1/health')).status, 200)
})
