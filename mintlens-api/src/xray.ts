import {
  ATTRIBUTION,
  type ChartRange,
  type FlowSummary,
  type HolderRow,
  type HoldersSummary,
  type LiquidityEvent,
  type LiquiditySummary,
  type MarketSummary,
  type OhlcvResponse,
  type SecuritySummary,
  type SourceState,
  type SourceStatus,
  type TokenIdentity,
  type TradeRow,
  type TraderRow,
  type XRayExtraResponse,
  type XRayResponse,
} from './contract.ts'
import { memo, recall, remember, type Ctx } from './ctx.ts'
import { LOOKALIKE_METHOD, lookalikeCheck } from './lookalike.ts'
import { isTransientExit, lpExitCheck } from './lp.ts'
import { aggregateFlow, cleanImage, isBaseOf, parsePools, toPoolSummary, type PoolView } from './pools.ts'
import { THIN_LIQUIDITY_USD, scoreRisk, type RiskFacts } from './scoring.ts'
import { sellProbeCheck } from './sell-probe.ts'
import { fetchLargestAccounts, fetchMintOnchain, isSolanaAddress, type LargestAccount, type MintOnchainInfo } from './solana.ts'
import { stateOf, type GetOptions, type UpstreamResult } from './upstream.ts'
import { HttpError, num, round, shortAddress, withDeadline } from './util.ts'

type Json = Record<string, any>

const NET = '/onchain/networks/solana'
const FAILED: UpstreamResult<Json> = { ok: false, state: 'unavailable', status: 0 }
const NOT_TRACKED: UpstreamResult<Json> = { ok: false, state: 'not_tracked', status: 400 }
/** How long a slow-moving optional source may take before its previous answer is used instead. */
const QUICK_ANSWER_MS = 1500
/** How long a DEX is remembered as having no liquidity-event feed before CoinGecko is asked again. */
const NOT_TRACKED_MS = 6 * 3_600_000
/** CoinGecko lists a token's pools one page at a time; a full page means there may be older pools it did not show. */
const POOL_PAGE_SIZE = 20
/** CoinGecko returns the latest this-many liquidity events of a pool. */
const LIQUIDITY_EVENT_PAGE = 50
/**
 * A pool claiming more than this multiple of the token's whole liquidity (and more than the floor) is
 * mispriced: CoinGecko reports billion-dollar reserves for some pools whose other token has a broken price.
 * The floor keeps a pool that has just been drained, whose reserve figure lags behind, recognisable.
 */
const SANE_RESERVE_MULTIPLE = 3
const SANE_RESERVE_FLOOR_USD = 1_000_000
/** Token accounts owned by these hold AMM reserves, not a holder's position. */
const POOL_AUTHORITIES = [
  '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1', // Raydium AMM v4
  'GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL', // Raydium CPMM
]
/** Holder growth on a token younger than this, or from a tiny base, is launch noise rather than a trend. */
const TREND_MIN_AGE_HOURS = 8 * 24
const TREND_MIN_START = 100

function yesNo(value: unknown): boolean | null {
  if (value === true || value === 'yes' || value === 'true') return true
  if (value === false || value === 'no' || value === 'false') return false
  return null
}

function isTransient(result: UpstreamResult<unknown>): boolean {
  return !result.ok && (result.state === 'rate_limited' || result.state === 'unavailable')
}

const volume24h = (pool: PoolView): number => num(pool.attrs.volume_usd?.h24) ?? 0

/** More daily volume than this many times a pool's reserve is churn, not depth. */
const MAX_DAILY_TURNOVER = 4

/**
 * How much a pool counts: its 24h volume, capped at a plausible turnover of its reserve. A huge reserve
 * nobody trades against (a mispriced pool) counts for little, and so does a tiny pool with churned volume.
 */
const poolWeight = (pool: PoolView): number => Math.min(volume24h(pool), MAX_DAILY_TURNOVER * (pool.reserveUsd ?? 0))

/** The token's pools, most relevant first, leaving out pools that claim more liquidity than the token has. */
export function rankPools(pools: PoolView[], tokenReserveUsd: number | null = null): PoolView[] {
  const bound = tokenReserveUsd !== null && tokenReserveUsd > 0 ? Math.max(SANE_RESERVE_MULTIPLE * tokenReserveUsd, SANE_RESERVE_FLOOR_USD) : Infinity
  const sane = pools.filter((p) => (p.reserveUsd ?? 0) <= bound)
  return [...(sane.length > 0 ? sane : pools)].sort((a, b) => poolWeight(b) - poolWeight(a) || (b.reserveUsd ?? 0) - (a.reserveUsd ?? 0))
}

/** The main pool: the most relevant one where the token is the base asset, else the most relevant pool overall. */
export function pickTopPool(pools: PoolView[], mint: string, tokenReserveUsd: number | null = null): PoolView | null {
  const ranked = rankPools(pools, tokenReserveUsd)
  return ranked.find((p) => isBaseOf(p, mint)) ?? ranked[0] ?? null
}

export async function loadPools(ctx: Ctx, mint: string): Promise<{ result: UpstreamResult<Json>; pools: PoolView[] }> {
  const result = await ctx.cg.get<Json>(`${NET}/tokens/${mint}/pools`, {
    ttl: 30,
    query: { include: 'base_token,quote_token,dex', include_gt_community_data: true, page: 1 },
  })
  return { result, pools: result.ok ? parsePools(result.data) : [] }
}

function buildIdentity(mint: string, t: Json | null, i: Json | null, onchain: MintOnchainInfo | null): TokenIdentity {
  const websites: string[] = Array.isArray(i?.websites) ? i.websites.filter((w: unknown): w is string => typeof w === 'string' && /^https?:\/\//.test(w)).slice(0, 3) : []
  const description = typeof i?.description === 'string' && i.description.trim() ? i.description.trim().slice(0, 600) : null
  const coinId = (typeof t?.coingecko_coin_id === 'string' && t.coingecko_coin_id) || (typeof i?.coingecko_coin_id === 'string' && i.coingecko_coin_id) || null
  return {
    address: mint,
    name: String(t?.name ?? i?.name ?? '').trim() || `Token ${shortAddress(mint)}`,
    symbol: String(t?.symbol ?? i?.symbol ?? '').trim() || shortAddress(mint),
    decimals: num(t?.decimals) ?? num(i?.decimals) ?? onchain?.decimals ?? null,
    imageUrl: cleanImage(i?.image_url) ?? cleanImage(t?.image_url),
    coingeckoCoinId: coinId,
    // "Verified" is what the app shows as "Listed on CoinGecko"; GeckoTerminal's own badge is reported apart.
    verified: coinId !== null,
    gtVerified: i?.gt_verified === true,
    description,
    websites,
    twitter: typeof i?.twitter_handle === 'string' && i.twitter_handle ? i.twitter_handle : null,
    telegram: typeof i?.telegram_handle === 'string' && i.telegram_handle ? i.telegram_handle : null,
    discord: typeof i?.discord_url === 'string' && i.discord_url ? i.discord_url : null,
    categories: Array.isArray(i?.categories) ? i.categories.filter((c: unknown): c is string => typeof c === 'string').slice(0, 6) : [],
  }
}

function buildMarket(mint: string, t: Json | null, pools: PoolView[], top: PoolView | null): MarketSummary {
  const change = top && isBaseOf(top, mint) ? (top.attrs.price_change_percentage ?? {}) : {}
  const poolVolume = pools.reduce((sum, p) => sum + volume24h(p), 0)
  const ages = pools.map((p) => p.ageHours).filter((a): a is number => a !== null)
  const topPrice = top ? (isBaseOf(top, mint) ? num(top.attrs.base_token_price_usd) : num(top.attrs.quote_token_price_usd)) : null
  const liquidityUsd = num(t?.total_reserve_in_usd)
  // Brand-new tokens have pools before CoinGecko publishes their own liquidity figure. The pools' reserves, both sides
  // counted, cap that figure: reported as an upper bound, and only from a complete list where every pool has one.
  const reserves = pools.map((p) => p.reserveUsd)
  const ceilingKnown = liquidityUsd === null && pools.length > 0 && pools.length < POOL_PAGE_SIZE && reserves.every((r) => r !== null)
  return {
    priceUsd: num(t?.price_usd) ?? topPrice,
    change: { m5: num(change.m5), h1: num(change.h1), h6: num(change.h6), h24: num(change.h24) },
    fdvUsd: num(t?.fdv_usd) ?? (top && isBaseOf(top, mint) ? num(top.attrs.fdv_usd) : null),
    marketCapUsd: num(t?.market_cap_usd),
    volume24hUsd: num(t?.volume_usd?.h24) ?? (pools.length > 0 ? poolVolume : null),
    // The token's own figure only. A sum of pool reserves counts both sides of every pool, mispriced ones included.
    liquidityUsd,
    ...(ceilingKnown ? { poolReserveUsd: round(reserves.reduce<number>((sum, r) => sum + (r ?? 0), 0), 2) } : {}),
    poolCount: pools.length,
    oldestPoolAgeHours: ages.length > 0 ? Math.max(...ages) : null,
    oldestPoolAgeIsLowerBound: pools.length >= POOL_PAGE_SIZE,
  }
}

/** Sells as a share of trades, counted only with real trading behind it. */
function buildFlow(ranked: PoolView[], mint: string, liquidityUsd: number | null): FlowSummary {
  const active = ranked.slice(0, 10)
  const flow: FlowSummary = {
    m5: aggregateFlow(active, mint, 'm5'),
    h1: aggregateFlow(active, mint, 'h1'),
    h6: aggregateFlow(active, mint, 'h6'),
    h24: aggregateFlow(active, mint, 'h24'),
    sellPressure: null,
    sellPressureWindow: null,
  }
  // Enough volume for the token's size, and enough different sellers that a handful of wallets cannot set it.
  const minVolumeUsd = Math.max(1_000, (liquidityUsd ?? 0) * 0.001)
  const pick = (w: 'h1' | 'h24', min: number) => {
    const f = flow[w]
    if (!f || f.buys + f.sells < min) return false
    if (f.volumeUsd === null || f.volumeUsd < minVolumeUsd || f.sellers < 10) return false
    flow.sellPressure = round(f.sells / (f.buys + f.sells), 3)
    flow.sellPressureWindow = w
    return true
  }
  if (!pick('h1', 20)) pick('h24', 10)
  return flow
}

function buildSecurity(i: Json | null, top: PoolView | null, onchain: MintOnchainInfo | null): SecuritySummary {
  const cgMint = yesNo(i?.mint_authority)
  const cgFreeze = yesNo(i?.freeze_authority)
  const rpcMint = onchain ? onchain.mintAuthority !== null : null
  const rpcFreeze = onchain ? onchain.freezeAuthority !== null : null
  const details = i?.gt_score_details
  const lp = i?.launchpad_details && typeof i.launchpad_details === 'object' ? i.launchpad_details : null
  const graduationPct = lp ? num(lp.graduation_percentage) : null
  let onchainVerified: boolean | null = null
  if (onchain) {
    onchainVerified = (cgMint === null || cgMint === rpcMint) && (cgFreeze === null || cgFreeze === rpcFreeze)
  }
  return {
    gtScore: num(i?.gt_score),
    gtScoreDetails: details
      ? { pool: num(details.pool), transaction: num(details.transaction), creation: num(details.creation), info: num(details.info), holders: num(details.holders) }
      : null,
    // The chain is the source of truth; CoinGecko fills in when the RPC read is unavailable.
    mintAuthority: rpcMint ?? cgMint,
    freezeAuthority: rpcFreeze ?? cgFreeze,
    honeypot: yesNo(i?.is_honeypot),
    onchainVerified,
    tokenProgram: onchain?.program ?? null,
    extensions: onchain?.extensions ?? [],
    developerAddress: typeof i?.developer_address === 'string' && i.developer_address ? i.developer_address : null,
    developerHoldingPct: num(i?.developer_holding_percentage),
    communitySusReports: top ? num(top.attrs.community_sus_report) : null,
    // CoinGecko sends an empty launchpad block for tokens that never had a bonding curve.
    launchpad: lp && (lp.completed === true || graduationPct !== null) ? { graduated: lp.completed === true, graduationPct } : null,
  }
}

/** CoinGecko's top-holder rows, if it has any for the token. */
function holderTable(res: UpstreamResult<Json>): Json[] {
  if (!res.ok) return []
  const rows = res.data?.data?.attributes?.holders
  return Array.isArray(rows) ? rows : []
}

function buildHolders(
  i: Json | null,
  holdersRes: UpstreamResult<Json>,
  chartRes: UpstreamResult<Json>,
  largest: LargestAccount[] | null,
  supplyUi: number | null,
  pools: PoolView[],
  tokenAgeHours: number | null,
): HoldersSummary {
  const h = i?.holders
  const dist = h?.distribution_percentage
  const top10 = num(dist?.top_10)
  const distribution = dist && top10 !== null
    ? { top10, r11to20: num(dist['11_20']) ?? 0, r21to40: num(dist['21_40']) ?? 0, rest: num(dist.rest) ?? 0 }
    : null
  const sumTop10 = (rows: HolderRow[]) => round(rows.slice(0, 10).reduce((s, r) => s + r.percentage, 0), 2)

  let topHolders: HolderRow[] = []
  let topHoldersSource: HoldersSummary['topHoldersSource'] = null
  let tableTop10: number | null = null
  const table = holderTable(holdersRes)
  if (table.length > 0) {
    topHolders = table.slice(0, 20).map((row, idx) => ({
      rank: num(row.rank) ?? idx + 1,
      address: String(row.address ?? ''),
      label: typeof row.label === 'string' && row.label ? row.label : null,
      percentage: num(row.percentage) ?? 0,
      valueUsd: num(row.value),
      realizedPnlUsd: num(row.realized_pnl_usd),
      unrealizedPnlUsd: num(row.unrealized_pnl_usd),
    }))
    topHoldersSource = 'coingecko'
    // A table shorter than ten rows is every holder there is: its sum is the top-10 share.
    tableTop10 = sumTop10(topHolders)
  } else if (largest && supplyUi && supplyUi > 0) {
    // The chain's largest token accounts include the pools' own vaults. Those hold liquidity, not a
    // holder's position, so accounts owned by a listed pool (or an AMM's vault authority) are left out.
    const reserves = new Set([...pools.map((p) => p.address), ...POOL_AUTHORITIES])
    const owned = largest.filter((row) => row.owner === null || !reserves.has(row.owner))
    topHolders = owned.slice(0, 20).map((row, idx) => ({
      rank: idx + 1,
      address: row.owner ?? row.address,
      label: null,
      percentage: round((row.uiAmount / supplyUi) * 100, 4),
      valueUsd: null,
      realizedPnlUsd: null,
      unrealizedPnlUsd: null,
    }))
    if (topHolders.length > 0) {
      topHoldersSource = 'solana-rpc'
      // Without the owners the pool vaults cannot be told apart and the share would be overstated.
      if (largest.every((row) => row.owner !== null)) tableTop10 = sumTop10(topHolders)
    }
  }

  let trend: HoldersSummary['trend'] = []
  if (chartRes.ok) {
    const list: unknown[] = Array.isArray(chartRes.data?.data?.attributes?.token_holders_list) ? chartRes.data.data.attributes.token_holders_list : []
    trend = list
      .map((row) => (Array.isArray(row) ? { t: Math.floor(Date.parse(String(row[0])) / 1000), count: Number(row[1]) } : null))
      .filter((p): p is { t: number; count: number } => p !== null && Number.isFinite(p.t) && Number.isFinite(p.count))
      .sort((a, b) => a.t - b.t)
  }
  const first = trend[0]?.count
  const last = trend[trend.length - 1]?.count
  // A launch going from 3 holders to 3,000 is not a trend worth a percentage.
  const meaningful = trend.length >= 2 && first >= TREND_MIN_START && tokenAgeHours !== null && tokenAgeHours >= TREND_MIN_AGE_HOURS
  const trendChangePct = meaningful ? round(((last - first) / first) * 100, 2) : null

  // A token with a pool has holders: a count of zero means "not indexed yet".
  const count = num(h?.count)
  return {
    count: count !== null && count > 0 ? count : null,
    top10Pct: top10 ?? tableTop10,
    distribution,
    topHolders,
    topHoldersSource,
    trend,
    trendChangePct,
  }
}

function buildLiquidity(res: UpstreamResult<Json>, reserve: number | null, now: number): LiquiditySummary | null {
  if (!res.ok) return null
  const rows: Json[] = Array.isArray(res.data?.data) ? res.data.data : []
  const events: LiquidityEvent[] = []
  let addedUsd = 0
  let removedUsd = 0
  let oldest = now
  for (const row of rows) {
    const a = row?.attributes
    const kind = a?.kind === 'add' || a?.kind === 'remove' ? (a.kind as 'add' | 'remove') : null
    const usd = num(a?.volume_in_usd)
    const at = typeof a?.block_timestamp === 'string' ? a.block_timestamp : null
    if (!kind || usd === null || !at) continue
    const time = Date.parse(at)
    if (Number.isFinite(time)) oldest = Math.min(oldest, time)
    const recent = now - time <= 24 * 3_600_000
    if (recent) {
      if (kind === 'add') addedUsd += usd
      else removedUsd += usd
    }
    events.push({ kind, usd: round(usd, 2), at, wallet: String(a.tx_from_address ?? ''), txHash: String(a.tx_hash ?? '') })
  }
  // CoinGecko returns the latest 50 events. When all of them fall inside the last day, the totals cover
  // only the stretch since the oldest one, and say so.
  const windowHours = rows.length >= LIQUIDITY_EVENT_PAGE ? round(Math.min(24, (now - oldest) / 3_600_000), 1) : 24
  const net = Math.max(0, removedUsd - addedUsd)
  // Net removal as a share of what the pool held before it: the reserve now, plus what left.
  const drainPct = reserve !== null && reserve + net > 0 ? round((net / (reserve + net)) * 100, 2) : null
  return { events: events.slice(0, 20), addedUsd: round(addedUsd, 2), removedUsd: round(removedUsd, 2), drainPct, windowHours }
}

function buildTraders(res: UpstreamResult<Json>): TraderRow[] | null {
  if (!res.ok) return null
  const rows: Json[] = Array.isArray(res.data?.data?.attributes?.traders) ? res.data.data.attributes.traders : []
  return rows.slice(0, 10).map((row) => ({
    address: String(row.address ?? ''),
    label: (typeof row.label === 'string' && row.label) || (typeof row.name === 'string' && row.name) || null,
    realizedPnlUsd: num(row.realized_pnl_usd),
    unrealizedPnlUsd: num(row.unrealized_pnl_usd),
    buyUsd: num(row.total_buy_usd),
    sellUsd: num(row.total_sell_usd),
    buys: num(row.total_buy_count),
    sells: num(row.total_sell_count),
  }))
}

function buildWhaleTrades(res: UpstreamResult<Json>, mint: string): TradeRow[] {
  if (!res.ok) return []
  const rows: Json[] = Array.isArray(res.data?.data) ? res.data.data : []
  const trades: TradeRow[] = []
  for (const row of rows) {
    const a = row?.attributes
    const usd = num(a?.volume_in_usd)
    if (!a || usd === null || typeof a.block_timestamp !== 'string') continue
    // Derive the direction from the token flow so it is always relative to the scanned mint.
    let kind: 'buy' | 'sell'
    if (a.to_token_address === mint) kind = 'buy'
    else if (a.from_token_address === mint) kind = 'sell'
    else kind = a.kind === 'sell' ? 'sell' : 'buy'
    trades.push({ kind, usd: round(usd, 2), at: a.block_timestamp, wallet: String(a.tx_from_address ?? ''), txHash: String(a.tx_hash ?? '') })
  }
  return trades.sort((x, y) => y.usd - x.usd).slice(0, 8)
}

function source(id: SourceStatus['id'], label: string, provider: SourceStatus['provider'], analystOnly: boolean, state: SourceState): SourceStatus {
  return { id, label, provider, analystOnly, state }
}

/**
 * The X-Ray: one call that fans out to every CoinGecko on-chain endpoint that says
 * something about a token's safety, cross-checks the mint account on Solana itself,
 * and reduces it all to a verdict.
 */
/** A scan is worth keeping when its three core sources (token, info, pools) all answered. */
const isComplete = (value: XRayResponse | null): value is XRayResponse => value !== null && value.sources.slice(0, 3).every((s) => s.state === 'ok')

/** False while a source that timed out is still being collected in the background. */
export const isSettled = (xray: XRayResponse): boolean => !xray.sources.some((s) => s.state === 'unavailable')

const RECENT_MS = 120_000
/** A scan with a source still outstanding is repeated this soon, so the next request picks the late answer up. */
const UNSETTLED_MS = 3_000

export async function buildXRay(ctx: Ctx, mint: string): Promise<XRayResponse | null> {
  if (!isSolanaAddress(mint)) throw new HttpError(400, 'Not a valid Solana token address', 'bad_mint')
  const unsettled = recall<XRayResponse>(`xray-unsettled:${mint}`)
  if (unsettled) return unsettled
  const xray = await memo(`xray:${mint}`, 15_000, () => composeXRay(ctx, mint), (value) => isComplete(value) && isSettled(value))
  if (isComplete(xray)) {
    remember(`xray-recent:${mint}`, xray, RECENT_MS - (Date.now() - Date.parse(xray.fetchedAt)))
    if (!isSettled(xray)) remember(`xray-unsettled:${mint}`, xray, UNSETTLED_MS)
  }
  return xray
}

/**
 * The scan the user has just read, if it is at most two minutes old; a fresh one otherwise.
 *
 * Arming a watchdog, stamping a verdict and opening a guarded swap all follow an X-Ray the
 * user is looking at. Acting on that same scan keeps the action instant, spends no extra
 * CoinGecko calls, and records the verdict that was actually on screen.
 */
export async function recentXRay(ctx: Ctx, mint: string): Promise<XRayResponse | null> {
  if (!isSolanaAddress(mint)) throw new HttpError(400, 'Not a valid Solana token address', 'bad_mint')
  return recall<XRayResponse>(`xray-recent:${mint}`) ?? buildXRay(ctx, mint)
}

async function composeXRay(ctx: Ctx, mint: string): Promise<XRayResponse | null> {
  const { cg, env, fetchFn } = ctx
  /**
   * Optional sources never hold the verdict up. One that is slow still finishes in the background (the
   * client keeps every call alive), so its answer is cached for the next scan; meanwhile what it said a
   * few minutes ago is used, if anything. `patienceMs` is how long to wait before settling for that
   * previous answer: short for slow-moving data (holders, top traders), the whole deadline for data
   * where minutes matter (liquidity events).
   */
  const optional = async (path: string, opts: GetOptions, patienceMs = ctx.sourceTimeoutMs): Promise<UpstreamResult<Json>> => {
    const work = cg.get<Json>(path, opts)
    const patience = Math.min(patienceMs, ctx.sourceTimeoutMs)
    const prompt = await withDeadline<UpstreamResult<Json> | null>(work, patience, null)
    if (prompt) return prompt
    const previous = await cg.cached<Json>(path, opts.query)
    if (previous) return { ok: true, data: previous, cached: true, stale: true }
    return patience < ctx.sourceTimeoutMs ? withDeadline(work, ctx.sourceTimeoutMs - patience, FAILED) : FAILED
  }
  /** Chain reads are shared and memoised too: let one that misses its deadline finish instead of orphaning it. */
  const background = <T>(work: Promise<T>): Promise<T> => {
    ctx.waitUntil(work)
    return work
  }
  const now = Date.now()

  const tokenWork = cg.get<Json>(`${NET}/tokens/${mint}`, { ttl: 30 })
  const poolsWork = loadPools(ctx, mint)

  // Pool-level sources need the main pool's address. They start the moment the pool list is in,
  // alongside the slower token-level sources instead of after them.
  const poolLevelWork = Promise.all([tokenWork, poolsWork]).then(async ([tokenAnswer, bundle]) => {
    const attributes: Json | null = tokenAnswer.ok ? (tokenAnswer.data?.data?.attributes ?? null) : null
    const ranked = rankPools(bundle.pools, num(attributes?.total_reserve_in_usd))
    const mainPool = ranked.find((p) => isBaseOf(p, mint)) ?? ranked[0] ?? null
    const marketNow = buildMarket(mint, attributes, bundle.pools, mainPool)
    if (!mainPool) return { top: mainPool, ranked, market: marketNow, liqRes: FAILED, tradesRes: FAILED }
    const whaleFloor = Math.max(100, Math.min(10_000, (marketNow.liquidityUsd ?? 0) * 0.0005))
    // CoinGecko tracks LP adds and removes on some DEXes only (PumpSwap and Meteora DAMM v2 at the time of writing).
    // The list is learned from its answers rather than hardcoded, and a DEX without the feed is not asked again for a while.
    const liquidityFeedKey = `liquidity-feed-missing:${mainPool.dex}`
    // Pools report the price change of their base token only. The main pool already is the most relevant pool where
    // the token is the base whenever there is one, so a quote-side main pool means no pool reports the token's own
    // change (USDC: every pool is X / USDC). CoinGecko's simple token price has its 24h change; shorter windows stay unknown.
    const quoteOnly = !isBaseOf(mainPool, mint)
    const [liqRes, tradesRes, priceRes] = await Promise.all([
      recall<boolean>(liquidityFeedKey)
        ? Promise.resolve(NOT_TRACKED)
        : optional(`${NET}/pools/${mainPool.address}/liquidity_events`, { ttl: 60, analystOnly: true, query: { per_page: LIQUIDITY_EVENT_PAGE } }),
      optional(`${NET}/pools/${mainPool.address}/trades`, { ttl: 30, query: { trade_volume_in_usd_greater_than: Math.round(whaleFloor) } }),
      quoteOnly ? optional(`/onchain/simple/networks/solana/token_price/${mint}`, { ttl: 60, query: { include_24hr_price_change: true } }) : Promise.resolve(null),
    ])
    if (!liqRes.ok && liqRes.state === 'not_tracked') remember(liquidityFeedKey, true, NOT_TRACKED_MS)
    const h24 = priceRes?.ok ? num(priceRes.data?.data?.attributes?.h24_price_change_percentage?.[mint]) : null
    const market = h24 !== null && marketNow.change.h24 === null ? { ...marketNow, change: { ...marketNow.change, h24 } } : marketNow
    return { top: mainPool, ranked, market, liqRes, tradesRes }
  })

  const holdersWork = optional(`${NET}/tokens/${mint}/top_holders`, { ttl: 180, analystOnly: true, query: { holders: 20, include_pnl_details: true } }, QUICK_ANSWER_MS)
  // Without CoinGecko's holder table (Demo plan, a slow answer, or a table it has not built yet) the largest
  // accounts are read from the chain. On a Demo key that starts at once; otherwise it gets what is left of the
  // scan's time budget.
  const largestWork = holdersWork.then((holdersAnswer) =>
    holderTable(holdersAnswer).length > 0
      ? null
      : withDeadline(
          background(memo(`largest:${mint}`, 120_000, () => fetchLargestAccounts(env, fetchFn, mint), (v) => v !== null)),
          Math.max(1500, Math.min(5000, now + ctx.sourceTimeoutMs + 2500 - Date.now())),
          null,
        ),
  )

  const [tokenRes, infoRes, poolBundle, holdersRes, chartRes, tradersRes, onchain, poolLevel, largest] = await Promise.all([
    tokenWork,
    cg.get<Json>(`${NET}/tokens/${mint}/info`, { ttl: 300 }),
    poolsWork,
    holdersWork,
    optional(`${NET}/tokens/${mint}/holders_chart`, { ttl: 900, analystOnly: true, query: { days: 7 } }, QUICK_ANSWER_MS),
    optional(
      `${NET}/tokens/${mint}/top_traders`,
      { ttl: 300, analystOnly: true, query: { traders: 10, sort: 'realized_pnl_usd_desc', include_address_label: true } },
      QUICK_ANSWER_MS,
    ),
    withDeadline(
      background(memo(`mint:${mint}`, 60_000, () => fetchMintOnchain(env, fetchFn, mint), (v) => v !== null)),
      ctx.sourceTimeoutMs,
      null,
    ),
    poolLevelWork,
    largestWork,
  ])

  const poolsRes = poolBundle.result
  const pools = poolBundle.pools

  // Liquidity is the backbone of the verdict. If neither endpoint that reports it answered,
  // say so instead of inventing a "no liquidity" verdict out of a rate limit.
  if (isTransient(tokenRes) && isTransient(poolsRes)) {
    const limited = [tokenRes, poolsRes].some((r) => !r.ok && r.state === 'rate_limited')
    throw new HttpError(503, limited ? 'CoinGecko rate limit reached. Try again in a minute.' : 'CoinGecko data is temporarily unavailable. Try again shortly.', limited ? 'rate_limited' : 'upstream_unavailable')
  }

  const t: Json | null = tokenRes.ok ? (tokenRes.data?.data?.attributes ?? null) : null
  const i: Json | null = infoRes.ok ? (infoRes.data?.data?.attributes ?? null) : null
  if (!t && !i && pools.length === 0 && !onchain) return null

  const { top, ranked, market, liqRes, tradesRes } = poolLevel
  const needRpcHolders = holderTable(holdersRes).length === 0

  const identity = buildIdentity(mint, t, i, onchain)
  const security = buildSecurity(i, top, onchain)
  const decimals = identity.decimals
  const supplyUi = num(t?.normalized_total_supply) ?? (onchain && decimals !== null ? Number(onchain.supplyRaw) / 10 ** decimals : null)
  const holders = buildHolders(i, holdersRes, chartRes, largest, supplyUi, pools, market.oldestPoolAgeHours)
  const flow = buildFlow(ranked, mint, market.liquidityUsd)
  // Pool reserves count both sides of a pool while the token's liquidity counts its own side, so a pool
  // holds up to about twice the token figure. Right after a pull the pool list can still show the old
  // reserve while the token figure has already collapsed: what is left is the smaller reading.
  const reserveNow = top?.reserveUsd == null ? null : market.liquidityUsd === null ? top.reserveUsd : Math.min(top.reserveUsd, 2 * market.liquidityUsd)
  const liquidity = buildLiquidity(liqRes, reserveNow, now)
  const smartMoney = buildTraders(tradersRes)
  const whaleTrades = buildWhaleTrades(tradesRes, mint)
  // "Nobody can sell" is judged on pools where the token itself is what is bought and sold.
  const baseFlow = aggregateFlow(ranked.slice(0, 10).filter((p) => isBaseOf(p, mint)), mint, 'h24')
  const trendDays = holders.trend.length >= 2 ? (holders.trend[holders.trend.length - 1].t - holders.trend[0].t) / 86_400 : null

  /** A source that answered with nothing usable did not cover anything either. */
  const usable = (result: UpstreamResult<Json>, hasData: boolean): SourceState => (result.ok && !hasData ? 'not_found' : stateOf(result))
  const sources: SourceStatus[] = [
    source('token', 'Token price & liquidity', 'coingecko', false, usable(tokenRes, t !== null)),
    source('info', 'Token security info', 'coingecko', false, usable(infoRes, i !== null)),
    source('pools', 'Liquidity pools & order flow', 'coingecko', false, stateOf(poolsRes)),
    source('trades', 'Whale trades', 'coingecko', false, top ? stateOf(tradesRes) : 'skipped'),
    source('top_holders', 'Top holders', 'coingecko', true, usable(holdersRes, holderTable(holdersRes).length > 0)),
    source('holders_chart', 'Holder trend', 'coingecko', true, usable(chartRes, holders.trend.length >= 2)),
    source('top_traders', 'Top traders', 'coingecko', true, usable(tradersRes, (smartMoney?.length ?? 0) > 0)),
    source('liquidity_events', 'Liquidity add / remove events', 'coingecko', true, top ? stateOf(liqRes) : 'skipped'),
    source('onchain_mint', 'Mint account (authorities, Token-2022)', 'solana-rpc', false, onchain ? 'ok' : 'unavailable'),
    source('onchain_holders', 'Largest token accounts', 'solana-rpc', false, !needRpcHolders ? 'skipped' : largest ? 'ok' : 'unavailable'),
  ]
  // Coverage counts the sources that exist for this token: one that was not needed, or that CoinGecko
  // does not publish for this DEX, is not a gap in the scan.
  const counted = sources.filter((s) => s.state !== 'skipped' && s.state !== 'not_tracked')

  const facts: RiskFacts = {
    hasMarket: pools.length > 0 || (market.liquidityUsd ?? 0) > 0,
    liquidityUsd: market.liquidityUsd,
    liquidityCeilingUsd: market.poolReserveUsd ?? null,
    // "No figure anywhere" is only evidence when the token's own figure was actually asked for and answered.
    noPoolReserves: !isTransient(tokenRes) && pools.length > 0 && pools.every((p) => p.reserveUsd === null),
    fdvUsd: market.fdvUsd,
    oldestPoolAgeHours: market.oldestPoolAgeHours,
    poolAgeIsLowerBound: market.oldestPoolAgeIsLowerBound === true,
    gtVerified: identity.gtVerified === true,
    listedOnCoinGecko: identity.coingeckoCoinId !== null,
    gtScore: security.gtScore,
    mintAuthority: security.mintAuthority,
    freezeAuthority: security.freezeAuthority,
    honeypot: security.honeypot,
    authoritySource: onchain ? 'solana-rpc' : 'coingecko',
    holderCount: holders.count,
    top10Pct: holders.top10Pct,
    holderTrendPct: holders.trendChangePct,
    holderTrendDays: trendDays,
    developerHoldingPct: security.developerHoldingPct,
    sellPressure: flow.sellPressure,
    sellPressureWindow: flow.sellPressureWindow,
    buys24h: baseFlow?.buys ?? null,
    sells24h: baseFlow?.sells ?? null,
    buyers24h: baseFlow?.buyers ?? null,
    sellers24h: baseFlow?.sellers ?? null,
    changeH1: market.change.h1,
    changeH24: market.change.h24,
    liquidityDrainPct: liquidity?.drainPct ?? null,
    liquidityDrainWindowHours: liquidity?.windowHours ?? null,
    communitySusReports: security.communitySusReports,
    extensions: security.extensions,
    hasSocials: i ? identity.websites.length > 0 || identity.twitter !== null || identity.telegram !== null : null,
    coverage: { available: counted.filter((s) => s.state === 'ok').length, total: counted.length },
    unavailable: [
      ...(isTransient(tokenRes) ? ['price data'] : []),
      // The token answered but without its liquidity figure, which nothing else may stand in for. A pool-reserve
      // ceiling under the thin line settles the check anyway: it is then not left open.
      ...(!isTransient(tokenRes) && market.liquidityUsd === null && pools.length > 0 && !((market.poolReserveUsd ?? Infinity) < THIN_LIQUIDITY_USD) ? ['token liquidity'] : []),
      ...(isTransient(infoRes) ? ['token security info'] : []),
      ...(isTransient(poolsRes) ? ['pools and order flow'] : []),
    ],
  }

  return {
    mint,
    fetchedAt: new Date(now).toISOString(),
    stale: [tokenRes, infoRes, poolsRes].some((r) => r.ok && r.stale === true),
    tier: cg.tier,
    token: identity,
    market,
    security,
    holders,
    flow,
    // The same order the verdict used, main pool first (the app charts pools[0]); mispriced pools left out.
    pools: (top ? [top, ...ranked.filter((p) => p !== top)] : ranked).slice(0, 8).map((p) => toPoolSummary(p, mint)),
    liquidity,
    smartMoney,
    whaleTrades,
    risk: scoreRisk(facts),
    sources,
    attribution: ATTRIBUTION,
  }
}

const RANGES: Record<ChartRange, { timeframe: 'minute' | 'hour' | 'day'; aggregate: number; limit: number; ttl: number }> = {
  '1H': { timeframe: 'minute', aggregate: 1, limit: 60, ttl: 20 },
  '6H': { timeframe: 'minute', aggregate: 5, limit: 72, ttl: 60 },
  '1D': { timeframe: 'minute', aggregate: 15, limit: 96, ttl: 120 },
  '1W': { timeframe: 'hour', aggregate: 1, limit: 168, ttl: 300 },
  '1M': { timeframe: 'hour', aggregate: 4, limit: 180, ttl: 600 },
}

export function parseRange(value: string | null): ChartRange {
  const upper = (value ?? '1D').toUpperCase()
  return upper in RANGES ? (upper as ChartRange) : '1D'
}

export async function buildOhlcv(ctx: Ctx, mint: string, range: ChartRange, poolHint: string | null): Promise<OhlcvResponse> {
  if (!isSolanaAddress(mint)) throw new HttpError(400, 'Not a valid Solana token address', 'bad_mint')
  let pool = poolHint && isSolanaAddress(poolHint) ? poolHint : null
  if (!pool) {
    const { result, pools } = await loadPools(ctx, mint)
    if (isTransient(result)) {
      throw new HttpError(503, result.ok === false && result.state === 'rate_limited' ? 'CoinGecko rate limit reached. Try again in a minute.' : 'CoinGecko data is temporarily unavailable. Try again shortly.', 'upstream_unavailable')
    }
    pool = pickTopPool(pools, mint)?.address ?? null
  }
  if (!pool) return { mint, range, pool: null, candles: [], attribution: ATTRIBUTION }

  const cfg = RANGES[range]
  const res = await ctx.cg.get<Json>(`${NET}/pools/${pool}/ohlcv/${cfg.timeframe}`, {
    ttl: cfg.ttl,
    query: { aggregate: cfg.aggregate, limit: cfg.limit, currency: 'usd', token: mint },
  })
  if (!res.ok) {
    if (res.state === 'rate_limited') throw new HttpError(503, 'CoinGecko rate limit reached. Try again in a minute.', 'rate_limited')
    // A failed call is not an empty chart: say so, so the app retries instead of drawing nothing.
    if (res.state === 'unavailable') throw new HttpError(503, 'Chart data is temporarily unavailable. Try again shortly.', 'upstream_unavailable')
    return { mint, range, pool, candles: [], attribution: ATTRIBUTION }
  }
  const list: unknown[] = Array.isArray(res.data?.data?.attributes?.ohlcv_list) ? res.data.data.attributes.ohlcv_list : []
  const candles: OhlcvResponse['candles'] = []
  for (const row of list) {
    if (!Array.isArray(row) || row.length < 6) continue
    const values = row.slice(0, 6).map(Number)
    if (values.every((v) => Number.isFinite(v))) candles.push(values as OhlcvResponse['candles'][number])
  }
  candles.sort((a, b) => a[0] - b[0])
  return { mint, range, pool, candles, attribution: ATTRIBUTION }
}

/** How long one extra check may take before it is reported as not checked. */
const EXTRA_CHECK_MS = 9_000
/** The extras are cached per token this long per isolate (each check caches its own reads for longer). */
const EXTRA_CACHE_MS = 60_000

/**
 * Checks shown beside the X-Ray that never change its score or verdict: can the main pool's liquidity be pulled in one
 * transaction, and which other Solana tokens use the same ticker. Served apart from the X-Ray so neither its latency nor
 * the track record's request budget changes. The token and pool reads are the ones the X-Ray has just made, so they
 * are memory-cache hits when the app asks right after a scan.
 */
export async function buildXRayExtra(ctx: Ctx, mint: string): Promise<XRayExtraResponse> {
  if (!isSolanaAddress(mint)) throw new HttpError(400, 'Not a valid Solana token address', 'bad_mint')
  // Kept only when both checks answered: each check caches its own good reads, so a retry redoes only the missing one.
  return memo(`xray-extra:${mint}`, EXTRA_CACHE_MS, () => composeExtra(ctx, mint), (v) => v.exit.status !== 'not_checked' && v.lookalikes.status !== 'not_checked' && !isTransientExit(v.exit))
}

/** The route's Cache-Control: a response with a check that did not answer is not cached anywhere. */
export function extraCacheControl(extra: XRayExtraResponse): string {
  return extra.exit.status === 'not_checked' || isTransientExit(extra.exit) || extra.lookalikes.status === 'not_checked' ? 'no-store' : 'public, max-age=60'
}

async function composeExtra(ctx: Ctx, mint: string): Promise<XRayExtraResponse> {
  const [tokenRes, infoRes, bundle] = await Promise.all([
    ctx.cg.get<Json>(`${NET}/tokens/${mint}`, { ttl: 30 }),
    ctx.cg.get<Json>(`${NET}/tokens/${mint}/info`, { ttl: 300 }),
    loadPools(ctx, mint),
  ])
  const t: Json | null = tokenRes.ok ? (tokenRes.data?.data?.attributes ?? null) : null
  const i: Json | null = infoRes.ok ? (infoRes.data?.data?.attributes ?? null) : null
  if (isTransient(tokenRes) && isTransient(bundle.result)) {
    const limited = [tokenRes, bundle.result].some((r) => !r.ok && r.state === 'rate_limited')
    throw new HttpError(503, limited ? 'CoinGecko rate limit reached. Try again in a minute.' : 'CoinGecko data is temporarily unavailable. Try again shortly.', limited ? 'rate_limited' : 'upstream_unavailable')
  }
  // The same main pool the X-Ray scores and charts.
  const top = pickTopPool(bundle.pools, mint, num(t?.total_reserve_in_usd))
  const identity = buildIdentity(mint, t, i, null)
  const ages = bundle.pools.map((p) => p.ageHours).filter((a): a is number => a !== null)
  const notChecked = <T extends { status: string; summary: string }>(fallback: T): T => ({ ...fallback, status: 'not_checked', summary: 'Not checked: the check timed out.' })
  const exitFallback = notChecked({ status: 'not_checked' as const, summary: '', pool: top ? { address: top.address, dex: top.dex, liquidityUsd: top.reserveUsd } : null, creator: null, creatorLpPct: null, lockedPct: null, evidence: [] })
  const poolsFailed = !bundle.result.ok && bundle.result.state !== 'not_found'
  const tickerUnread = t === null && i === null
  const tokenAbsent = !tokenRes.ok && tokenRes.state === 'not_found' && !infoRes.ok && infoRes.state === 'not_found'
  const topPrice = top ? (isBaseOf(top, mint) ? num(top.attrs.base_token_price_usd) : num(top.attrs.quote_token_price_usd)) : null
  const priceUsd = num(t?.price_usd) ?? topPrice
  const liquidityUsd = num(t?.total_reserve_in_usd)
  const [exit, lookalikes, sellProbe] = await Promise.all([
    poolsFailed
      ? Promise.resolve({ ...exitFallback, summary: "Not checked: CoinGecko's pool list did not answer." })
      : withDeadline(lpExitCheck(ctx, mint, top), EXTRA_CHECK_MS, exitFallback),
    tickerUnread
      ? Promise.resolve({ status: 'not_checked' as const, summary: tokenAbsent ? 'Not checked: CoinGecko has no token record for this mint.' : "Not checked: CoinGecko's token record did not answer.", symbol: identity.symbol, count: 0, rank: null, leader: null, ranked: [], method: LOOKALIKE_METHOD })
      : withDeadline(
      lookalikeCheck(ctx, {
        mint,
        symbol: identity.symbol,
        name: identity.name,
        liquidityUsd: liquidityUsd === null ? null : round(liquidityUsd, 2),
        ageHours: ages.length > 0 ? round(Math.max(...ages), 1) : null,
        gtScore: num(i?.gt_score) === null ? null : round(num(i?.gt_score) as number, 1),
        listed: identity.coingeckoCoinId !== null,
      }),
      EXTRA_CHECK_MS,
      notChecked({ status: 'not_checked' as const, summary: '', symbol: identity.symbol, count: 0, rank: null, leader: null, ranked: [], method: LOOKALIKE_METHOD }),
    ),
    withDeadline(
      sellProbeCheck(ctx, {
        mint,
        symbol: identity.symbol,
        priceUsd,
        decimals: identity.decimals,
        liquidityUsd,
      }),
      EXTRA_CHECK_MS,
      notChecked({ status: 'not_checked' as const, summary: '', probeUsd: null, outUsd: null, priceImpactPct: null, lossPct: null, route: [] }),
    ),
  ])
  return { mint, fetchedAt: new Date().toISOString(), scored: false, exit, lookalikes, sellProbe, attribution: ATTRIBUTION }
}
