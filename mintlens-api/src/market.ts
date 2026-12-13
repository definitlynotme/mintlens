import {
  ATTRIBUTION,
  type PoolCard,
  type RadarResponse,
  type RwaCard,
  type RwaDetailResponse,
  type RwaSolanaToken,
  type RwaVenue,
  type SearchAddressMatch,
  type SearchHit,
  type SearchResponse,
  type SkrSpotlight,
} from './contract.ts'
import type { Ctx } from './ctx.ts'
import { cleanImage, dedupeByToken, parsePools, toPoolCard, type PoolView } from './pools.ts'
import { SKR_MINT, USDC_MINT, WRAPPED_SOL_MINT, isSolanaAddress } from './solana.ts'
import { stateOf, type UpstreamResult } from './upstream.ts'
import { HttpError, num, round, shortAddress, withDeadline } from './util.ts'

type Json = Record<string, any>

const NET = '/onchain/networks/solana'
const INCLUDE = 'base_token,quote_token,dex'
const FAILED: UpstreamResult<Json> = { ok: false, state: 'unavailable', status: 0 }

export type RadarDuration = RadarResponse['duration']

export function parseDuration(value: string | null): RadarDuration {
  return value === '5m' || value === '1h' || value === '6h' || value === '24h' ? value : '1h'
}

/** The Radar's cards for one pool list: one card per token, deepest pool kept, upstream order. */
export function cardsOf(result: UpstreamResult<Json>, limit: number): PoolCard[] {
  if (!result.ok) return []
  const cards = parsePools(result.data)
    .map(toPoolCard)
    .filter((c): c is PoolCard => c !== null)
  return dedupeByToken(cards).slice(0, limit)
}

/** The Radar's "Trending" list. The track record asks the same way, so both share one cached answer. */
export function loadTrendingPools(ctx: Ctx, duration: RadarDuration): Promise<UpstreamResult<Json>> {
  return ctx.cg.get<Json>(`${NET}/trending_pools`, { ttl: 60, query: { include: INCLUDE, duration, page: 1 } })
}

/** The Radar's "Just launched" list, shared with the track record the same way. */
export function loadNewPools(ctx: Ctx): Promise<UpstreamResult<Json>> {
  return ctx.cg.get<Json>(`${NET}/new_pools`, { ttl: 30, query: { include: INCLUDE, page: 1 } })
}

function downsample(points: unknown, target: number): number[] {
  if (!Array.isArray(points)) return []
  const clean = points.map(Number).filter((n) => Number.isFinite(n))
  if (clean.length <= target) return clean.map((n) => round(n, 4))
  const out: number[] = []
  const step = (clean.length - 1) / (target - 1)
  for (let k = 0; k < target; k++) out.push(round(clean[Math.round(k * step)], 4))
  return out
}

function assetType(value: unknown): RwaCard['assetType'] {
  return value === 'commodity' || value === 'etf' ? value : 'stock'
}

function imageOf(value: unknown): string | null {
  if (typeof value === 'string') return cleanImage(value)
  if (value && typeof value === 'object') {
    const v = value as Json
    return cleanImage(v.small) ?? cleanImage(v.large) ?? cleanImage(v.thumb)
  }
  return null
}

function toRwaCard(row: Json): RwaCard | null {
  if (typeof row?.id !== 'string') return null
  const m = row.tokenized_market_data ?? {}
  return {
    id: row.id,
    symbol: String(row.symbol ?? '').toUpperCase(),
    name: String(row.name ?? row.id),
    assetType: assetType(row.asset_type),
    imageUrl: imageOf(row.image),
    priceUsd: num(m.current_price),
    change24hPct: num(m.price_change_percentage_24h),
    change7dPct: num(m.price_change_percentage_7d_in_currency),
    marketCapUsd: num(m.market_cap),
    volume24hUsd: num(m.total_volume),
    sparkline: downsample(m.sparkline_in_7d?.price, 42),
  }
}

async function loadRwaMarkets(ctx: Ctx): Promise<UpstreamResult<Json>> {
  return ctx.cg.get<Json>('/rwas/markets', {
    ttl: 300,
    query: { asset_type: 'stock', per_page: 40, sparkline: true, price_change_percentage: '7d' },
  })
}

async function loadSkrSpotlight(ctx: Ctx): Promise<SkrSpotlight | null> {
  const [tokenRes, infoRes] = await Promise.all([
    ctx.cg.get<Json>(`${NET}/tokens/${SKR_MINT}`, { ttl: 60, query: { include: 'top_pools' } }),
    withDeadline(ctx.cg.get<Json>(`${NET}/tokens/${SKR_MINT}/info`, { ttl: 600 }), ctx.sourceTimeoutMs, FAILED),
  ])
  if (!tokenRes.ok) return null
  const t: Json = tokenRes.data?.data?.attributes ?? {}
  const i: Json = infoRes.ok ? (infoRes.data?.data?.attributes ?? {}) : {}
  const pools: Json[] = Array.isArray(tokenRes.data?.included) ? tokenRes.data.included.filter((x: Json) => x?.type === 'pool') : []
  const deepest = pools.sort((a, b) => (num(b.attributes?.reserve_in_usd) ?? 0) - (num(a.attributes?.reserve_in_usd) ?? 0))[0]
  return {
    mint: SKR_MINT,
    name: String(t.name ?? 'Seeker'),
    symbol: String(t.symbol ?? 'SKR'),
    imageUrl: cleanImage(t.image_url),
    priceUsd: num(t.price_usd),
    change24hPct: num(deepest?.attributes?.price_change_percentage?.h24),
    liquidityUsd: num(t.total_reserve_in_usd),
    volume24hUsd: num(t.volume_usd?.h24),
    marketCapUsd: num(t.market_cap_usd) ?? num(t.fdv_usd),
    gtScore: num(i.gt_score),
    holders: num(i.holders?.count),
  }
}

export async function buildRadar(ctx: Ctx, duration: RadarDuration): Promise<RadarResponse> {
  const { cg } = ctx
  const optional = (work: Promise<UpstreamResult<Json>>) => withDeadline(work, ctx.sourceTimeoutMs, FAILED)
  const [trendingRes, freshRes, vettedRes, stocksRes, skr] = await Promise.all([
    loadTrendingPools(ctx, duration),
    optional(loadNewPools(ctx)),
    optional(
      cg.get<Json>('/onchain/pools/megafilter', {
        ttl: 120,
        analystOnly: true,
        // CoinGecko's `no_honeypot` check is not run on Solana: asking for it returns nothing at all.
        // A pool's reserve counts both sides, so $200K is about $100K on the token's own side: the line under which
        // the X-Ray holds back "low risk" for modest liquidity. A vetted pick should not open on a Caution for that.
        query: { networks: 'solana', include: INCLUDE, sort: 'h6_trending', checks: 'good_gt_score,on_coingecko,has_social', reserve_in_usd_min: 200_000, page: 1 },
      }),
    ),
    optional(loadRwaMarkets(ctx)),
    withDeadline(loadSkrSpotlight(ctx), ctx.sourceTimeoutMs, null),
  ])

  // Without either pool list the radar has nothing to show: a retryable error beats two empty lists.
  if (!trendingRes.ok && !freshRes.ok) {
    const limited = [trendingRes, freshRes].some((r) => !r.ok && r.state === 'rate_limited')
    throw new HttpError(503, limited ? 'CoinGecko rate limit reached. Try again in a minute.' : 'CoinGecko data is temporarily unavailable. Try again shortly.', limited ? 'rate_limited' : 'upstream_unavailable')
  }

  const stocks: RwaCard[] = stocksRes.ok && Array.isArray(stocksRes.data) ? (stocksRes.data as Json[]).map(toRwaCard).filter((c): c is RwaCard => c !== null).slice(0, 24) : []

  return {
    fetchedAt: new Date().toISOString(),
    tier: cg.tier,
    duration,
    trending: cardsOf(trendingRes, 20),
    fresh: cardsOf(freshRes, 20),
    vetted: vettedRes.ok ? cardsOf(vettedRes, 20) : null,
    vettedState: stateOf(vettedRes),
    skr,
    stocks,
    attribution: ATTRIBUTION,
  }
}

const CHAIN_LABELS: Record<string, string> = {
  ethereum: 'Ethereum',
  'binance-smart-chain': 'BNB Chain',
  base: 'Base',
  'arbitrum-one': 'Arbitrum',
  'polygon-pos': 'Polygon',
  tron: 'Tron',
  avalanche: 'Avalanche',
  'optimistic-ethereum': 'Optimism',
  sui: 'Sui',
  aptos: 'Aptos',
  hyperevm: 'HyperEVM',
  ink: 'Ink',
  mantle: 'Mantle',
}

function chainLabel(id: string): string {
  return CHAIN_LABELS[id] ?? id.split('-').map((p) => p[0]?.toUpperCase() + p.slice(1)).join(' ')
}

export async function buildRwaDetail(ctx: Ctx, id: string): Promise<RwaDetailResponse | null> {
  if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(id)) throw new HttpError(400, 'Invalid asset id', 'bad_id')
  const { cg } = ctx
  const [detailRes, tickersRes] = await Promise.all([
    cg.get<Json>(`/rwas/${id}`, { ttl: 300, query: { sparkline: true, tokens: true, tokenized_market_data: true, perps_market_data: true } }),
    withDeadline(cg.get<Json>(`/rwas/${id}/tickers`, { ttl: 300, analystOnly: true, query: { depth: true, dex_pair_format: 'symbol', order: 'volume_desc' } }), ctx.sourceTimeoutMs, FAILED),
  ])
  if (!detailRes.ok) {
    if (detailRes.state === 'not_found') return null
    throw new HttpError(503, detailRes.state === 'rate_limited' ? 'CoinGecko rate limit reached. Try again in a minute.' : 'CoinGecko data is temporarily unavailable. Try again shortly.', detailRes.state === 'rate_limited' ? 'rate_limited' : 'upstream_unavailable')
  }
  const d: Json = detailRes.data
  const m: Json = d.tokenized_market_data ?? {}
  const referencePrice = num(m.current_price)

  const tokens: Json[] = Array.isArray(d.tokens) ? d.tokens : []
  const solanaRefs: Array<{ mint: string; symbol: string; name: string; issuer: string | null }> = []
  const otherChains: RwaDetailResponse['otherChains'] = []
  for (const token of tokens) {
    const platforms: Json = token?.platforms && typeof token.platforms === 'object' ? token.platforms : {}
    const issuer = typeof token?.issuer_details?.name === 'string' ? token.issuer_details.name : null
    const symbol = String(token?.symbol ?? '').toUpperCase()
    for (const [chain, address] of Object.entries(platforms)) {
      if (chain === 'solana' && isSolanaAddress(address)) {
        solanaRefs.push({ mint: address, symbol, name: String(token?.name ?? symbol), issuer })
      } else if (chain !== 'solana' && otherChains.length < 12) {
        otherChains.push({ chain: chainLabel(chain), symbol, issuer })
      }
    }
  }

  let solanaTokens: RwaSolanaToken[] = solanaRefs.slice(0, 10).map((ref) => ({ ...ref, priceUsd: null, premiumPct: null, liquidityUsd: null, volume24hUsd: null }))
  if (solanaTokens.length > 0) {
    const multi = await withDeadline(
      cg.get<Json>(`${NET}/tokens/multi/${solanaTokens.map((t) => t.mint).join(',')}`, { ttl: 60 }),
      ctx.sourceTimeoutMs,
      FAILED,
    )
    if (multi.ok && Array.isArray(multi.data?.data)) {
      const byMint = new Map<string, Json>()
      for (const row of multi.data.data as Json[]) if (row?.attributes?.address) byMint.set(String(row.attributes.address), row.attributes)
      solanaTokens = solanaTokens.map((token) => {
        const a = byMint.get(token.mint)
        const price = num(a?.price_usd)
        return {
          ...token,
          priceUsd: price,
          premiumPct: price !== null && referencePrice !== null && referencePrice > 0 ? round(((price - referencePrice) / referencePrice) * 100, 2) : null,
          liquidityUsd: num(a?.total_reserve_in_usd),
          volume24hUsd: num(a?.volume_usd?.h24),
        }
      })
    }
    solanaTokens.sort((a, b) => (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1))
  }

  let venues: RwaVenue[] | null = null
  if (tickersRes.ok && Array.isArray(tickersRes.data?.tickers)) {
    venues = (tickersRes.data.tickers as Json[]).slice(0, 12).map((ticker) => {
      const base = String(ticker.base ?? '')
      const target = String(ticker.target ?? '')
      const isDex = /dex|swap|orca|raydium|meteora|uniswap|jupiter|curve|pancake/i.test(String(ticker.market?.identifier ?? '')) || base.length > 20
      const pretty = (s: string) => (s.length > 20 ? shortAddress(s) : s)
      return {
        market: String(ticker.market?.name ?? 'Unknown venue'),
        pair: `${pretty(base)}/${pretty(target)}`,
        priceUsd: num(ticker.converted_last?.usd),
        volumeUsd: num(ticker.converted_volume?.usd),
        spreadPct: num(ticker.bid_ask_spread_percentage),
        depthUpUsd: num(ticker.cost_to_move_up_usd),
        depthDownUsd: num(ticker.cost_to_move_down_usd),
        isDex,
        tradeUrl: typeof ticker.trade_url === 'string' && /^https:\/\//.test(ticker.trade_url) ? ticker.trade_url : null,
      }
    })
  }

  return {
    id: String(d.id ?? id),
    symbol: String(d.symbol ?? '').toUpperCase(),
    name: String(d.name ?? id),
    assetType: assetType(d.asset_type),
    imageUrl: imageOf(d.image),
    priceUsd: referencePrice,
    change24hPct: num(m.price_change_percentage_24h),
    marketCapUsd: num(m.market_cap),
    volume24hUsd: num(m.total_volume),
    perpsVolume24hUsd: num(d.perps_market_data?.volume_24h),
    perpsOpenInterestUsd: num(d.perps_market_data?.open_interest_24h),
    sparkline: downsample(m.sparkline_in_7d?.price, 60),
    solanaTokens,
    otherChains,
    venues,
    venuesState: stateOf(tickersRes),
    tier: cg.tier,
    attribution: ATTRIBUTION,
  }
}

function hitOf(pool: PoolView, useQuote: boolean): SearchHit | null {
  const ref = useQuote ? pool.quote : pool.base
  const mint = useQuote ? pool.quoteAddress : pool.baseAddress
  if (!mint) return null
  const verified = ref?.coingeckoCoinId != null
  return {
    mint,
    symbol: ref?.symbol ?? '???',
    name: ref?.name ?? 'Unknown token',
    imageUrl: ref?.imageUrl ?? null,
    priceUsd: useQuote ? num(pool.attrs.quote_token_price_usd) : num(pool.attrs.base_token_price_usd),
    // One pool's reserve is not a token's liquidity; for an unlisted token it is often the only big number
    // a copycat has, so it is not shown at all.
    liquidityUsd: verified ? pool.reserveUsd : null,
    volume24hUsd: num(pool.attrs.volume_usd?.h24),
    change24hPct: useQuote ? null : num(pool.attrs.price_change_percentage?.h24),
    topPool: pool.address,
    dex: pool.dex,
    verified,
  }
}

/** Quote currencies: a pool address opens the token traded against them, unless both sides are one. */
const QUOTE_MINTS = new Set([
  WRAPPED_SOL_MINT,
  USDC_MINT,
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', // PYUSD
  'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', // JitoSOL
  'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So', // mSOL
])

/** The side of a pool someone sharing it means: not the quote currency, unless both sides are one (then the base). */
function opensQuoteSide(pool: PoolView): boolean {
  return QUOTE_MINTS.has(pool.baseAddress ?? '') && !QUOTE_MINTS.has(pool.quoteAddress ?? '')
}

/**
 * Resolves a pool address (what DexScreener-style links share) to the token it trades, so a pasted pool
 * still leads to a scan. Null when the address is not a Solana pool CoinGecko knows.
 */
export async function poolTokenOf(ctx: Ctx, address: string): Promise<SearchHit | null> {
  if (!isSolanaAddress(address)) return null
  const res = await ctx.cg.get<Json>(`${NET}/pools/${address}`, { ttl: 300, query: { include: INCLUDE } })
  if (!res.ok || !res.data?.data || typeof res.data.data !== 'object') return null
  const pool = parsePools({ data: [res.data.data], included: res.data.included })[0]
  return pool && pool.address === address ? hitOf(pool, opensQuoteSide(pool)) : null
}

/** A pool's 24h volume, capped at a plausible turnover of its reserve (as the X-Ray ranks pools). */
function hitWeight(pool: PoolView): number {
  return Math.min(num(pool.attrs.volume_usd?.h24) ?? 0, 4 * (pool.reserveUsd ?? 0))
}

/** Address-shaped, in any case. Base58 has no 0, O, I or l, but a lowercased link can hold an l. */
const ADDRESS_SHAPE = /^[1-9A-Za-z]{32,44}$/

/**
 * A token or pool address, matched exactly first, then ignoring case: share links from some sites (DexScreener)
 * lowercase the address, and CoinGecko's search ignores case, so the real one is in the results. A string that
 * resolves to nothing is echoed back only when it looks like a real pasted address (valid and mixed case).
 */
async function addressSearch(ctx: Ctx, query: string, pools: PoolView[]): Promise<SearchResponse> {
  const answer = (hit: SearchHit, addressMatch: SearchAddressMatch): SearchResponse => ({ query, hits: [hit], addressMatch, attribution: ATTRIBUTION })
  const lower = query.toLowerCase()
  for (const exact of [true, false]) {
    const same = (address: string | null | undefined) => !!address && (exact ? address === query : address.toLowerCase() === lower)
    // A token mint: that token, from its busiest pool in the results, whichever side of it the token is on.
    const holding = pools.filter((pool) => same(pool.baseAddress) || same(pool.quoteAddress))
    if (holding.length > 0) {
      const pool = holding.reduce((a, b) => (hitWeight(b) > hitWeight(a) ? b : a))
      const hit = hitOf(pool, !same(pool.baseAddress))
      if (hit) return answer(hit, { kind: 'token', mint: hit.mint })
    }
    // A pool address: the token that pool trades.
    const pool = pools.find((p) => same(p.address))
    const hit = pool ? hitOf(pool, opensQuoteSide(pool)) : null
    if (pool && hit) return answer(hit, { kind: 'pool', mint: hit.mint, pool: pool.address })
  }
  if (!isSolanaAddress(query)) return { query, hits: [], attribution: ATTRIBUTION }
  // Search does not always index pool addresses: look the address up as a pool before giving up.
  const viaPool = await poolTokenOf(ctx, query).catch(() => null)
  if (viaPool) return answer(viaPool, { kind: 'pool', mint: viaPool.mint, pool: viaPool.topPool })
  // A valid address CoinGecko does not know yet: the X-Ray can still try it. An all-lowercase (or all-uppercase)
  // string is a mangled link, and scanning it would only show "no data".
  if (!/[a-z]/.test(query) || !/[A-Z]/.test(query)) return { query, hits: [], attribution: ATTRIBUTION }
  const pasted: SearchHit = { mint: query, symbol: shortAddress(query), name: 'Token address', imageUrl: null, priceUsd: null, liquidityUsd: null, volume24hUsd: null, change24hPct: null, topPool: '', dex: '', verified: false }
  return { query, hits: [pasted], attribution: ATTRIBUTION }
}

/**
 * A ticker as people type it and as copycats decorate it: no cashtag `$`, punctuation or spaces, any case. Letters
 * and digits of every script are kept, and a symbol made only of other characters (emoji) is compared as it is.
 */
export function tickerKey(text: string): string {
  const lower = text.trim().toLowerCase()
  return lower.replace(/[^\p{L}\p{N}]+/gu, '') || lower
}

/** 2: the ticker or the name is the query; 1: one of them starts with it; 0: the pool only matched loosely. */
function tickerMatch(hit: SearchHit, needle: string): number {
  const symbol = tickerKey(hit.symbol)
  const name = tickerKey(hit.name)
  if (symbol === needle || name === needle) return 2
  return symbol.startsWith(needle) || name.startsWith(needle) ? 1 : 0
}

export async function buildSearch(ctx: Ctx, rawQuery: string): Promise<SearchResponse> {
  const query = rawQuery.trim().slice(0, 80)
  if (query.length < 2) throw new HttpError(400, 'Search needs at least 2 characters', 'bad_query')

  // The cashtag is not searched for: GeckoTerminal can take close to a minute on "$BONK" while "BONK" answers at
  // once, and the bare ticker still finds tokens whose symbol itself starts with "$" ("$WIF").
  const bare = query.replace(/^\$+/, '').trim()
  const upstreamQuery = bare.length >= 2 ? bare : query
  const res = await ctx.cg.get<Json>('/onchain/search/pools', { ttl: 60, query: { query: upstreamQuery, network: 'solana', include: INCLUDE, page: 1 } })
  // An empty list is an answer; a failed call is not. Say so instead of showing "no results".
  if (!res.ok && res.state === 'rate_limited') throw new HttpError(503, 'CoinGecko rate limit reached. Try again in a minute.', 'rate_limited')
  if (!res.ok && res.state === 'unavailable') throw new HttpError(503, 'Search is temporarily unavailable. Try again shortly.', 'upstream_unavailable')

  const pools = res.ok ? parsePools(res.data) : []
  if (ADDRESS_SHAPE.test(query)) return addressSearch(ctx, query, pools)
  // One hit per token, taken from its busiest pool in the results.
  const best = new Map<string, { hit: SearchHit; weight: number }>()
  const order: string[] = []
  const consider = (pool: PoolView, useQuote: boolean) => {
    const hit = hitOf(pool, useQuote)
    if (!hit) return
    const weight = hitWeight(pool)
    const prev = best.get(hit.mint)
    if (!prev) {
      best.set(hit.mint, { hit, weight })
      order.push(hit.mint)
    } else if (weight > prev.weight) {
      best.set(hit.mint, { hit, weight })
    }
  }
  const needle = tickerKey(query)
  for (const pool of pools) {
    consider(pool, false)
    // "SOL", "USDC" and friends mostly appear as the quote side.
    const q = pool.quote
    if (q && (tickerKey(q.symbol) === needle || tickerKey(q.name) === needle)) consider(pool, true)
  }

  // Copycats reuse the ticker and often outbid the real token on reported liquidity. A CoinGecko listing
  // is what tells them apart, so listed tokens come first, then the closest ticker match, then volume.
  // Tickers are compared bare, so "$WIF" (dogwifhat) is as exact a match for "wif" as a copycat's "Wif".
  const hits = order
    .map((mint) => {
      const { hit } = best.get(mint) as { hit: SearchHit }
      return { hit, match: tickerMatch(hit, needle) }
    })
    .sort((a, b) => Number(b.hit.verified) - Number(a.hit.verified) || b.match - a.match || (b.hit.volume24hUsd ?? 0) - (a.hit.volume24hUsd ?? 0))
    .map(({ hit }) => hit)
  return { query, hits: hits.slice(0, 20), attribution: ATTRIBUTION }
}
