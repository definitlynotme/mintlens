import { issueSessionToken, verifySessionToken, verifySolanaEd25519Signature } from './auth.ts'
import { createClientFromEnv, fetchTokenXRay, type FetchLike } from './coingecko.ts'
import { evaluateAlertRule, isValidSolanaAddress } from './scoring.ts'
import { COINGECKO_ATTRIBUTION, type Env, type WatchdogAlertRule } from './types.ts'

const ALLOWED_TIMEFRAMES = new Set(['minute', 'hour', 'day'])
const SKR_MINT_PLACEHOLDER = 'SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3'

const memoryAlerts = new Map<string, WatchdogAlertRule[]>()

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Cache-Control': status === 200 ? 'public, max-age=15' : 'no-store',
      ...extraHeaders,
    },
  })
}

async function listAlerts(env: Env, wallet: string): Promise<WatchdogAlertRule[]> {
  if (env.ALERTS_KV) {
    const raw = (await env.ALERTS_KV.get(`alerts:${wallet}`, 'json')) as WatchdogAlertRule[] | null
    return Array.isArray(raw) ? raw : []
  }
  return memoryAlerts.get(wallet) ?? []
}

async function saveAlerts(env: Env, wallet: string, rules: WatchdogAlertRule[]): Promise<void> {
  if (env.ALERTS_KV) {
    await env.ALERTS_KV.put(`alerts:${wallet}`, JSON.stringify(rules))
    return
  }
  memoryAlerts.set(wallet, rules)
}

export async function handleRequest(
  request: Request,
  env: Env,
  fetchFn?: FetchLike,
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      },
    })
  }

  const url = new URL(request.url)
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const client = createClientFromEnv(env, fetchFn)

  if (request.method === 'GET' && path === '/v1/health') {
    return jsonResponse({
      status: 'ok',
      service: 'mintlens-api',
      coingeckoConfigured: Boolean(env.COINGECKO_API_KEY),
      attribution: COINGECKO_ATTRIBUTION,
      timestamp: new Date().toISOString(),
    })
  }

  // GET /v1/xray/:mint
  const xrayMatch = path.match(/^\/v1\/xray\/([^/]+)$/)
  if (request.method === 'GET' && xrayMatch) {
    const mint = xrayMatch[1]
    if (!isValidSolanaAddress(mint)) {
      return jsonResponse({ error: 'Invalid Solana mint address' }, 400)
    }
    const data = await fetchTokenXRay(client, mint)
    return jsonResponse(data, 200, { 'Cache-Control': 'public, max-age=30' })
  }

  // GET /v1/ohlcv/:mint?tf=hour&aggregate=1&limit=48
  const ohlcvMatch = path.match(/^\/v1\/ohlcv\/([^/]+)$/)
  if (request.method === 'GET' && ohlcvMatch) {
    const mint = ohlcvMatch[1]
    if (!isValidSolanaAddress(mint)) {
      return jsonResponse({ error: 'Invalid Solana mint address' }, 400)
    }
    const tf = url.searchParams.get('tf') || 'hour'
    if (!ALLOWED_TIMEFRAMES.has(tf)) {
      return jsonResponse({ error: 'Invalid timeframe (use minute, hour, or day)' }, 400)
    }
    const aggregate = Number(url.searchParams.get('aggregate') || '1')
    const limit = Math.min(100, Math.max(10, Number(url.searchParams.get('limit') || '48')))
    const raw = await client.getJson<Record<string, any>>(
      `/onchain/networks/solana/tokens/${mint}/ohlcv/${tf}`,
      { aggregate, limit },
    )
    const candles = raw?.data?.attributes?.ohlcv_list ?? []
    return jsonResponse({
      mint,
      timeframe: tf,
      candles,
      attribution: COINGECKO_ATTRIBUTION,
    })
  }

  // GET /v1/radar
  if (request.method === 'GET' && path === '/v1/radar') {
    const [trending, newPools, rwas, skrToken] = await Promise.all([
      client.getJson<Record<string, any>>('/onchain/networks/solana/trending_pools', { page: 1 }),
      client.getJson<Record<string, any>>('/onchain/networks/solana/new_pools', { page: 1 }),
      client.getJson<Record<string, any>>('/rwas/markets', { per_page: 12, page: 1 }),
      client.getJson<Record<string, any>>(`/onchain/networks/solana/tokens/${SKR_MINT_PLACEHOLDER}`),
    ])

    return jsonResponse(
      {
        fetchedAt: new Date().toISOString(),
        trendingPools: Array.isArray(trending?.data) ? trending.data.slice(0, 15) : [],
        newPools: Array.isArray(newPools?.data) ? newPools.data.slice(0, 15) : [],
        rwaMarkets: Array.isArray(rwas) ? rwas.slice(0, 12) : [],
        skrSpotlight: skrToken?.data ?? null,
        attribution: COINGECKO_ATTRIBUTION,
      },
      200,
      { 'Cache-Control': 'public, max-age=30' },
    )
  }

  // GET /v1/wallet/:pubkey
  const walletMatch = path.match(/^\/v1\/wallet\/([^/]+)$/)
  if (request.method === 'GET' && walletMatch) {
    const pubkey = walletMatch[1]
    if (!isValidSolanaAddress(pubkey)) {
      return jsonResponse({ error: 'Invalid Solana wallet address' }, 400)
    }
    const [balances, pnl] = await Promise.all([
      client.getJson<Record<string, any>>(`/onchain/wallets/${pubkey}/balances`),
      client.getJson<Record<string, any>>(`/onchain/wallets/${pubkey}/pnl`),
    ])
    return jsonResponse({
      wallet: pubkey,
      balances: balances?.data ?? [],
      pnl: pnl?.data ?? null,
      attribution: COINGECKO_ATTRIBUTION,
    })
  }

  // POST /v1/auth/siws
  if (request.method === 'POST' && path === '/v1/auth/siws') {
    const body = (await request.json().catch(() => null)) as {
      wallet?: string
      message?: string
      signatureBase64?: string
    } | null
    if (!body?.wallet || !body.message || !body.signatureBase64) {
      return jsonResponse({ error: 'wallet, message, and signatureBase64 are required' }, 400)
    }
    const valid = await verifySolanaEd25519Signature({
      pubkeyBase58: body.wallet,
      message: body.message,
      signatureBase64: body.signatureBase64,
    })
    if (!valid) {
      return jsonResponse({ error: 'Invalid Solana Ed25519 signature' }, 401)
    }
    const secret = env.SESSION_SECRET || 'dev-local-only-secret'
    const token = await issueSessionToken(body.wallet, secret)
    return jsonResponse({ token, wallet: body.wallet }, 200, { 'Cache-Control': 'no-store' })
  }

  // Authenticated Watchdog Alerts CRUD (/v1/alerts)
  if (path === '/v1/alerts' || path.startsWith('/v1/alerts/')) {
    const authHeader = request.headers.get('Authorization') || ''
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
    const secret = env.SESSION_SECRET || 'dev-local-only-secret'
    const claims = bearer ? await verifySessionToken(bearer, secret) : null
    if (!claims) {
      return jsonResponse({ error: 'Valid SIWS Bearer token required' }, 401)
    }

    if (request.method === 'GET' && path === '/v1/alerts') {
      const rules = await listAlerts(env, claims.sub)
      return jsonResponse({ wallet: claims.sub, alerts: rules }, 200, {
        'Cache-Control': 'no-store',
      })
    }

    if (request.method === 'POST' && path === '/v1/alerts') {
      const body = (await request.json().catch(() => null)) as Partial<WatchdogAlertRule> | null
      if (!body?.mint || !isValidSolanaAddress(body.mint) || !body.type || typeof body.threshold !== 'number') {
        return jsonResponse({ error: 'Valid mint, alert type, and numeric threshold required' }, 400)
      }
      const existing = await listAlerts(env, claims.sub)
      const rule: WatchdogAlertRule = {
        id: crypto.randomUUID(),
        wallet: claims.sub,
        mint: body.mint,
        symbol: (body.symbol || body.mint.slice(0, 6)).slice(0, 16),
        type: body.type,
        threshold: body.threshold,
        baselineLiquidityUsd: body.baselineLiquidityUsd ?? null,
        expoPushToken: body.expoPushToken ?? null,
        enabled: body.enabled ?? true,
        createdAt: new Date().toISOString(),
        lastTriggeredAt: null,
      }
      await saveAlerts(env, claims.sub, [rule, ...existing].slice(0, 15))
      return jsonResponse({ alert: rule }, 201, { 'Cache-Control': 'no-store' })
    }

    const delMatch = path.match(/^\/v1\/alerts\/([^/]+)$/)
    if (request.method === 'DELETE' && delMatch) {
      const id = delMatch[1]
      const existing = await listAlerts(env, claims.sub)
      const next = existing.filter((a) => a.id !== id)
      await saveAlerts(env, claims.sub, next)
      return jsonResponse({ deleted: id, remaining: next.length }, 200, {
        'Cache-Control': 'no-store',
      })
    }

    if (request.method === 'POST' && path === '/v1/alerts/evaluate-preview') {
      const body = (await request.json().catch(() => null)) as {
        rule?: WatchdogAlertRule
        metrics?: { priceUsd: number | null; liquidityUsd: number | null; top10HolderPct: number | null; buyRatio: number | null }
      } | null
      if (!body?.rule || !body.metrics) {
        return jsonResponse({ error: 'rule and metrics required' }, 400)
      }
      const result = evaluateAlertRule(body.rule, body.metrics)
      return jsonResponse({ evaluation: result }, 200, { 'Cache-Control': 'no-store' })
    }
  }

  return jsonResponse({ error: 'Not found' }, 404)
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env)
  },
}
