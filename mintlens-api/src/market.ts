import {
  ATTRIBUTION,
  type PoolCard,
  type RadarResponse,
  type RwaCard,
  type RwaDetailResponse,
  type RwaSolanaToken,
  type RwaVenue,
  type SearchHit,
  type SearchResponse,
  type SkrSpotlight,
} from './contract.ts'
import type { Ctx } from './ctx.ts'
import { cleanImage, dedupeByToken, parsePools, toPoolCard, type PoolView } from './pools.ts'
import { SKR_MINT, isSolanaAddress } from './solana.ts'
import type { UpstreamResult } from './upstream.ts'
import { HttpError, num, round, shortAddress, withDeadline } from './util.ts'

type Json = Record<string, any>

const NET = '/onchain/networks/solana'
const INCLUDE = 'base_token,quote_token,dex'
const FAILED: UpstreamResult<Json> = { ok: false, state: 'unavailable', status: 0 }

export type RadarDuration = RadarResponse['duration']

export function parseDuration(value: string | null): RadarDuration {
  return value === '5m' || value === '1h' || value === '6h' || value === '24h' ? value : '1h'
}

function cardsOf(result: UpstreamResult<Json>, limit: number): PoolCard[] {
  if (!result.ok) return []
  const cards = parsePools(result.data)
    .map(toPoolCard)
    .filter((c): c is PoolCard => c !== null)
  return dedupeByToken(cards).slice(0, limit)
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
    cg.get<Json>(`${NET}/trending_pools`, { ttl: 60, query: { include: INCLUDE, duration, page: 1 } }),
    optional(cg.get<Json>(`${NET}/new_pools`, { ttl: 30, query: { include: INCLUDE, page: 1 } })),
    optional(
      cg.get<Json>('/onchain/pools/megafilter', {
        ttl: 120,
        analystOnly: true,
        // CoinGecko's `no_honeypot` check is not run on Solana: asking for it returns nothing at all.
        query: { networks: 'solana', include: INCLUDE, sort: 'h6_trending', checks: 'good_gt_score,on_coingecko,has_social', reserve_in_usd_min: 50_000, page: 1 },
      }),
    ),
    optional(loadRwaMarkets(ctx)),
    withDeadline(loadSkrSpotlight(ctx), ctx.sourceTimeoutMs, null),
  ])

  if (!trendingRes.ok && !freshRes.ok && !stocksRes.ok && !skr) {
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
    tier: cg.tier,
    attribution: ATTRIBUTION,
  }
}

function hitOf(pool: PoolView, useQuote: boolean): SearchHit | null {
  const ref = useQuote ? pool.quote : pool.base
  const mint = useQuote ? pool.quoteAddress : pool.baseAddress
  if (!mint) return null
  return {
    mint,
    symbol: ref?.symbol ?? '???',
    name: ref?.name ?? 'Unknown token',
    imageUrl: ref?.imageUrl ?? null,
    priceUsd: useQuote ? num(pool.attrs.quote_token_price_usd) : num(pool.attrs.base_token_price_usd),
    liquidityUsd: pool.reserveUsd,
    volume24hUsd: num(pool.attrs.volume_usd?.h24),
    change24hPct: useQuote ? null : num(pool.attrs.price_change_percentage?.h24),
    topPool: pool.address,
    dex: pool.dex,
  }
}

export async function buildSearch(ctx: Ctx, rawQuery: string): Promise<SearchResponse> {
  const query = rawQuery.trim().slice(0, 80)
  if (query.length < 2) throw new HttpError(400, 'Search needs at least 2 characters', 'bad_query')
  const isAddress = isSolanaAddress(query)

  const res = await ctx.cg.get<Json>('/onchain/search/pools', { ttl: 60, query: { query, network: 'solana', include: INCLUDE, page: 1 } })
  if (!res.ok && res.state === 'rate_limited') throw new HttpError(503, 'CoinGecko rate limit reached. Try again in a minute.', 'rate_limited')

  const pools = res.ok ? parsePools(res.data) : []
  const best = new Map<string, SearchHit>()
  const order: string[] = []
  const consider = (hit: SearchHit | null) => {
    if (!hit) return
    const prev = best.get(hit.mint)
    if (!prev) {
      best.set(hit.mint, hit)
      order.push(hit.mint)
    } else if ((hit.liquidityUsd ?? 0) > (prev.liquidityUsd ?? 0)) {
      best.set(hit.mint, hit)
    }
  }
  const needle = query.toLowerCase()
  for (const pool of pools) {
    if (isAddress) {
      // An address search should surface that exact token, whichever side of the pool it is on.
      if (pool.baseAddress === query) consider(hitOf(pool, false))
      else if (pool.quoteAddress === query) consider(hitOf(pool, true))
      else if (pool.address === query) consider(hitOf(pool, false))
      continue
    }
    consider(hitOf(pool, false))
    // "SOL", "USDC" and friends mostly appear as the quote side.
    const q = pool.quote
    if (q && (q.symbol.toLowerCase() === needle || q.name.toLowerCase() === needle)) consider(hitOf(pool, true))
  }

  let hits = order.map((mint) => best.get(mint) as SearchHit)
  if (!isAddress) {
    const rank = (h: SearchHit) => (h.symbol.toLowerCase() === needle ? 2 : h.symbol.toLowerCase().startsWith(needle) || h.name.toLowerCase().startsWith(needle) ? 1 : 0)
    hits = hits.sort((a, b) => rank(b) - rank(a) || (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0))
  }
  if (isAddress && hits.length === 0) {
    hits = [{ mint: query, symbol: shortAddress(query), name: 'Token address', imageUrl: null, priceUsd: null, liquidityUsd: null, volume24hUsd: null, change24hPct: null, topPool: '', dex: '' }]
  }
  return { query, hits: hits.slice(0, 20), attribution: ATTRIBUTION }
}
