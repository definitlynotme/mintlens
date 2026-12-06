import test from 'node:test'
import assert from 'node:assert/strict'
import { handleRequest } from '../src/worker.ts'
import { evaluateAlertRule, isValidSolanaAddress, scoreTokenRisk } from '../src/scoring.ts'
import { issueSessionToken, verifySessionToken } from '../src/auth.ts'

const SOL_MINT = 'So11111111111111111111111111111111111111112'
const TEST_WALLET = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU'
const SECRET_KEY = 'CG-SUPER-SECRET-TEST-KEY-999'

test('isValidSolanaAddress validates base58 addresses strictly', () => {
  assert.equal(isValidSolanaAddress(SOL_MINT), true)
  assert.equal(isValidSolanaAddress(TEST_WALLET), true)
  assert.equal(isValidSolanaAddress('not-a-mint'), false)
  assert.equal(isValidSolanaAddress('0OIl11111111111111111111111111111111'), false)
  assert.equal(isValidSolanaAddress('../../../etc/passwd'), false)
})

test('scoreTokenRisk classifies blue-chip token as SAFE with tight slippage', () => {
  const res = scoreTokenRisk({
    gtScore: 95,
    mintAuthorityEnabled: false,
    freezeAuthorityEnabled: false,
    top10HolderPct: 18.5,
    liquidityUsd: 4_500_000,
    poolAgeHours: 24 * 365,
    buyRatio24h: 0.56,
    recentLpRemovalsUsd: 0,
    volume24hUsd: 12_000_000,
  })
  assert.equal(res.verdict, 'SAFE')
  assert.equal(res.hapticPattern, 'safe')
  assert.equal(res.requiresRiskOverride, false)
  assert.equal(res.recommendedMaxSlippageBps, 50)
  assert.ok(res.score >= 85)
})

test('scoreTokenRisk classifies rug-profile token as DANGER requiring override', () => {
  const res = scoreTokenRisk({
    gtScore: 22,
    mintAuthorityEnabled: true,
    freezeAuthorityEnabled: true,
    top10HolderPct: 86.2,
    liquidityUsd: 4_200,
    poolAgeHours: 2.5,
    buyRatio24h: 0.15,
    recentLpRemovalsUsd: 3_500,
    volume24hUsd: 8_000,
  })
  assert.equal(res.verdict, 'DANGER')
  assert.equal(res.hapticPattern, 'danger')
  assert.equal(res.requiresRiskOverride, true)
  assert.equal(res.recommendedMaxSlippageBps, 200)
  assert.ok(res.score <= 20)
  assert.ok(res.checks.some((c) => c.id === 'mint_authority' && c.severity === 'fail'))
  assert.ok(res.checks.some((c) => c.id === 'freeze_authority' && c.severity === 'fail'))
  assert.ok(res.checks.some((c) => c.id === 'lp_drain' && c.severity === 'fail'))
})

test('evaluateAlertRule triggers liquidity rug drop and sell surge accurately', () => {
  const liqRule = {
    id: 'r1',
    wallet: TEST_WALLET,
    mint: SOL_MINT,
    symbol: 'RUG',
    type: 'LIQUIDITY_DROP_PCT',
    threshold: 20,
    baselineLiquidityUsd: 100_000,
    enabled: true,
    createdAt: new Date().toISOString(),
  }
  const notTriggered = evaluateAlertRule(liqRule, {
    priceUsd: 0.01,
    liquidityUsd: 88_000,
    top10HolderPct: 25,
    buyRatio: 0.5,
  })
  assert.equal(notTriggered.triggered, false)

  const triggered = evaluateAlertRule(liqRule, {
    priceUsd: 0.005,
    liquidityUsd: 65_000,
    top10HolderPct: 25,
    buyRatio: 0.2,
  })
  assert.equal(triggered.triggered, true)
  assert.match(triggered.title, /35\.0%/)
})

test('GET /v1/xray/:mint sends x-cg-pro-api-key ONLY upstream and NEVER leaks key in response', async () => {
  const seenHeaders = []
  const mockFetch = async (url, init) => {
    seenHeaders.push({ url: String(url), headers: init?.headers || {} })
    const u = String(url)
    if (u.endsWith(`/tokens/${SOL_MINT}`)) {
      return new Response(
        JSON.stringify({
          data: {
            attributes: {
              name: 'Wrapped SOL',
              symbol: 'SOL',
              decimals: 9,
              price_usd: '192.45',
              fdv_usd: '90000000000',
              total_reserve_in_usd: '52000000',
              volume_usd: { h24: '810000000' },
            },
          },
        }),
        { status: 200 },
      )
    }
    if (u.endsWith('/info')) {
      return new Response(
        JSON.stringify({
          data: {
            attributes: {
              name: 'Wrapped SOL',
              symbol: 'SOL',
              gt_score: 96,
              mint_authority: false,
              freeze_authority: false,
              holders: { distribution_percentage: { top_10: 14.2 } },
            },
          },
        }),
        { status: 200 },
      )
    }
    if (u.endsWith('/top_holders')) {
      return new Response(
        JSON.stringify({
          data: {
            attributes: {
              holders: [{ address: 'Holder1', percentage: 4.5, label: 'Raydium Vault' }],
            },
          },
        }),
        { status: 200 },
      )
    }
    if (u.includes('/pools?')) {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'solana_PoolAddr123',
              attributes: {
                address: 'PoolAddr123',
                reserve_in_usd: '52000000',
                pool_created_at: '2022-01-01T00:00:00Z',
                price_change_percentage: { h24: '3.4' },
              },
              relationships: { dex: { data: { id: 'raydium' } } },
            },
          ],
        }),
        { status: 200 },
      )
    }
    if (u.endsWith('/trades')) {
      return new Response(
        JSON.stringify({
          data: [
            { attributes: { kind: 'buy' } },
            { attributes: { kind: 'buy' } },
            { attributes: { kind: 'sell' } },
          ],
        }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200 })
  }

  const req = new Request(`https://api.mintlens.test/v1/xray/${SOL_MINT}`)
  const env = { COINGECKO_API_KEY: SECRET_KEY, COINGECKO_BASE_URL: 'https://pro-api.coingecko.com/api/v3' }
  const res = await handleRequest(req, env, mockFetch)

  assert.equal(res.status, 200)
  const rawText = await res.text()
  assert.equal(rawText.includes(SECRET_KEY), false, 'API key must NEVER appear in response body')
  assert.equal(
    JSON.stringify([...res.headers.entries()]).includes(SECRET_KEY),
    false,
    'API key must NEVER appear in response headers',
  )

  assert.ok(seenHeaders.length >= 7)
  for (const call of seenHeaders) {
    assert.equal(call.headers['x-cg-pro-api-key'], SECRET_KEY)
  }

  const body = JSON.parse(rawText)
  assert.equal(body.token.symbol, 'SOL')
  assert.equal(body.risk.verdict, 'SAFE')
  assert.equal(body.attribution.provider, 'CoinGecko')
  assert.match(body.attribution.text, /CoinGecko/)
})

test('GET /v1/xray/invalid rejects non-Solana addresses with 400', async () => {
  const res = await handleRequest(new Request('https://api.mintlens.test/v1/xray/not-valid'), {})
  assert.equal(res.status, 400)
})

test('Alerts CRUD enforces SIWS Bearer JWT and persists wallet-scoped alerts', async () => {
  const env = { SESSION_SECRET: 'test-session-secret-0123456789abcdef' }

  const unauth = await handleRequest(new Request('https://api.mintlens.test/v1/alerts'), env)
  assert.equal(unauth.status, 401)

  const jwt = await issueSessionToken(TEST_WALLET, env.SESSION_SECRET)
  const claims = await verifySessionToken(jwt, env.SESSION_SECRET)
  assert.equal(claims?.sub, TEST_WALLET)

  const createRes = await handleRequest(
    new Request('https://api.mintlens.test/v1/alerts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        mint: SOL_MINT,
        symbol: 'SOL',
        type: 'LIQUIDITY_DROP_PCT',
        threshold: 20,
        baselineLiquidityUsd: 500_000,
      }),
    }),
    env,
  )
  assert.equal(createRes.status, 201)
  const created = await createRes.json()
  assert.equal(created.alert.wallet, TEST_WALLET)

  const listRes = await handleRequest(
    new Request('https://api.mintlens.test/v1/alerts', {
      headers: { Authorization: `Bearer ${jwt}` },
    }),
    env,
  )
  assert.equal(listRes.status, 200)
  const listed = await listRes.json()
  assert.equal(listed.alerts.length, 1)

  const delRes = await handleRequest(
    new Request(`https://api.mintlens.test/v1/alerts/${created.alert.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${jwt}` },
    }),
    env,
  )
  assert.equal(delRes.status, 200)
  const delBody = await delRes.json()
  assert.equal(delBody.remaining, 0)
})
