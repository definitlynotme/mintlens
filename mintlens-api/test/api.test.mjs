import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { evaluateRule } from '../src/alerts.ts'
import { base64ToBytes, decodeBase58, decodeWireTransaction, encodeBase58, isSolanaAddress, rpcCall, rpcTuning, verifyEd25519 } from '../src/solana.ts'
import { buildGuard } from '../src/swap.ts'
import { PRICE_FIRST_MINTS } from '../src/wallet.ts'
import worker, { handleRequest } from '../src/worker.ts'
import { BONK, GHOST, SKR, TEST_KEY, USDC, WSOL, b64, fixture, jsonResponse, makeWallet, mockFetch, resetAll, siwsMessage } from './helpers.mjs'

beforeEach(resetAll)

const ANALYST = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'analyst', SESSION_SECRET: 'test-secret' }
const DEMO = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'demo', SESSION_SECRET: 'test-secret' }

function call(env, fetchFn, method, path, { body, token } = {}) {
  const headers = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (token) headers.Authorization = `Bearer ${token}`
  return handleRequest(new Request(`https://api.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, fetchFn)
}

async function signIn(env, fetchFn, wallet, overrides) {
  const challenge = await (await call(env, fetchFn, 'GET', '/v1/auth/nonce')).json()
  const message = new TextEncoder().encode(siwsMessage(wallet, challenge, overrides))
  const signature = await wallet.sign(message)
  return call(env, fetchFn, 'POST', '/v1/auth/siws', { body: { wallet: wallet.address, signedMessage: b64(message), signature: b64(signature) } })
}

// ── Service basics ───────────────────────────────────────────────────────────

test('asset links name the released APK so wallets can verify the app identity', async () => {
  const fingerprint = Array.from({ length: 32 }, (_, i) => (i * 7 + 16).toString(16).padStart(2, '0')).join(':')
  const res = await call({ ...ANALYST, ANDROID_CERT_SHA256: ` ${fingerprint} , not-a-fingerprint` }, mockFetch(), 'GET', '/.well-known/assetlinks.json')
  assert.equal(res.status, 200)
  // Exactly this media type: the verifier in Solana Mobile wallets rejects a charset suffix.
  assert.equal(res.headers.get('Content-Type'), 'application/json')
  assert.deepEqual(await res.json(), [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: 'com.mintlens.app', sha256_cert_fingerprints: [fingerprint.toUpperCase()] },
    },
  ])

  // Without a configured certificate the statement list is empty: nothing is vouched for.
  const bare = await call(ANALYST, mockFetch(), 'GET', '/.well-known/assetlinks.json')
  assert.equal(bare.status, 200)
  assert.deepEqual(await bare.json(), [])
})

test('health reports the data tier and never the key', async () => {
  const res = await call(ANALYST, mockFetch(), 'GET', '/v1/health')
  const text = await res.text()
  assert.equal(res.status, 200)
  const body = JSON.parse(text)
  assert.equal(body.tier, 'analyst')
  assert.equal(body.features.analyst, true)
  assert.equal(body.features.alertsStorage, 'memory')
  assert.ok(!text.includes(TEST_KEY))
})

test('CORS preflight, unknown routes and legal pages', async () => {
  const fetchFn = mockFetch()
  assert.equal((await call(DEMO, fetchFn, 'OPTIONS', '/v1/xray/x')).status, 204)
  assert.equal((await call(DEMO, fetchFn, 'GET', '/v1/nope')).status, 404)
  assert.equal((await call(DEMO, fetchFn, 'GET', '/nope')).status, 404)
  for (const page of ['/', '/privacy', '/terms']) {
    const res = await call(DEMO, fetchFn, 'GET', page)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('Content-Type'), /text\/html/)
    assert.match(await res.text(), /Data provided by CoinGecko/)
  }
  // Solana dApp Store developer agreement: the store is not a party to the app's terms.
  const terms = await (await call(DEMO, fetchFn, 'GET', '/terms')).text()
  assert.match(terms, /Solana Mobile is not a party to them and is not responsible for MintLens or its content/)
})

test('the API key never appears in any response, header or error — even when upstream echoes it', async () => {
  const fetchFn = mockFetch({
    cg: (c) => (c.path.includes('/info') ? jsonResponse({ status: { error_code: 500, error_message: `internal error for key ${TEST_KEY}` } }, 500) : undefined),
  })
  const paths = [`/v1/xray/${SKR}`, `/v1/xray/${GHOST}`, '/v1/radar', `/v1/ohlcv/${SKR}`, '/v1/search?q=bonk', '/v1/health', '/v1/rwa/nvidia', `/v1/wallet/${GHOST}`]
  for (const path of paths) {
    const res = await call(ANALYST, fetchFn, 'GET', path)
    const text = await res.text()
    assert.ok(!text.includes(TEST_KEY), `key leaked in body of ${path}`)
    for (const [name, value] of res.headers) assert.ok(!value.includes(TEST_KEY), `key leaked in header ${name} of ${path}`)
  }
  // The key travels only to CoinGecko, only as a header, never in a URL.
  for (const c of fetchFn.calls) {
    assert.ok(!c.url.includes(TEST_KEY), `key leaked into URL ${c.url}`)
    if (!/coingecko\.com$/.test(c.host)) assert.ok(!JSON.stringify(c.headers).includes(TEST_KEY), `key sent to ${c.host}`)
  }
})

test('without a key and with the public fallback disabled, nothing is fetched keyless from GeckoTerminal', async () => {
  const fetchFn = mockFetch()
  await call({ ALLOW_PUBLIC_FALLBACK: 'false' }, fetchFn, 'GET', `/v1/xray/${SKR}`)
  assert.ok(!fetchFn.calls.some((c) => c.host === 'api.geckoterminal.com'))
})

test('per-client rate limiting protects the upstream quota', async () => {
  const fetchFn = mockFetch()
  let limited = null
  for (let i = 0; i < 200 && !limited; i++) {
    const res = await call(DEMO, fetchFn, 'GET', '/v1/health')
    if (res.status === 429) limited = res
  }
  assert.ok(limited, 'expected a 429 within 200 requests')
  assert.ok(Number(limited.headers.get('Retry-After')) > 0)
})

// ── Radar, search, RWA, wallet ───────────────────────────────────────────────

test('radar returns trending, fresh, SKR spotlight and tokenized stocks with quick-risk flags', async () => {
  const fetchFn = mockFetch()
  const res = await call(ANALYST, fetchFn, 'GET', '/v1/radar?duration=6h')
  const r = await res.json()
  assert.equal(res.status, 200)
  assert.equal(r.duration, '6h')
  assert.ok(r.trending.length > 5 && r.fresh.length > 5)
  assert.ok(Array.isArray(r.vetted) && r.vetted.length > 0, 'megafilter picks on the Analyst plan')
  assert.equal(r.skr.symbol, 'SKR')
  assert.ok(r.skr.priceUsd > 0)
  assert.ok(r.stocks.length > 5)
  assert.ok(r.stocks[0].sparkline.length > 10 && r.stocks[0].sparkline.length <= 42)
  const tokens = r.trending.map((c) => c.token.address)
  assert.equal(new Set(tokens).size, tokens.length, 'one card per token')
  for (const card of [...r.trending, ...r.fresh]) assert.ok(['ok', 'warn', 'high'].includes(card.quickRisk.level))
  assert.ok(r.fresh.some((c) => c.quickRisk.level !== 'ok'), 'brand-new pools are flagged')
  assert.equal(fetchFn.cgCalls().find((c) => c.path.endsWith('/trending_pools')).query.duration, '6h')
  const mega = fetchFn.cgCalls().find((c) => c.path.endsWith('/megafilter'))
  assert.equal(mega.query.networks, 'solana')
  assert.equal(mega.query.checks, 'good_gt_score,on_coingecko,has_social')
  assert.equal(mega.query.reserve_in_usd_min, '200000', 'vetted pools hold about $100K on the token side: no "modest liquidity" Caution')
  assert.match(r.attribution.text, /GeckoTerminal/)
})

test('radar on the Demo plan omits vetted picks instead of failing', async () => {
  const r = await (await call(DEMO, mockFetch(), 'GET', '/v1/radar')).json()
  assert.equal(r.vetted, null)
  assert.equal(r.duration, '1h')
  assert.ok(r.trending.length > 0)
})

test('search dedupes by token and ranks exact symbol matches first', async () => {
  const fetchFn = mockFetch()
  const res = await call(DEMO, fetchFn, 'GET', '/v1/search?q=nvda')
  const body = await res.json()
  assert.equal(res.status, 200)
  assert.ok(body.hits.length > 0)
  assert.equal(new Set(body.hits.map((h) => h.mint)).size, body.hits.length)
  assert.equal(fetchFn.cgCalls()[0].query.network, 'solana')
  assert.equal((await call(DEMO, fetchFn, 'GET', '/v1/search?q=a')).status, 400)
})

test('searching an unknown address still returns a scannable hit', async () => {
  const fetchFn = mockFetch({ cg: (c) => (c.path.endsWith('/search/pools') ? jsonResponse({ data: [], included: [] }) : undefined) })
  const body = await (await call(DEMO, fetchFn, 'GET', `/v1/search?q=${GHOST}`)).json()
  assert.equal(body.hits.length, 1)
  assert.equal(body.hits[0].mint, GHOST)
})

test('tokenized stock detail computes the Solana premium against the aggregated price', async () => {
  const fetchFn = mockFetch({
    cg: (c) => {
      if (c.path.endsWith('/rwas/nvidia')) {
        return jsonResponse({
          id: 'nvidia',
          symbol: 'nvda',
          name: 'Nvidia',
          asset_type: 'stock',
          image: { small: 'https://coin-images.coingecko.com/nvda.png' },
          tokens: [
            { id: 'nvidia-xstock', symbol: 'nvdax', name: 'NVIDIA xStock', platforms: { solana: BONK, ethereum: '0xabc' }, issuer_details: { id: 'backed', name: 'Backed' } },
          ],
          tokenized_market_data: { current_price: 0.00001, market_cap: 1000, total_volume: 500, price_change_percentage_24h: -1.5, sparkline_in_7d: { price: [1, 2, 3] } },
          perps_market_data: { volume_24h: 9000, open_interest_24h: 4000 },
        })
      }
      if (c.path.endsWith('/rwas/nvidia/tickers')) {
        return jsonResponse({ name: 'Nvidia', tickers: [{ base: 'NVDAX', target: 'USDC', market: { name: 'Raydium', identifier: 'raydium2' }, converted_last: { usd: 132 }, converted_volume: { usd: 9000 }, bid_ask_spread_percentage: 0.4, cost_to_move_up_usd: 5000, cost_to_move_down_usd: 4000, trade_url: 'https://raydium.io/swap' }] })
      }
      return undefined
    },
  })
  const res = await call(ANALYST, fetchFn, 'GET', '/v1/rwa/nvidia')
  const d = await res.json()
  assert.equal(res.status, 200)
  assert.equal(d.symbol, 'NVDA')
  assert.equal(d.solanaTokens.length, 1)
  assert.equal(d.solanaTokens[0].mint, BONK)
  assert.equal(d.solanaTokens[0].issuer, 'Backed')
  assert.equal(typeof d.solanaTokens[0].premiumPct, 'number')
  assert.deepEqual(d.otherChains, [{ chain: 'Ethereum', symbol: 'NVDAX', issuer: 'Backed' }])
  assert.equal(d.venues.length, 1)
  assert.equal(d.venues[0].isDex, true)
  assert.equal(d.perpsOpenInterestUsd, 4000)
  assert.equal((await call(ANALYST, fetchFn, 'GET', '/v1/rwa/Bad_Id!')).status, 400)
})

test('wallet audit on the Analyst plan flags illiquid, hard-to-exit and dumping positions', async () => {
  const wallet = await makeWallet()
  const res = await call(ANALYST, mockFetch(), 'GET', `/v1/wallet/${wallet.address}`)
  const a = await res.json()
  assert.equal(res.status, 200)
  assert.equal(a.source, 'coingecko')
  assert.equal(a.holdingsCount, 3)
  assert.equal(a.totalValueUsd, 1500)
  assert.equal(a.skrBalance, 50000)
  const rug = a.holdings.find((h) => h.symbol === 'RUG')
  assert.deepEqual(rug.flags.sort(), ['dumping', 'hard_to_exit', 'illiquid'])
  assert.ok(rug.exitSharePct > 20)
  assert.deepEqual(a.holdings.find((h) => h.symbol === 'SOL').flags, ['ok'])
  assert.equal(a.flaggedCount, 1)
  assert.equal(a.flaggedValueUsd, 455)
  assert.equal(a.pnl.realizedUsd, 820.5)
  assert.equal(a.pnl.tokens[0].symbol, 'SKR')
  // The wallet endpoint has no artwork: one batched token lookup adds it where CoinGecko has any.
  assert.equal(a.holdings.find((h) => h.symbol === 'SOL').imageUrl, 'https://coin-images.coingecko.com/sol.png')
  assert.equal(rug.imageUrl, null)
})

test('the wallet audit does not depend on token artwork', async () => {
  const wallet = await makeWallet()
  const fetchFn = mockFetch({ cg: (call) => (call.path.includes('/tokens/multi/') ? jsonResponse({ error: 'upstream' }, 502) : undefined) })
  const res = await call(ANALYST, fetchFn, 'GET', `/v1/wallet/${wallet.address}`)
  const a = await res.json()
  assert.equal(res.status, 200)
  assert.equal(a.holdingsCount, 3)
  assert.ok(a.holdings.every((h) => h.imageUrl === null))
})

test('wallet audit on the Demo plan reads balances from Solana and prices them with CoinGecko', async () => {
  const wallet = await makeWallet()
  const account = (mint, amount, decimals) => ({ account: { data: { parsed: { info: { mint, tokenAmount: { uiAmount: amount, decimals } } } } } })
  const fetchFn = mockFetch({
    rpc: {
      getBalance: () => ({ value: 3_000_000_000 }),
      getTokenAccountsByOwner: ([, filter]) => ({ value: filter.programId?.startsWith('Tokenkeg') ? [account(SKR, 25_000, 6), account(GHOST, 777, 6)] : [] }),
    },
  })
  const a = await (await call(DEMO, fetchFn, 'GET', `/v1/wallet/${wallet.address}`)).json()
  assert.equal(a.source, 'solana-rpc')
  assert.equal(a.pnl, null)
  assert.equal(a.skrBalance, 25000)
  const sol = a.holdings.find((h) => h.isNative)
  assert.equal(sol.balance, 3)
  assert.equal(sol.valueUsd, 183)
  assert.deepEqual(a.holdings.find((h) => h.mint === GHOST).flags, ['unpriced'])
  assert.equal(a.unpricedCount, 1)
  assert.ok(a.totalValueUsd > 183)
  assert.equal((await call(DEMO, fetchFn, 'GET', '/v1/wallet/not-a-wallet')).status, 400)
})

test('a Demo audit prices the majors first and lists every token past the pricing limit', async () => {
  const wallet = await makeWallet()
  const account = (mint, amount, decimals) => ({ account: { data: { parsed: { info: { mint, tokenAmount: { uiAmount: amount, decimals } } } } } })
  // Seventy meme coins with huge raw balances, 5 USDC, and one NFT (one unit, no decimals).
  const memes = Array.from({ length: 70 }, (_, i) => encodeBase58(new Uint8Array(32).fill(i + 10)))
  const NFT = encodeBase58(new Uint8Array(32).fill(200))
  const accounts = [...memes.map((mint, i) => account(mint, 1_000_000_000 - i, 6)), account(USDC, 5, 6), account(NFT, 1, 0)]
  const priced = (mint) => ({
    id: `solana_${mint}`,
    type: 'token',
    attributes: { address: mint, name: mint === USDC ? 'USD Coin' : 'Meme', symbol: mint === USDC ? 'USDC' : 'MEME', price_usd: mint === USDC ? '1.0' : '0.000001', total_reserve_in_usd: '900000' },
    relationships: { top_pools: { data: [] } },
  })
  const fetchFn = mockFetch({
    cg: (call) => (call.path.includes('/tokens/multi/') ? jsonResponse({ data: call.path.split('/tokens/multi/')[1].split(',').map(priced), included: [] }) : undefined),
    rpc: { getTokenAccountsByOwner: ([, filter]) => ({ value: filter.programId?.startsWith('Tokenkeg') ? accounts : [] }) },
  })
  const a = await (await call(DEMO, fetchFn, 'GET', `/v1/wallet/${wallet.address}`)).json()
  assert.equal(a.source, 'solana-rpc')

  // Two calls of at most 30 mints, SOL and USDC in the first, however small the USDC balance.
  const lookups = fetchFn.cgCalls().filter((c) => c.path.includes('/tokens/multi/'))
  assert.equal(lookups.length, 2)
  const asked = lookups.map((c) => c.path.split('/tokens/multi/')[1].split(','))
  assert.ok(asked.every((chunk) => chunk.length <= 30))
  assert.ok(asked[0].includes(WSOL) && asked[0].includes(USDC))
  assert.equal(a.holdings.find((h) => h.mint === USDC).valueUsd, 5)

  // Nothing is dropped: SOL, USDC, all seventy coins and the NFT are counted; the thirteen smallest are listed unpriced.
  assert.equal(a.holdingsCount, 73)
  assert.equal(a.holdings.length, 73)
  assert.equal(a.unpricedCount, 13)
  const smallest = a.holdings.find((h) => h.mint === memes[69])
  assert.deepEqual(smallest.flags, ['unpriced'])
  assert.equal(smallest.name, 'Not priced: past the audit limit')
  // As on CoinGecko's own wallet data, an NFT is a holding without a price.
  assert.deepEqual(a.holdings.find((h) => h.mint === NFT).flags, ['unpriced'])
})

test('the price-first list holds only valid, distinct mint addresses', () => {
  assert.equal(new Set(PRICE_FIRST_MINTS).size, PRICE_FIRST_MINTS.length)
  for (const mint of PRICE_FIRST_MINTS) assert.ok(isSolanaAddress(mint), mint)
})

// ── Sign-In With Solana ──────────────────────────────────────────────────────

test('SIWS: a wallet-signed challenge yields a session; alerts require it', async () => {
  const fetchFn = mockFetch()
  const wallet = await makeWallet()
  assert.equal((await call(DEMO, fetchFn, 'GET', '/v1/alerts')).status, 401)
  assert.equal((await call(DEMO, fetchFn, 'GET', '/v1/alerts', { token: 'garbage.token.here' })).status, 401)

  const res = await signIn(DEMO, fetchFn, wallet)
  assert.equal(res.status, 200)
  const session = await res.json()
  assert.equal(session.wallet, wallet.address)
  assert.ok(Date.parse(session.expiresAt) > Date.now())

  const list = await call(DEMO, fetchFn, 'GET', '/v1/alerts', { token: session.token })
  assert.equal(list.status, 200)
  assert.deepEqual((await list.json()).alerts, [])

  // A session signed with another secret is worthless here.
  assert.equal((await call({ ...DEMO, SESSION_SECRET: 'other' }, fetchFn, 'GET', '/v1/alerts', { token: session.token })).status, 401)
})

test('SIWS rejects wrong signer, wrong domain, wrong wallet line, forged nonce and replay', async () => {
  const fetchFn = mockFetch()
  const wallet = await makeWallet()
  const other = await makeWallet()

  // Signed by a different key than the claimed wallet.
  const challenge = await (await call(DEMO, fetchFn, 'GET', '/v1/auth/nonce')).json()
  const message = new TextEncoder().encode(siwsMessage(wallet, challenge))
  const forged = await call(DEMO, fetchFn, 'POST', '/v1/auth/siws', { body: { wallet: wallet.address, signedMessage: b64(message), signature: b64(await other.sign(message)) } })
  assert.equal(forged.status, 401)
  assert.equal((await forged.json()).code, 'bad_signature')

  // A phishing site relaying our nonce under its own domain.
  const phished = await signIn(DEMO, fetchFn, wallet, { domain: 'evil.example' })
  assert.equal((await phished.json()).code, 'domain_mismatch')

  const wrongWallet = await signIn(DEMO, fetchFn, wallet, { address: other.address })
  assert.equal((await wrongWallet.json()).code, 'wallet_mismatch')

  const badNonce = await signIn(DEMO, fetchFn, wallet, { nonce: 'abcdefgh12345678' })
  assert.equal((await badNonce.json()).code, 'bad_nonce')

  // Replay of a previously accepted sign-in.
  const c2 = await (await call(DEMO, fetchFn, 'GET', '/v1/auth/nonce')).json()
  const m2 = new TextEncoder().encode(siwsMessage(wallet, c2))
  const body = { wallet: wallet.address, signedMessage: b64(m2), signature: b64(await wallet.sign(m2)) }
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/auth/siws', { body })).status, 200)
  const replay = await call(DEMO, fetchFn, 'POST', '/v1/auth/siws', { body })
  assert.equal((await replay.json()).code, 'nonce_reused')
})

// ── Alerts ───────────────────────────────────────────────────────────────────

test('alerts: create, trigger on a liquidity drop, cool down, test alert, delete', async () => {
  let liquidity = null
  const fetchFn = mockFetch({
    cg: (c) => {
      if (liquidity === null) return undefined
      const token = fixture('fx_skr_token.json')
      token.data.attributes.total_reserve_in_usd = String(liquidity)
      if (c.path.endsWith(`/tokens/${SKR}`)) return jsonResponse(token)
      // The watchdog reads price and liquidity with one batched call.
      if (c.path.includes('/tokens/multi/')) return jsonResponse({ data: [token.data], included: [] })
      return undefined
    },
  })
  const wallet = await makeWallet()
  const { token } = await (await signIn(DEMO, fetchFn, wallet)).json()

  const created = await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, type: 'LIQUIDITY_DROP_PCT', threshold: 30 } })
  assert.equal(created.status, 201)
  const state = await created.json()
  assert.equal(state.limit, 5)
  assert.equal(state.alerts.length, 1)
  const rule = state.alerts[0]
  assert.equal(rule.symbol, 'SKR')
  assert.ok(rule.baseline.liquidityUsd > 400_000)
  assert.equal(rule.baseline.verdict, 'SAFE')

  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, type: 'LIQUIDITY_DROP_PCT', threshold: 30 } })).status, 409)
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, type: 'NOPE', threshold: 1 } })).status, 400)
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, type: 'TOP10_ABOVE_PCT', threshold: 150 } })).status, 400)

  // Nothing changed yet → no event.
  let check = await (await call(DEMO, fetchFn, 'POST', '/v1/alerts/check', { token })).json()
  assert.equal(check.checked, 1)
  assert.equal(check.events.length, 0)

  // Liquidity collapses by ~80%. Jump past every cache so the new value is read.
  liquidity = 100_000
  const realNow = Date.now
  Date.now = () => realNow() + 20 * 60_000
  try {
    check = await (await call(DEMO, fetchFn, 'POST', '/v1/alerts/check', { token })).json()
    assert.equal(check.events.length, 1)
    const event = check.events[0]
    assert.equal(event.type, 'LIQUIDITY_DROP_PCT')
    assert.equal(event.mint, SKR)
    assert.match(event.title, /SKR liquidity down 8\d%/)
    assert.ok(event.value > 75)

    // Liquidity stays at the new level: the baseline moved with the alert, so the same drop is not reported twice.
    check = await (await call(DEMO, fetchFn, 'POST', '/v1/alerts/check', { token })).json()
    assert.equal(check.events.length, 0)
  } finally {
    Date.now = realNow
  }

  const test1 = await (await call(DEMO, fetchFn, 'POST', '/v1/alerts/test', { token, body: {} })).json()
  assert.equal(test1.events[0].test, true)

  const listed = await (await call(DEMO, fetchFn, 'GET', '/v1/alerts', { token })).json()
  assert.equal(listed.events.length, 2)
  assert.ok(listed.alerts[0].lastTriggeredAt)

  const since = await (await call(DEMO, fetchFn, 'GET', `/v1/alerts/events?since=${encodeURIComponent(new Date(Date.now() + 60 * 60_000).toISOString())}`, { token })).json()
  assert.equal(since.events.length, 0)

  const paused = await (await call(DEMO, fetchFn, 'PATCH', `/v1/alerts/${rule.id}`, { token, body: { enabled: false } })).json()
  assert.equal(paused.alerts[0].enabled, false)
  const removed = await call(DEMO, fetchFn, 'DELETE', `/v1/alerts/${rule.id}`, { token })
  assert.deepEqual((await removed.json()).alerts, [])
  assert.equal((await call(DEMO, fetchFn, 'DELETE', `/v1/alerts/${rule.id}`, { token })).status, 404)
})

test('acting on a scan the user has just read costs no extra upstream calls', async () => {
  const fetchFn = mockFetch()
  const wallet = await makeWallet()
  const { token } = await (await signIn(DEMO, fetchFn, wallet)).json()

  const scanned = await (await call(DEMO, fetchFn, 'GET', `/v1/xray/${SKR}`)).json()
  const realNow = Date.now
  // A minute later the 15-second response cache is long gone, and the scan is still the one on screen.
  Date.now = () => realNow() + 60_000
  try {
    const upstream = fetchFn.cgCalls().length

    const armed = await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, type: 'VERDICT_WORSENS' } })
    assert.equal(armed.status, 201)
    assert.equal((await armed.json()).alerts[0].baseline.verdict, scanned.risk.verdict)

    const alert = await (await call(DEMO, fetchFn, 'POST', '/v1/alerts/test', { token, body: { mint: SKR } })).json()
    assert.equal(alert.events[0].title, 'Test alert: SKR watchdog')
    assert.equal(alert.events[0].verdict, scanned.risk.verdict)

    assert.equal(fetchFn.cgCalls().length, upstream, 'no CoinGecko call')

    // The stamp records the verdict of that same scan, timestamp included.
    const stamp = await (await call(DEMO, fetchFn, 'POST', '/v1/stamp/prepare', { body: { wallet: wallet.address, mint: SKR, cluster: 'mainnet' } })).json()
    assert.ok(stamp.memo.includes(scanned.fetchedAt.slice(0, 19)), stamp.memo)
    assert.equal(fetchFn.cgCalls().length, upstream, 'still no CoinGecko call')
  } finally {
    Date.now = realNow
  }

  // Past two minutes the scan is stale and a fresh one is fetched.
  Date.now = () => realNow() + 10 * 60_000
  try {
    const upstream = fetchFn.cgCalls().length
    const later = await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, type: 'LIQUIDITY_DROP_PCT', threshold: 25 } })
    assert.equal(later.status, 201)
    assert.ok(fetchFn.cgCalls().length > upstream)
  } finally {
    Date.now = realNow
  }
})

test('alerts are private to the wallet that created them, and the limit rises for SKR holders', async () => {
  const skrHolder = await makeWallet()
  const fetchFn = mockFetch({
    rpc: {
      getTokenAccountsByOwner: ([owner, filter]) => ({
        value: owner === skrHolder.address && filter.mint === SKR ? [{ account: { data: { parsed: { info: { tokenAmount: { uiAmount: 2500 } } } } } }] : [],
      }),
    },
  })
  const plain = await makeWallet()
  const a = await (await signIn(DEMO, fetchFn, plain)).json()
  const b = await (await signIn(DEMO, fetchFn, skrHolder)).json()

  await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token: a.token, body: { mint: SKR, type: 'PRICE_BELOW', threshold: 0.001 } })
  const mine = await (await call(DEMO, fetchFn, 'GET', '/v1/alerts', { token: a.token })).json()
  const theirs = await (await call(DEMO, fetchFn, 'GET', '/v1/alerts', { token: b.token })).json()
  assert.equal(mine.alerts.length, 1)
  assert.equal(mine.limit, 5)
  assert.equal(theirs.alerts.length, 0)
  assert.equal(theirs.limit, 25)
  assert.equal((await call(DEMO, fetchFn, 'DELETE', `/v1/alerts/${mine.alerts[0].id}`, { token: b.token })).status, 404)
})

test('the cron handler evaluates stored alerts for every wallet', async () => {
  let price = null
  const fetchFn = mockFetch({
    cg: (c) => {
      if (price === null || !c.path.includes('/tokens/multi/')) return undefined
      const token = fixture('fx_skr_token.json')
      token.data.attributes.price_usd = String(price)
      return jsonResponse({ data: [token.data], included: [] })
    },
  })
  const wallet = await makeWallet()
  const { token } = await (await signIn(DEMO, fetchFn, wallet)).json()
  // A watchdog whose condition already holds is refused: it would fire at once and then never again.
  const met = await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, type: 'PRICE_ABOVE', threshold: 0.000001 } })
  assert.equal(met.status, 409)
  assert.equal((await met.json()).code, 'condition_already_met')
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, type: 'PRICE_ABOVE', threshold: 1 } })).status, 201)
  price = 1.5

  const realFetch = globalThis.fetch
  globalThis.fetch = fetchFn
  const pending = []
  try {
    await worker.scheduled(null, DEMO, { waitUntil: (p) => pending.push(p) })
    await Promise.all(pending)
  } finally {
    globalThis.fetch = realFetch
  }
  const listed = await (await call(DEMO, fetchFn, 'GET', '/v1/alerts', { token })).json()
  assert.equal(listed.events.length, 1)
  assert.equal(listed.events[0].type, 'PRICE_ABOVE')
})

test('rule evaluation covers every alert type', () => {
  const xray = {
    token: { symbol: 'TKN' },
    market: { priceUsd: 2, liquidityUsd: 40_000 },
    holders: { top10Pct: 71 },
    flow: { sellPressure: 0.88 },
    risk: { verdict: 'DANGER', summary: 'Red flags: thin liquidity.' },
  }
  const rule = (type, threshold, baseline = {}) => ({ id: 'r', wallet: 'w', mint: 'm', symbol: 'TKN', imageUrl: null, type, threshold, baseline: { priceUsd: 1, liquidityUsd: 100_000, verdict: 'SAFE', ...baseline }, enabled: true, createdAt: '', lastCheckedAt: null, lastTriggeredAt: null, lastValue: null })
  const now = Date.now()
  assert.ok(evaluateRule(rule('PRICE_ABOVE', 1.5), xray, now).event)
  assert.equal(evaluateRule(rule('PRICE_ABOVE', 2.5), xray, now).event, null)
  assert.ok(evaluateRule(rule('PRICE_BELOW', 2.5), xray, now).event)
  assert.equal(evaluateRule(rule('LIQUIDITY_DROP_PCT', 50), xray, now).value, 60)
  assert.ok(evaluateRule(rule('LIQUIDITY_DROP_PCT', 50), xray, now).event)
  assert.equal(evaluateRule(rule('LIQUIDITY_DROP_PCT', 70), xray, now).event, null)
  assert.ok(evaluateRule(rule('TOP10_ABOVE_PCT', 60), xray, now).event)
  assert.ok(evaluateRule(rule('SELL_PRESSURE_ABOVE_PCT', 80), xray, now).event)
  const worse = evaluateRule(rule('VERDICT_WORSENS', 0), xray, now).event
  assert.match(worse.body, /Low risk to High risk/)
  assert.equal(evaluateRule(rule('VERDICT_WORSENS', 0, { verdict: 'DANGER' }), xray, now).event, null)
  // A scan capped by missing data (rate limit) is not a token that got worse.
  const capped = { ...xray, risk: { verdict: 'CAUTION', summary: 'Incomplete scan.', incomplete: true } }
  assert.equal(evaluateRule(rule('VERDICT_WORSENS', 0), capped, now).event, null)
  assert.ok(evaluateRule(rule('VERDICT_WORSENS', 0), { ...capped, risk: { ...capped.risk, incomplete: false } }, now).event)
  // Cooldown suppresses repeats.
  const cooling = { ...rule('PRICE_ABOVE', 1.5), lastTriggeredAt: new Date(now - 60_000).toISOString() }
  assert.equal(evaluateRule(cooling, xray, now).event, null)
})

// ── Guarded swap ─────────────────────────────────────────────────────────────

test('swap quote carries a guard derived from the X-Ray of the long-tail side', async () => {
  const fetchFn = mockFetch()
  const res = await call(DEMO, fetchFn, 'GET', `/v1/swap/quote?inputMint=${WSOL}&outputMint=${SKR}&amount=100000000`)
  const q = await res.json()
  assert.equal(res.status, 200)
  assert.equal(q.outAmount, '697287859')
  assert.equal(q.minOutAmount, '690314981')
  assert.deepEqual(q.route, ['Meteora DLMM'])
  assert.equal(q.guard.verdict, 'SAFE')
  assert.equal(q.guard.blocked, false)
  assert.equal(q.guard.requiresOverride, false)
  assert.ok(q.guard.liquiditySharePct < 0.01)
  const jup = fetchFn.calls.find((c) => c.host === 'lite-api.jup.ag')
  assert.equal(jup.query.slippageBps, String(q.guard.slippageBps))
  assert.equal(jup.query.restrictIntermediateTokens, 'true')
  for (const bad of ['amount=0', 'amount=1.5', 'amount=abc', 'amount=-5']) {
    assert.equal((await call(DEMO, fetchFn, 'GET', `/v1/swap/quote?inputMint=${WSOL}&outputMint=${SKR}&${bad}`)).status, 400)
  }
  assert.equal((await call(DEMO, fetchFn, 'GET', `/v1/swap/quote?inputMint=${WSOL}&outputMint=${WSOL}&amount=1`)).status, 400)
  assert.equal((await call(DEMO, fetchFn, 'GET', `/v1/swap/quote?inputMint=${WSOL}&outputMint=0xdeadbeef&amount=1`)).status, 400)
})

test('when risk data is unavailable the guard says UNKNOWN and demands an override — never SAFE', async () => {
  const fetchFn = mockFetch({ cg: () => jsonResponse({ status: { error_code: 429, error_message: 'Rate limit' } }, 429) })
  const q = await (await call(DEMO, fetchFn, 'GET', `/v1/swap/quote?inputMint=${WSOL}&outputMint=${SKR}&amount=100000000`)).json()
  assert.equal(q.guard.verdict, 'UNKNOWN')
  assert.equal(q.guard.requiresOverride, true)
  assert.match(q.guard.warnings.join(' '), /could not be checked/)
})

test('majors-only pairs skip the X-Ray entirely', async () => {
  const fetchFn = mockFetch()
  const q = await (await call(DEMO, fetchFn, 'GET', `/v1/swap/quote?inputMint=${WSOL}&outputMint=${USDC}&amount=100000000`)).json()
  assert.equal(q.guard.verdict, 'SAFE')
  assert.equal(fetchFn.cgCalls().length, 0)
})

test('swap build enforces the guard server-side', async () => {
  let impact = '0'
  const fetchFn = mockFetch({ jupiter: (c) => (c.path.endsWith('/quote') && c.query.inputMint === WSOL ? jsonResponse({ ...fixture('jup_quote.json'), priceImpactPct: impact }) : undefined) })
  const wallet = await makeWallet()
  const quoteFor = async () => (await (await call(DEMO, fetchFn, 'GET', `/v1/swap/quote?inputMint=${WSOL}&outputMint=${SKR}&amount=100000000`)).json()).quote
  const quote = await quoteFor()
  const ok = await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote, userPublicKey: wallet.address } })
  assert.equal(ok.status, 200)
  const built = await ok.json()
  assert.ok(built.transaction.length > 100)
  const sent = JSON.parse(fetchFn.calls.find((c) => c.path.endsWith('/swap/v1/swap')).body)
  assert.equal(sent.userPublicKey, wallet.address)
  // Jupiter gets its own quote back, without the MintLens seal.
  assert.deepEqual(sent.quoteResponse, fixture('jup_quote.json'))

  // A quote edited on the way back, or never issued by MintLens, is refused: the guard was computed for the quote as issued.
  const edited = await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote: { ...quote, slippageBps: 5000 }, userPublicKey: wallet.address } })
  assert.equal(edited.status, 403)
  assert.equal((await edited.json()).code, 'quote_tampered')
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote: fixture('jup_quote.json'), userPublicKey: wallet.address } })).status, 403)
  const realNow = Date.now
  Date.now = () => realNow() + 6 * 60_000
  try {
    const stale = await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote, userPublicKey: wallet.address } })
    assert.equal(stale.status, 410)
    assert.equal((await stale.json()).code, 'quote_expired')
  } finally {
    Date.now = realNow
  }

  // A high-impact quote cannot be built without an explicit override.
  impact = '0.22'
  const risky = await quoteFor()
  const refused = await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote: risky, userPublicKey: wallet.address } })
  assert.equal(refused.status, 409)
  assert.equal((await refused.json()).code, 'override_required')
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote: risky, userPublicKey: wallet.address, override: true } })).status, 200)
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/swap/build', { body: { quote, userPublicKey: 'nope' } })).status, 400)
})

test('the guard blocks buying a token nobody can sell, even with an override', () => {
  const xray = {
    token: { symbol: 'TRAP' },
    market: { liquidityUsd: 50_000 },
    security: { honeypot: true, extensions: [] },
    risk: { verdict: 'DANGER', score: 5, summary: 'Red flags: a honeypot flag.', checks: [], criticalFlags: ['Flagged as a honeypot'] },
  }
  const buying = buildGuard({ xray, buyingRisk: true, priceImpactPct: 0.1, tradeUsd: 100, slippageBps: 300 })
  assert.equal(buying.blocked, true)
  assert.equal(buying.requiresOverride, true)
  // Selling out of a trap is never blocked.
  const selling = buildGuard({ xray, buyingRisk: false, priceImpactPct: 0.1, tradeUsd: 100, slippageBps: 300 })
  assert.equal(selling.blocked, false)
  const whale = buildGuard({ xray: null, buyingRisk: false, priceImpactPct: 18, tradeUsd: 100, slippageBps: 50 })
  assert.equal(whale.requiresOverride, true)
})

// ── On-chain verdict stamp ───────────────────────────────────────────────────

test('stamp: self-paid memo transaction carries the server-computed verdict', async () => {
  const fetchFn = mockFetch()
  const wallet = await makeWallet()
  const res = await call(DEMO, fetchFn, 'POST', '/v1/stamp/prepare', { body: { wallet: wallet.address, mint: SKR, cluster: 'devnet' } })
  assert.equal(res.status, 200)
  const stamp = await res.json()
  assert.equal(stamp.sponsored, false)
  assert.equal(stamp.feePayer, wallet.address)
  assert.match(stamp.memo, new RegExp(`^MintLens X-Ray \\| SKR ${SKR} \\| LOW RISK \\d+/100 \\| `))
  const { signatures, message } = decodeWireTransaction(base64ToBytes(stamp.transaction))
  assert.equal(signatures.length, 1)
  assert.deepEqual([...message.slice(0, 3)], [1, 0, 1])
  assert.ok(new TextDecoder().decode(message).includes(stamp.memo))
})

test('stamp: sponsored devnet flow — user signs, relayer co-signs and broadcasts', async () => {
  const relayer = await makeWallet()
  const wallet = await makeWallet()
  const env = { ...DEMO, STAMP_RELAYER_SECRET_KEY: relayer.secretBase58 }
  let broadcast = null
  const fetchFn = mockFetch({
    rpc: {
      sendTransaction: (params) => {
        broadcast = params
        return '5'.repeat(88)
      },
    },
  })
  assert.equal((await (await call(env, fetchFn, 'GET', '/v1/health')).json()).features.sponsoredStamps, true)

  const stamp = await (await call(env, fetchFn, 'POST', '/v1/stamp/prepare', { body: { wallet: wallet.address, mint: SKR, cluster: 'devnet' } })).json()
  assert.equal(stamp.sponsored, true)
  assert.equal(stamp.feePayer, relayer.address)

  const wire = base64ToBytes(stamp.transaction)
  const { signatures, message } = decodeWireTransaction(wire)
  assert.equal(signatures.length, 2)
  // Two signers (relayer, user); two read-only programs (Compute Budget, Memo).
  assert.deepEqual([...message.slice(0, 3)], [2, 1, 2])

  // The wallet fills its own slot (index 1) and leaves the fee payer slot empty.
  const userSig = await wallet.sign(message)
  const signed = new Uint8Array(wire)
  signed.set(userSig, 1 + 64)

  const submitted = await call(env, fetchFn, 'POST', '/v1/stamp/submit', { body: { transaction: b64(signed), ticket: stamp.ticket } })
  assert.equal(submitted.status, 200)
  const result = await submitted.json()
  assert.equal(result.cluster, 'devnet')
  assert.match(result.explorerUrl, /explorer\.solana\.com\/tx\/5+\?cluster=devnet/)

  // What hit the RPC is fully signed by both parties over the exact prepared message.
  const sent = decodeWireTransaction(base64ToBytes(broadcast[0]))
  assert.deepEqual([...sent.message], [...message])
  assert.ok(await verifyEd25519(relayer.publicKey, sent.message, sent.signatures[0]))
  assert.ok(await verifyEd25519(wallet.publicKey, sent.message, sent.signatures[1]))
})

test('stamp: the relayer refuses anything it did not prepare', async () => {
  const relayer = await makeWallet()
  const wallet = await makeWallet()
  const env = { ...DEMO, STAMP_RELAYER_SECRET_KEY: relayer.secretBase58 }
  const fetchFn = mockFetch()
  const stamp = await (await call(env, fetchFn, 'POST', '/v1/stamp/prepare', { body: { wallet: wallet.address, mint: SKR, cluster: 'devnet' } })).json()
  const wire = base64ToBytes(stamp.transaction)
  const { message } = decodeWireTransaction(wire)

  // Tampered memo: one byte flipped after the user signed.
  const tampered = new Uint8Array(wire)
  tampered.set(await wallet.sign(message), 65)
  tampered[tampered.length - 1] ^= 1
  const r1 = await call(env, fetchFn, 'POST', '/v1/stamp/submit', { body: { transaction: b64(tampered), ticket: stamp.ticket } })
  assert.equal(r1.status, 403)

  // Missing user signature.
  const r2 = await call(env, fetchFn, 'POST', '/v1/stamp/submit', { body: { transaction: stamp.transaction, ticket: stamp.ticket } })
  assert.equal(r2.status, 401)

  // Forged ticket.
  const signed = new Uint8Array(wire)
  signed.set(await wallet.sign(message), 65)
  const r3 = await call(env, fetchFn, 'POST', '/v1/stamp/submit', { body: { transaction: b64(signed), ticket: `${Math.floor(Date.now() / 1000) + 60}.AAAA` } })
  assert.equal(r3.status, 403)

  assert.ok(!fetchFn.calls.some((c) => c.rpcMethod === 'sendTransaction'), 'nothing was broadcast')
  // Mainnet stamps are always self-paid.
  const mainnet = await (await call(env, fetchFn, 'POST', '/v1/stamp/prepare', { body: { wallet: wallet.address, mint: SKR, cluster: 'mainnet' } })).json()
  assert.equal(mainnet.sponsored, false)
  assert.equal(mainnet.cluster, 'mainnet')
})

test('stamp: an unfunded relayer falls back to self-pay instead of failing', async () => {
  const relayer = await makeWallet()
  const wallet = await makeWallet()
  const fetchFn = mockFetch({ rpc: { getBalance: () => ({ value: 0 }) } })
  const stamp = await (await call({ ...DEMO, STAMP_RELAYER_SECRET_KEY: relayer.secretBase58 }, fetchFn, 'POST', '/v1/stamp/prepare', { body: { wallet: wallet.address, mint: SKR } })).json()
  assert.equal(stamp.sponsored, false)
  assert.equal(stamp.feePayer, wallet.address)
})

test('health only advertises sponsored stamps while the relayer can actually pay', async () => {
  const relayer = await makeWallet()
  const env = { ...DEMO, STAMP_RELAYER_SECRET_KEY: relayer.secretBase58 }
  const empty = mockFetch({ rpc: { getBalance: () => ({ value: 0 }) } })
  assert.equal((await (await call(env, empty, 'GET', '/v1/health')).json()).features.sponsoredStamps, false)
  const down = mockFetch({
    rpc: {
      getBalance: () => {
        throw new Error('rpc down')
      },
    },
  })
  assert.equal((await (await call(env, down, 'GET', '/v1/health')).json()).features.sponsoredStamps, false)
  assert.equal((await (await call(DEMO, empty, 'GET', '/v1/health')).json()).features.sponsoredStamps, false)
})

// ── Solana RPC resilience ───────────────────────────────────────────────────

/** Wraps a fake fetch so the listed hosts answer every request with an HTTP error, as a node that rejects this server does. */
function withRejectingHosts(base, hosts, status = 429) {
  const fn = async (input, init) => {
    const host = new URL(typeof input === 'string' ? input : input.url).host
    if (!hosts.includes(host)) return base(input, init)
    fn.rejected.push(host)
    return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: status, message: 'Too many requests' }, id: 1 }), { status })
  }
  fn.rejected = []
  return fn
}

test('rpc: a node that just failed is tried after the ones that work', async () => {
  const fetchFn = withRejectingHosts(mockFetch(), ['solana-rpc.publicnode.com'], 403)
  const balance = () => rpcCall({}, fetchFn, 'getBalance', [GHOST], { cluster: 'mainnet' })

  // With no cooldown the dead node is asked first every time.
  rpcTuning.cooldownMs = 0
  assert.ok('result' in (await balance()))
  assert.ok('result' in (await balance()))
  assert.equal(fetchFn.rejected.length, 2)

  // With the cooldown it is asked once, then the working node goes first.
  rpcTuning.cooldownMs = 60_000
  assert.ok('result' in (await balance()))
  assert.ok('result' in (await balance()))
  assert.ok('result' in (await balance()))
  assert.equal(fetchFn.rejected.length, 3)
})

test('stamp: a devnet node that rejects this server does not take stamps down', async () => {
  const relayer = await makeWallet()
  const wallet = await makeWallet()
  const env = { ...DEMO, STAMP_RELAYER_SECRET_KEY: relayer.secretBase58 }
  const base = mockFetch()
  const fetchFn = withRejectingHosts(base, ['api.devnet.solana.com'])

  assert.equal((await (await call(env, fetchFn, 'GET', '/v1/health')).json()).features.sponsoredStamps, true)
  const res = await call(env, fetchFn, 'POST', '/v1/stamp/prepare', { body: { wallet: wallet.address, mint: SKR, cluster: 'devnet' } })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).sponsored, true)

  // The rejecting node was asked once; everything else went to the second operator.
  assert.deepEqual(fetchFn.rejected, ['api.devnet.solana.com'])
  assert.deepEqual(
    base.calls.filter((c) => c.host === 'solana-devnet.api.onfinality.io').map((c) => c.rpcMethod),
    ['getBalance', 'getLatestBlockhash'],
  )
})

test('stamp: when every node says "slow down", it waits a moment and asks again', async () => {
  rpcTuning.rateLimitPauseMs = 5
  const wallet = await makeWallet()
  let refusals = 2 // one per devnet endpoint
  const fetchFn = mockFetch({
    rpc: {
      getLatestBlockhash: () => (refusals-- > 0 ? { error: 'Too many requests' } : { value: { blockhash: encodeBase58(new Uint8Array(32).fill(3)), lastValidBlockHeight: 123456 } }),
    },
  })
  const res = await call(DEMO, fetchFn, 'POST', '/v1/stamp/prepare', { body: { wallet: wallet.address, mint: SKR, cluster: 'devnet', selfPay: true } })
  assert.equal(res.status, 200)
  assert.equal(fetchFn.calls.filter((c) => c.rpcMethod === 'getLatestBlockhash').length, 3)

  // Bulk reads do not wait: a rate-limited read gives up after one pass over the nodes.
  const reads = () => fetchFn.calls.filter((c) => c.rpcMethod === 'getTokenLargestAccounts').length
  const before = reads()
  const largest = await rpcCall({}, fetchFn, 'getTokenLargestAccounts', [SKR], { cluster: 'mainnet' })
  assert.ok('error' in largest)
  assert.equal(reads() - before, 2)
})

test('stamp: a transaction a slow node already forwarded counts as sent, not as an error', async () => {
  const relayer = await makeWallet()
  const wallet = await makeWallet()
  const env = { ...DEMO, STAMP_RELAYER_SECRET_KEY: relayer.secretBase58 }
  const fetchFn = mockFetch({ rpc: { sendTransaction: () => ({ error: 'Transaction simulation failed: This transaction has already been processed' }) } })

  const stamp = await (await call(env, fetchFn, 'POST', '/v1/stamp/prepare', { body: { wallet: wallet.address, mint: SKR, cluster: 'devnet' } })).json()
  const wire = base64ToBytes(stamp.transaction)
  const { message } = decodeWireTransaction(wire)
  const signed = new Uint8Array(wire)
  signed.set(await wallet.sign(message), 1 + 64)

  const submitted = await call(env, fetchFn, 'POST', '/v1/stamp/submit', { body: { transaction: b64(signed), ticket: stamp.ticket } })
  assert.equal(submitted.status, 200)
  const result = await submitted.json()
  // The transaction id is the fee payer's signature over the prepared message.
  assert.ok(await verifyEd25519(relayer.publicKey, message, decodeBase58(result.signature)))
  assert.ok(result.explorerUrl.includes(result.signature))
})

test('rpc diagnostics show which nodes answer, by host only', async () => {
  const relayer = await makeWallet()
  const env = { ...DEMO, STAMP_RELAYER_SECRET_KEY: relayer.secretBase58, SOLANA_DEVNET_RPC: 'https://rpc.example.com/v2/PRIVATE-PATH-KEY?api-key=PRIVATE-QUERY-KEY' }
  const res = await call(env, withRejectingHosts(mockFetch(), ['api.devnet.solana.com'], 403), 'GET', '/v1/health/rpc')
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.ok(!text.includes('PRIVATE'), 'a private RPC URL must never be echoed')

  const body = JSON.parse(text)
  // A configured endpoint goes first; the public ones stay behind it as a fallback.
  assert.deepEqual(
    body.devnet.map((node) => [node.host, node.ok]),
    [
      ['rpc.example.com', true],
      ['api.devnet.solana.com', false],
      ['solana-devnet.api.onfinality.io', true],
    ],
  )
  assert.equal(body.devnet[1].detail, 'RPC HTTP 403')
  assert.deepEqual(
    body.mainnet.map((node) => node.ok),
    [true, true],
  )
  assert.deepEqual(body.stampRelayer, { state: 'ready', address: relayer.address })

  resetAll()
  const down = await (await call(env, withRejectingHosts(mockFetch(), ['rpc.example.com', 'api.devnet.solana.com', 'solana-devnet.api.onfinality.io'], 403), 'GET', '/v1/health/rpc')).json()
  assert.deepEqual(down.stampRelayer, { state: 'rpc_unreachable', address: relayer.address })
  assert.ok(down.devnet.every((node) => !node.ok))

  resetAll()
  assert.deepEqual((await (await call(DEMO, mockFetch(), 'GET', '/v1/health/rpc')).json()).stampRelayer, { state: 'not_configured' })
  resetAll()
  assert.deepEqual((await (await call({ ...DEMO, STAMP_RELAYER_SECRET_KEY: 'not-a-key' }, mockFetch(), 'GET', '/v1/health/rpc')).json()).stampRelayer, { state: 'invalid_key' })
  resetAll()
  const empty = mockFetch({ rpc: { getBalance: () => ({ value: 0 }) } })
  assert.equal((await (await call(env, empty, 'GET', '/v1/health/rpc')).json()).stampRelayer.state, 'unfunded')
})

test('unknown token on Analyst plan with rug-like data is DANGER end to end', async () => {
  const info = fixture('fx_bonk_info.json')
  Object.assign(info.data.attributes, { gt_verified: false, coingecko_coin_id: null, gt_score: 12, mint_authority: 'yes', freeze_authority: 'yes', is_honeypot: true, holders: { count: 38, distribution_percentage: { top_10: '93.1', '11_20': '3', '21_40': '2', rest: '1.9' } } })
  const token = fixture('fx_bonk_token.json')
  Object.assign(token.data.attributes, { coingecko_coin_id: null, total_reserve_in_usd: '2100.5' })
  const fetchFn = mockFetch({
    cg: (c) => (c.path.endsWith(`/tokens/${BONK}/info`) ? jsonResponse(info) : c.path.endsWith(`/tokens/${BONK}`) ? jsonResponse(token) : undefined),
    rpc: { getAccountInfo: () => ({ error: 'Too many requests' }) },
  })
  const x = await (await call(ANALYST, fetchFn, 'GET', `/v1/xray/${BONK}`)).json()
  assert.equal(x.risk.verdict, 'DANGER')
  assert.ok(x.risk.score < 20)
  assert.ok(x.risk.criticalFlags.length >= 3)
  assert.equal(x.risk.requiresOverride, true)
  assert.equal(x.sources.find((s) => s.id === 'onchain_mint').state, 'unavailable')
  assert.equal(x.risk.checks.find((c) => c.id === 'mint_authority').source, 'coingecko')
})
