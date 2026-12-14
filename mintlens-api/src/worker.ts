import { checkAlerts, createAlert, deleteAlert, eventsSince, listAlerts, runScheduledChecks, sendTestAlert, updateAlert } from './alerts.ts'
import { issueNonce, requireSession, verifySignIn } from './auth.ts'
import { benchmarkProtocolCanonical, buildBenchmarkReport, warmBenchmarkCache } from './benchmark.ts'
import { ATTRIBUTION, type ApiError, type HealthResponse } from './contract.ts'
import { createCtx, memo, type Ctx } from './ctx.ts'
import { sessionsConfigured, type Env } from './env.ts'
import { ICON_PNG_BASE64 } from './icon.ts'
import { landingPage, privacyPage, termsPage, tokenPage, trackRecordPage } from './pages.ts'
import { buildRadar, buildRwaDetail, buildSearch, parseDuration, poolTokenOf } from './market.ts'
import { resolvePost } from './post.ts'
import { prepareStamp, relayerStatus, sponsorshipAvailable, stampCluster, submitStamp } from './stamp.ts'
import { seekerIdentity, seekerProfile } from './seeker.ts'
import { base64ToBytes, isSolanaAddress, probeRpc } from './solana.ts'
import { getStore } from './store.ts'
import { buildSwapQuote, buildSwapTransaction } from './swap.ts'
import {
  buildTrackReport,
  isTrackDay,
  meterFetch,
  runTrackRecord,
  trackCard,
  trackCommitmentCanonical,
  trackCommitments,
  trackMethodCanonical,
  trackSamplesCsv,
  trackSamplesIndex,
  trackSamplesJson,
} from './trackrecord.ts'
import type { FetchLike } from './upstream.ts'
import { HttpError, cachedJson, errorJson, json, preflight, readJsonBody } from './util.ts'
import { buildWalletAudit } from './wallet.ts'
import { buildOhlcv, buildXRay, buildXRayExtra, extraCacheControl, isSettled, parseRange } from './xray.ts'

// Not exported: workerd treats every named export of the main module as an entrypoint and refuses one that is not a handler.
const VERSION = '1.1.2'

interface ExecutionContextLike {
  waitUntil(work: Promise<unknown>): void
}

// ── Best-effort per-isolate rate limiting (protects the upstream CoinGecko quota) ──
const buckets = new Map<string, { count: number; resetAt: number }>()

function rateLimit(key: string, limit: number, windowMs: number): number | null {
  const now = Date.now()
  const bucket = buckets.get(key)
  if (!bucket || bucket.resetAt <= now) {
    if (buckets.size > 5000) buckets.clear()
    buckets.set(key, { count: 1, resetAt: now + windowMs })
    return null
  }
  bucket.count++
  return bucket.count > limit ? Math.ceil((bucket.resetAt - now) / 1000) : null
}

/** Distinct tokens each client may X-Ray per minute: rescans are cached, but every new token costs upstream calls. */
const XRAY_MINTS_PER_MINUTE = 20
const xrayMints = new Map<string, { mints: Set<string>; resetAt: number }>()

function xrayBudget(ip: string, mint: string): number | null {
  const now = Date.now()
  let entry = xrayMints.get(ip)
  if (!entry || entry.resetAt <= now) {
    if (xrayMints.size > 5000) xrayMints.clear()
    entry = { mints: new Set(), resetAt: now + 60_000 }
    xrayMints.set(ip, entry)
  }
  if (entry.mints.has(mint)) return null
  if (entry.mints.size >= XRAY_MINTS_PER_MINUTE) return Math.ceil((entry.resetAt - now) / 1000)
  entry.mints.add(mint)
  return null
}

export function resetRateLimitsForTests(): void {
  buckets.clear()
  xrayMints.clear()
}

function clientKey(request: Request): string {
  return request.headers.get('CF-Connecting-IP') ?? request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ?? 'local'
}

function html(body: string, maxAge = 3600, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': maxAge > 0 ? `public, max-age=${maxAge}` : 'no-store', 'X-Content-Type-Options': 'nosniff' },
  })
}

function csv(body: string, filename: string): Response {
  return new Response(body, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'public, max-age=60',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

const TOO_MANY = 'Too many requests from this device. Try again in a moment.'

async function health(ctx: Ctx): Promise<HealthResponse> {
  return {
    status: 'ok',
    service: 'mintlens-api',
    version: VERSION,
    tier: ctx.cg.tier,
    features: {
      analyst: ctx.cg.tier === 'analyst',
      alertsStorage: getStore(ctx.env).kind,
      sponsoredStamps: sessionsConfigured(ctx.env) && (await sponsorshipAvailable(ctx)),
      // Swap quotes are sealed with the session secret, so swaps need it too.
      swap: sessionsConfigured(ctx.env),
      sessions: sessionsConfigured(ctx.env),
      stampCluster: stampCluster(ctx.env),
    },
    attribution: ATTRIBUTION,
    time: new Date().toISOString(),
  }
}

/**
 * Operator diagnostics: which Solana RPC endpoints this deployment can actually reach, and why
 * sponsored stamps are (not) on offer. Reports hosts only, never a full RPC URL, and is cached
 * so that asking often cannot be used to spend the endpoints' request budget.
 */
async function rpcStatus(ctx: Ctx): Promise<unknown> {
  return memo('rpc-status', 30_000, async () => {
    const [mainnet, devnet] = await Promise.all([probeRpc(ctx.env, ctx.fetchFn, 'mainnet'), probeRpc(ctx.env, ctx.fetchFn, 'devnet')])
    return { mainnet, devnet, stampRelayer: await relayerStatus(ctx), time: new Date().toISOString() }
  })
}

const CERT_FINGERPRINT = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/

/**
 * Digital Asset Links statement. The app presents this origin as its Mobile Wallet Adapter
 * identity; with this file a wallet can confirm that the APK asking for authorization was
 * signed by the same people who run the origin, and show it as verified.
 */
export function assetLinks(env: Env): unknown[] {
  const fingerprints = (env.ANDROID_CERT_SHA256 ?? '')
    .split(',')
    .map((value) => value.trim().toUpperCase())
    .filter((value) => CERT_FINGERPRINT.test(value))
  if (fingerprints.length === 0) return []
  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: env.ANDROID_PACKAGE?.trim() || 'com.mintlens.app', sha256_cert_fingerprints: fingerprints },
    },
  ]
}

async function route(request: Request, ctx: Ctx): Promise<Response> {
  const url = new URL(request.url)
  const method = request.method.toUpperCase()
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const seg = path.split('/').filter(Boolean)

  if (method === 'GET' && path === '/') return html(landingPage())
  if (method === 'GET' && path === '/privacy') return html(privacyPage())
  if (method === 'GET' && path === '/terms') return html(termsPage())
  if (method === 'GET' && (path === '/icon.png' || path === '/favicon.ico')) {
    return new Response(base64ToBytes(ICON_PNG_BASE64).buffer as ArrayBuffer, {
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400, s-maxage=86400' },
    })
  }
  if (method === 'GET' && path === '/.well-known/assetlinks.json') {
    // Wallets compare the media type literally: a `; charset=…` suffix or a redirect fails verification.
    return new Response(JSON.stringify(assetLinks(ctx.env)), {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=3600, s-maxage=86400',
        'Access-Control-Allow-Origin': '*',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  }
  if (method === 'GET' && path === '/track-record') {
    // Built from storage rather than static: it counts against the same per-device read limit as the API.
    const wait = rateLimit(`r:${clientKey(request)}`, 180, 60_000)
    if (wait !== null) return errorJson(429, TOO_MANY, 'client_rate_limited', { 'Retry-After': String(wait) })
    const [report, benchmark] = await Promise.all([
      buildTrackReport(ctx),
      buildBenchmarkReport(ctx, { maxWarmDays: 0 }).catch(() => null),
    ])
    return html(trackRecordPage(report, benchmark), 300)
  }
  if (method === 'GET' && seg[0] === 'token' && seg.length === 2) {
    const ip = clientKey(request)
    const wait = rateLimit(`r:${ip}`, 180, 60_000)
    if (wait !== null) return errorJson(429, TOO_MANY, 'client_rate_limited', { 'Retry-After': String(wait) })
    const mint = seg[1]
    if (!isSolanaAddress(mint)) return html(tokenPage(mint, null, 'Not a valid Solana token address.'), 0, 400)
    const budgetWait = xrayBudget(ip, mint)
    if (budgetWait !== null) return errorJson(429, 'Too many different tokens scanned from this device. Try again in a minute.', 'client_rate_limited', { 'Retry-After': String(budgetWait) })
    try {
      const xray = await buildXRay(ctx, mint)
      if (!xray) return html(tokenPage(mint, null, 'No Solana token market data was found at this address.'), 0, 404)
      return html(tokenPage(mint, xray), xray.risk.incomplete ? 0 : 60, 200)
    } catch {
      return html(tokenPage(mint, null, 'Live data is temporarily unavailable. Open in MintLens or try again in a moment.'), 0, 503)
    }
  }
  if (seg[0] !== 'v1') return errorJson(404, 'Not found', 'not_found')

  const ip = clientKey(request)
  const writes = method !== 'GET'
  const retryAfter = rateLimit(`${writes ? 'w' : 'r'}:${ip}`, writes ? 40 : 180, 60_000)
  // This server's own limit, not CoinGecko's: a code of its own so the app does not blame the data provider.
  if (retryAfter !== null) return errorJson(429, TOO_MANY, 'client_rate_limited', { 'Retry-After': String(retryAfter) })

  // ── Public market data (all backed by CoinGecko) ──
  if (method === 'GET') {
    if (path === '/v1/health') return json(await health(ctx), 200, { 'Cache-Control': 'no-store' })
    if (path === '/v1/health/rpc') return json(await rpcStatus(ctx), 200, { 'Cache-Control': 'no-store' })
    if (path === '/v1/track-record') return json(await buildTrackReport(ctx), 200, { 'Cache-Control': 'public, max-age=60' })
    // A few kilobytes for the app's card, from the same report (one build a minute per isolate).
    if (path === '/v1/track-record/card') return json(await trackCard(ctx), 200, { 'Cache-Control': 'public, max-age=60' })
    if (path === '/v1/track-record/benchmark/protocol') {
      const canonical = await benchmarkProtocolCanonical()
      return new Response(canonical.body, {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=300',
          'Access-Control-Allow-Origin': '*',
          'X-Content-Type-Options': 'nosniff',
          'X-Content-SHA256': canonical.sha256,
        },
      })
    }
    if (path === '/v1/track-record/benchmark') {
      const wait = rateLimit(`x:${ip}`, 30, 60_000)
      if (wait !== null) return errorJson(429, TOO_MANY, 'client_rate_limited', { 'Retry-After': String(wait) })
      return json(await buildBenchmarkReport(ctx), 200, { 'Cache-Control': 'public, max-age=60' })
    }
    if (path === '/v1/track-record/method') {
      // Exactly the bytes the method's on-chain hash was taken of.
      const canonical = await trackMethodCanonical()
      return new Response(canonical.body, {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=300',
          'Access-Control-Allow-Origin': '*',
          'X-Content-Type-Options': 'nosniff',
          'X-Content-SHA256': canonical.sha256,
        },
      })
    }
    if (path === '/v1/track-record/samples' || path === '/v1/track-record/samples.csv') {
      // Raw exports read up to a day of stored hours each: a tighter limit of their own.
      const wait = rateLimit(`x:${ip}`, 30, 60_000)
      if (wait !== null) return errorJson(429, TOO_MANY, 'client_rate_limited', { 'Retry-After': String(wait) })
      const day = url.searchParams.get('day')
      if (day !== null && !isTrackDay(day)) return errorJson(400, 'day must be a UTC date, YYYY-MM-DD.', 'invalid_day')
      if (path === '/v1/track-record/samples') {
        return json(day === null ? await trackSamplesIndex(ctx) : await trackSamplesJson(ctx, day), 200, { 'Cache-Control': 'public, max-age=60' })
      }
      if (day === null) return errorJson(400, 'Add ?day=YYYY-MM-DD. The days with data are listed at /v1/track-record/samples.', 'day_required')
      return csv(await trackSamplesCsv(ctx, day), `mintlens-track-record-${day}.csv`)
    }
    if (path === '/v1/track-record/commitments') {
      const wait = rateLimit(`x:${ip}`, 30, 60_000)
      if (wait !== null) return errorJson(429, TOO_MANY, 'client_rate_limited', { 'Retry-After': String(wait) })
      const hour = url.searchParams.get('hour')
      if (hour === null) return json(await trackCommitments(ctx), 200, { 'Cache-Control': 'public, max-age=60' })
      // Exactly the bytes the hour's on-chain hash was taken of: served as stored, never re-serialised.
      const canonical = await trackCommitmentCanonical(ctx, hour)
      return new Response(canonical.body, {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=300',
          'Access-Control-Allow-Origin': '*',
          'X-Content-Type-Options': 'nosniff',
          'X-Content-SHA256': canonical.sha256,
        },
      })
    }

    const isExtra = seg.length === 4 && seg[3] === 'extra'
    if (seg[1] === 'xray' && (seg.length === 3 || isExtra)) {
      const wait = xrayBudget(ip, seg[2])
      if (wait !== null) return errorJson(429, 'Too many different tokens scanned from this device. Try again in a minute.', 'client_rate_limited', { 'Retry-After': String(wait) })
      if (isExtra) {
        const extra = await buildXRayExtra(ctx, seg[2])
        return json(extra, 200, { 'Cache-Control': extraCacheControl(extra) })
      }
      const xray = await buildXRay(ctx, seg[2])
      // A scan with gaps is never kept by clients or caches: the next request should try the missing sources again.
      if (xray?.risk.incomplete) return json(xray, 200, { 'Cache-Control': 'no-store' })
      if (xray) return cachedJson(xray, isSettled(xray) ? 15 : 2)
      // A pool address (what DexScreener-style links share) is not a token: name the token it trades.
      const pool = await poolTokenOf(ctx, seg[2]).catch(() => null)
      const notFound: ApiError = { error: 'No token found at this address', code: 'not_found', ...(pool ? { pool: { mint: pool.mint, symbol: pool.symbol } } : {}) }
      return json(notFound, 404, { 'Cache-Control': 'no-store' })
    }
    if (seg[1] === 'ohlcv' && seg.length === 3) {
      return cachedJson(await buildOhlcv(ctx, seg[2], parseRange(url.searchParams.get('range')), url.searchParams.get('pool')), 20)
    }
    if (path === '/v1/radar') return cachedJson(await buildRadar(ctx, parseDuration(url.searchParams.get('duration'))), 30)
    if (seg[1] === 'rwa' && seg.length === 3) {
      const detail = await buildRwaDetail(ctx, seg[2])
      return detail ? cachedJson(detail, 120) : errorJson(404, 'Unknown tokenized asset', 'not_found')
    }
    if (path === '/v1/search') return cachedJson(await buildSearch(ctx, url.searchParams.get('q') ?? ''), 60)
    if (path === '/v1/resolve-post') {
      const wait = rateLimit(`p:${ip}`, 30, 60_000)
      if (wait !== null) return errorJson(429, TOO_MANY, 'client_rate_limited', { 'Retry-After': String(wait) })
      return cachedJson(await resolvePost(ctx, url.searchParams.get('url')), 300)
    }
    if (seg[1] === 'wallet' && seg.length === 3) return json(await buildWalletAudit(ctx, seg[2]), 200, { 'Cache-Control': 'private, max-age=20' })
    if (seg[1] === 'seeker' && seg.length === 3) {
      // A miss costs up to ~7 mainnet RPC reads: a tighter limit of its own.
      const wait = rateLimit(`s:${ip}`, 30, 60_000)
      if (wait !== null) return errorJson(429, TOO_MANY, 'client_rate_limited', { 'Retry-After': String(wait) })
      return json(await seekerProfile(ctx, seg[2]), 200, { 'Cache-Control': 'private, max-age=300' })
    }
    if (path === '/v1/swap/quote') return json(await buildSwapQuote(ctx, url.searchParams), 200, { 'Cache-Control': 'no-store' })

    // ── Wallet session ──
    if (path === '/v1/auth/nonce') return json(await issueNonce(ctx.env, url.origin), 200, { 'Cache-Control': 'no-store' })
    if (path === '/v1/alerts') return json(await listAlerts(ctx, await requireSession(request, ctx.env)), 200, { 'Cache-Control': 'no-store' })
    if (path === '/v1/alerts/events') {
      return json(await eventsSince(ctx, await requireSession(request, ctx.env), url.searchParams.get('since')), 200, { 'Cache-Control': 'no-store' })
    }
  }

  if (method === 'POST') {
    const noStore = { 'Cache-Control': 'no-store' }
    if (path === '/v1/auth/siws') {
      const session = await verifySignIn(ctx.env, await readJsonBody(request), url.origin)
      // Read the wallet's SGT and .skr name now, so the app's next /v1/seeker call is a cache hit.
      ctx.waitUntil(seekerIdentity(ctx, session.wallet, { refresh: true }).catch(() => undefined))
      return json(session, 200, noStore)
    }
    if (path === '/v1/alerts') return json(await createAlert(ctx, await requireSession(request, ctx.env), await readJsonBody(request)), 201, noStore)
    if (path === '/v1/alerts/check') return json(await checkAlerts(ctx, await requireSession(request, ctx.env)), 200, noStore)
    if (path === '/v1/alerts/test') {
      const wallet = await requireSession(request, ctx.env)
      const body = await readJsonBody(request).catch(() => ({}))
      return json(await sendTestAlert(ctx, wallet, body), 200, noStore)
    }
    if (path === '/v1/swap/build') return json(await buildSwapTransaction(ctx, await readJsonBody(request)), 200, noStore)
    if (path === '/v1/stamp/prepare') return json(await prepareStamp(ctx, await readJsonBody(request)), 200, noStore)
    if (path === '/v1/stamp/submit') return json(await submitStamp(ctx, await readJsonBody(request)), 200, noStore)
  }

  if (seg[1] === 'alerts' && seg.length === 3 && (method === 'PATCH' || method === 'DELETE')) {
    const wallet = await requireSession(request, ctx.env)
    const result = method === 'DELETE' ? await deleteAlert(ctx, wallet, seg[2]) : await updateAlert(ctx, wallet, seg[2], await readJsonBody(request))
    return json(result, 200, { 'Cache-Control': 'no-store' })
  }

  return errorJson(404, 'Not found', 'not_found')
}

export async function handleRequest(request: Request, env: Env, fetchFn?: FetchLike, execution?: ExecutionContextLike): Promise<Response> {
  if (request.method === 'OPTIONS') return preflight()
  // HEAD (link checkers, uptime monitors) is a GET without the body: same route, status and headers,
  // and it counts as a read.
  if (request.method.toUpperCase() === 'HEAD') {
    const res = await handleRequest(new Request(request, { method: 'GET' }), env, fetchFn, execution)
    await res.body?.cancel()
    return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers })
  }
  const ctx = createCtx(env, fetchFn, execution ? (work) => execution.waitUntil(work) : undefined)
  try {
    return await route(request, ctx)
  } catch (error) {
    if (error instanceof HttpError) {
      return errorJson(error.status, error.message, error.code, error.status === 503 ? { 'Retry-After': '30' } : {})
    }
    // Never leak internals (or upstream bodies) to clients.
    console.error('mintlens-api unhandled error:', error instanceof Error ? error.message : 'unknown')
    return errorJson(500, 'Something went wrong on our side', 'internal_error')
  }
}

/**
 * One cron invocation: the watchdog first, then the track record with whatever is left of the invocation's
 * subrequests (the meter counts both). A failure in one never stops the other.
 */
async function runCron(ctx: Ctx, spent: () => number, scheduledTime?: number): Promise<void> {
  await runScheduledChecks(ctx).catch((error) => console.error('mintlens-api watchdog round failed:', error instanceof Error ? error.message : 'unknown'))
  await runTrackRecord(ctx, { spent, scheduledTime }).catch((error) => console.error('mintlens-api track record round failed:', error instanceof Error ? error.message : 'unknown'))
  await warmBenchmarkCache(ctx, spent).catch((error) => console.error('mintlens-api benchmark cache warm failed:', error instanceof Error ? error.message : 'unknown'))
}

export default {
  fetch(request: Request, env: Env, execution: ExecutionContextLike): Promise<Response> {
    return handleRequest(request, env, undefined, execution)
  },
  async scheduled(event: { scheduledTime?: number }, env: Env, execution: ExecutionContextLike): Promise<void> {
    const meter = meterFetch((input, init) => fetch(input, init))
    execution.waitUntil(runCron(createCtx(env, meter.fetch, (work) => execution.waitUntil(work)), meter.spent, event?.scheduledTime))
  },
}
