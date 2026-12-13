// Tests for App Links /token/:mint web preview, X/Twitter post URL resolver, and Jupiter live sell probe.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { beforeEach, test } from 'node:test'
import { createCtx } from '../src/ctx.ts'
import { parseXPostUrl } from '../src/post.ts'
import { sellProbeCheck, usdToBaseUnits } from '../src/sell-probe.ts'
import { handleRequest } from '../src/worker.ts'
import { GHOST, SKR, TEST_KEY, USDC, fixture, jsonResponse, mockFetch, resetAll } from './helpers.mjs'

beforeEach(resetAll)

const ANALYST = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'analyst', SESSION_SECRET: 'test-secret', SOURCE_TIMEOUT_MS: '2000' }

// ── App Links /token/:mint web fallback ──────────────────────────────────────

test('GET /token/:mint renders an HTML X-Ray preview with deep link and CoinGecko attribution', async () => {
  const res = await handleRequest(new Request(`https://api.test/token/${SKR}`), ANALYST, mockFetch())
  assert.equal(res.status, 200)
  assert.match(res.headers.get('Content-Type'), /^text\/html/)
  const html = await res.text()
  assert.ok(html.includes(`mintlens://token/${SKR}`))
  assert.ok(html.includes('property="og:title"'))
  assert.ok(html.includes('Data provided by CoinGecko'))
  assert.ok(html.includes('SKR'))
})

test('GET /token/:mint handles invalid and unknown addresses without 500 and escapes hostile token metadata', async () => {
  const bad = await handleRequest(new Request('https://api.test/token/not-a-mint'), ANALYST, mockFetch())
  assert.equal(bad.status, 400)
  assert.match(await bad.text(), /Not a valid Solana token address/)

  const missing = await handleRequest(new Request(`https://api.test/token/${GHOST}`), ANALYST, mockFetch())
  assert.equal(missing.status, 404)
  assert.match(await missing.text(), /No Solana token market data/)

  resetAll()
  const xssFetch = mockFetch({
    cg: (call) => {
      if (call.path.endsWith(`/tokens/${SKR}`)) {
        const body = fixture('fx_skr_token.json')
        body.data.attributes.symbol = '<script>alert(1)</script>'
        body.data.attributes.name = 'Evil "Quote" & <Tag>'
        return jsonResponse(body)
      }
      return undefined
    },
  })
  const xssRes = await handleRequest(new Request(`https://api.test/token/${SKR}`), ANALYST, xssFetch)
  assert.equal(xssRes.status, 200)
  const html = await xssRes.text()
  assert.ok(!html.includes('<script>alert(1)</script>'))
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
})

// ── X / Twitter post URL resolver ────────────────────────────────────────────

test('parseXPostUrl allowlists only X/Twitter status URLs and blocks SSRF shapes', () => {
  assert.deepEqual(parseXPostUrl('https://x.com/solana/status/1888123456789012345?s=20'), {
    user: 'solana',
    id: '1888123456789012345',
    canonical: 'https://x.com/solana/status/1888123456789012345',
  })
  assert.deepEqual(parseXPostUrl('https://mobile.twitter.com/i/web/status/1888123456789012345'), {
    user: 'i',
    id: '1888123456789012345',
    canonical: 'https://x.com/i/status/1888123456789012345',
  })
  for (const bad of [
    '',
    'http://127.0.0.1/solana/status/123456789',
    'https://x.com.evil.com/solana/status/123456789',
    'https://x.com/solana/following',
    'https://x.com/solana/status/abc',
    'javascript:alert(1)',
    'https://x.com/bad-user/status/123456789',
  ]) {
    assert.equal(parseXPostUrl(bad), null, bad)
  }
})

test('GET /v1/resolve-post reads FxTwitter (including quoted posts and facets), falls back to oEmbed, and rejects bad URLs', async () => {
  const bad = await handleRequest(new Request('https://api.test/v1/resolve-post?url=https://evil.test/foo'), ANALYST, mockFetch())
  assert.equal(bad.status, 400)

  const seen = []
  const fxFetch = async (input) => {
    const url = String(input)
    seen.push(url)
    if (url === 'https://api.fxtwitter.com/seeker/status/1900000000000000001') {
      return jsonResponse({
        tweet: {
          text: 'Checking this coin out',
          author: { screen_name: 'seeker' },
          raw_text: { facets: [{ replacement: `https://pump.fun/coin/${SKR}` }] },
          quote: { text: 'Launched $SKR today' },
        },
      })
    }
    return new Response('not found', { status: 404 })
  }
  const okRes = await handleRequest(
    new Request('https://api.test/v1/resolve-post?url=' + encodeURIComponent('https://x.com/seeker/status/1900000000000000001?s=46')),
    ANALYST,
    fxFetch,
  )
  assert.equal(okRes.status, 200)
  const okBody = await okRes.json()
  assert.equal(okBody.author, '@seeker')
  assert.ok(okBody.text.includes(`https://pump.fun/coin/${SKR}`))
  assert.ok(okBody.text.includes('$SKR'))
  // Cached on second request
  const cachedRes = await handleRequest(
    new Request('https://api.test/v1/resolve-post?url=' + encodeURIComponent('https://x.com/seeker/status/1900000000000000001')),
    ANALYST,
    fxFetch,
  )
  assert.equal(cachedRes.status, 200)
  assert.equal(seen.length, 1)

  // Fallback to oEmbed when FxTwitter fails
  const fallbackFetch = async (input) => {
    const url = String(input)
    if (url.startsWith('https://api.fxtwitter.com/')) return new Response('error', { status: 503 })
    if (url.startsWith('https://publish.twitter.com/oembed')) {
      return jsonResponse({
        author_name: 'Alice',
        html: `<blockquote><p>Check out &amp; scan ${SKR} &#39;now&#39;</p></blockquote>`,
      })
    }
    return new Response('not found', { status: 404 })
  }
  const fbRes = await handleRequest(
    new Request('https://api.test/v1/resolve-post?url=' + encodeURIComponent('https://twitter.com/alice/status/1900000000000000002')),
    ANALYST,
    fallbackFetch,
  )
  assert.equal(fbRes.status, 200)
  const fbBody = await fbRes.json()
  assert.equal(fbBody.author, 'Alice')
  assert.ok(fbBody.text.includes(`& scan ${SKR} 'now'`))

  // Private / deleted post -> 404
  const goneFetch = async () => new Response('not found', { status: 404 })
  const goneRes = await handleRequest(
    new Request('https://api.test/v1/resolve-post?url=' + encodeURIComponent('https://x.com/ghost/status/1900000000000000003')),
    ANALYST,
    goneFetch,
  )
  assert.equal(goneRes.status, 404)
})

test('GET /privacy discloses FxTwitter and X oEmbed for shared X post URLs', async () => {
  const res = await handleRequest(new Request('https://api.test/privacy'), ANALYST, mockFetch())
  assert.equal(res.status, 200)
  const html = await res.text()
  assert.ok(html.includes('api.fxtwitter.com'))
  assert.ok(html.includes('publish.twitter.com'))
})

test('GET /token/:mint shows pool reserve upper bound when token liquidity is not yet published', async () => {
  const ceilingFetch = mockFetch({
    cg: (call) => {
      if (call.path.endsWith(`/tokens/${SKR}`)) {
        const body = fixture('fx_skr_token.json')
        body.data.attributes.total_reserve_in_usd = null
        return jsonResponse(body)
      }
      if (call.path.endsWith(`/tokens/${SKR}/pools`)) {
        const body = fixture('fx_skr_pools.json')
        body.data = body.data.slice(0, 1)
        body.data[0].attributes.reserve_in_usd = '4200'
        return jsonResponse(body)
      }
      return undefined
    },
  })
  const res = await handleRequest(new Request(`https://api.test/token/${SKR}`), ANALYST, ceilingFetch)
  assert.equal(res.status, 200)
  const html = await res.text()
  assert.ok(html.includes('≤ $4.20K') || html.includes('≤ $4,200'))
})

// ── Jupiter sell probe ───────────────────────────────────────────────────────

test('usdToBaseUnits converts prices safely without scientific notation or u64 overflow', () => {
  assert.equal(usdToBaseUnits(100, 0.01, 6), '10000000000')
  assert.equal(usdToBaseUnits(100, 0.000001, 6), '100000000000000')
  assert.equal(usdToBaseUnits(100, 1e-7, 9), '1000000000000000000') // 19 digits, valid u64
  assert.equal(usdToBaseUnits(100, 1e-12, 9), null) // exceeds u64 max
  assert.equal(usdToBaseUnits(100, 0, 6), null)
  assert.equal(usdToBaseUnits(100, 1, -1), null)
})

test('sellProbeCheck reports sellable, unsellable (no route or >=95% loss), thin pool size, USDC->USDT, and transient fallback', async () => {
  const okFetch = mockFetch({
    jupiter: (call) => {
      assert.equal(call.query.inputMint, SKR)
      assert.equal(call.query.outputMint, USDC)
      return jsonResponse({
        outAmount: '97500000', // $97.50 USDC
        priceImpactPct: '0.012',
        routePlan: [{ swapInfo: { label: 'Orca' } }],
      })
    },
  })
  const ok = await sellProbeCheck(createCtx(ANALYST, okFetch), { mint: SKR, symbol: 'SKR', priceUsd: 0.01, decimals: 6, liquidityUsd: 500_000 })
  assert.equal(ok.status, 'ok')
  assert.equal(ok.probeUsd, 100)
  assert.equal(ok.outUsd, 97.5)
  assert.equal(ok.priceImpactPct, 1.2)
  assert.equal(ok.lossPct, 2.5)
  assert.deepEqual(ok.route, ['Orca'])
  assert.match(ok.summary, /\$100 of SKR routes to ~\$97\.50 USDC/)

  resetAll()
  const noRouteFetch = mockFetch({
    jupiter: (call) => {
      // Thin pool (<$2.5K) uses $25 probe size
      assert.equal(call.query.amount, '2500000000')
      return jsonResponse({ errorCode: 'COULD_NOT_FIND_ANY_ROUTE' }, 400)
    },
  })
  const trapped = await sellProbeCheck(createCtx(ANALYST, noRouteFetch), { mint: SKR, symbol: 'RUG', priceUsd: 0.01, decimals: 6, liquidityUsd: 1_000 })
  assert.equal(trapped.status, 'unsellable')
  assert.equal(trapped.probeUsd, 25)
  assert.equal(trapped.outUsd, 0)
  assert.equal(trapped.lossPct, 100)

  resetAll()
  const wipeoutFetch = mockFetch({
    jupiter: () => jsonResponse({ outAmount: '1500000', priceImpactPct: '0.985', routePlan: [] }),
  })
  const wipeout = await sellProbeCheck(createCtx(ANALYST, wipeoutFetch), { mint: SKR, symbol: 'DUMP', priceUsd: 0.01, decimals: 6, liquidityUsd: 10_000 })
  assert.equal(wipeout.status, 'unsellable')
  assert.equal(wipeout.outUsd, 1.5)

  resetAll()
  let usdcOutMint = ''
  const usdcFetch = mockFetch({
    jupiter: (call) => {
      usdcOutMint = call.query.outputMint
      return jsonResponse({ outAmount: '99980000', priceImpactPct: '0.0002', routePlan: [{ swapInfo: { label: 'Meteora' } }] })
    },
  })
  const usdcProbe = await sellProbeCheck(createCtx(ANALYST, usdcFetch), { mint: USDC, symbol: 'USDC', priceUsd: 1, decimals: 6, liquidityUsd: 50_000_000 })
  assert.equal(usdcProbe.status, 'ok')
  assert.equal(usdcOutMint, 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB')

  resetAll()
  let down = true
  const retryFetch = mockFetch({
    jupiter: () => (down ? jsonResponse({ error: 'busy' }, 503) : jsonResponse({ outAmount: '99000000', priceImpactPct: '0.005', routePlan: [] })),
  })
  const ctx = createCtx(ANALYST, retryFetch)
  const first = await sellProbeCheck(ctx, { mint: SKR, symbol: 'SKR', priceUsd: 0.01, decimals: 6, liquidityUsd: 100_000 })
  assert.equal(first.status, 'not_checked')
  down = false
  const second = await sellProbeCheck(ctx, { mint: SKR, symbol: 'SKR', priceUsd: 0.01, decimals: 6, liquidityUsd: 100_000 })
  assert.equal(second.status, 'ok')
})

test('scoring.ts and trackrecord.ts remain completely isolated from sell-probe.ts and post.ts', () => {
  for (const file of ['scoring.ts', 'trackrecord.ts']) {
    const src = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(src, /sell-probe|post\.ts/)
  }
})
