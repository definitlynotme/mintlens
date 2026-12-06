import { COINGECKO_ATTRIBUTION, type Env, type TokenXRayResponse } from './types.ts'
import { scoreTokenRisk } from './scoring.ts'

export type FetchLike = typeof fetch

const DEFAULT_CG_BASE = 'https://pro-api.coingecko.com/api/v3'

export interface CoinGeckoClientOptions {
  apiKey?: string
  baseUrl?: string
  fetchFn?: FetchLike
}

export class CoinGeckoProxyClient {
  private readonly apiKey?: string
  private readonly baseUrl: string
  private readonly fetchFn: FetchLike

  constructor(opts: CoinGeckoClientOptions) {
    this.apiKey = opts.apiKey?.trim() || undefined
    this.baseUrl = (opts.baseUrl || DEFAULT_CG_BASE).replace(/\/+$/, '')
    this.fetchFn = opts.fetchFn || fetch
  }

  async getJson<T = Record<string, unknown>>(
    path: string,
    query?: Record<string, string | number | boolean | undefined>,
  ): Promise<T | null> {
    const cleanPath = path.startsWith('/') ? path : `/${path}`
    const url = new URL(`${this.baseUrl}${cleanPath}`)
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) url.searchParams.set(k, String(v))
      }
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
    }
    if (this.apiKey) {
      const isPro = this.baseUrl.includes('pro-api.coingecko.com')
      headers[isPro ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = this.apiKey
    }

    const res = await this.fetchFn(url.toString(), {
      method: 'GET',
      headers,
    })

    if (!res.ok) {
      // Never propagate upstream API keys or raw auth headers in error messages
      return null
    }
    return (await res.json()) as T
  }
}

function toNum(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function toBool(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v
  if (typeof v === 'string') {
    const low = v.toLowerCase()
    if (low === 'true' || low === 'enabled' || low === 'yes') return true
    if (low === 'false' || low === 'disabled' || low === 'no' || low === 'revoked') return false
  }
  return null
}

export async function fetchTokenXRay(
  client: CoinGeckoProxyClient,
  mint: string,
): Promise<TokenXRayResponse> {
  const [tokenRes, infoRes, holdersRes, holdersChartRes, tradersRes, poolsRes, tradesRes] =
    await Promise.all([
      client.getJson<Record<string, any>>(`/onchain/networks/solana/tokens/${mint}`),
      client.getJson<Record<string, any>>(`/onchain/networks/solana/tokens/${mint}/info`),
      client.getJson<Record<string, any>>(`/onchain/networks/solana/tokens/${mint}/top_holders`),
      client.getJson<Record<string, any>>(`/onchain/networks/solana/tokens/${mint}/holders_chart`),
      client.getJson<Record<string, any>>(`/onchain/networks/solana/tokens/${mint}/top_traders`),
      client.getJson<Record<string, any>>(`/onchain/networks/solana/tokens/${mint}/pools`, {
        page: 1,
      }),
      client.getJson<Record<string, any>>(`/onchain/networks/solana/tokens/${mint}/trades`),
    ])

  const tokenAttr = tokenRes?.data?.attributes ?? {}
  const infoAttr = infoRes?.data?.attributes ?? {}
  const poolsList: Array<Record<string, any>> = Array.isArray(poolsRes?.data) ? poolsRes.data : []
  const topPool = poolsList[0] ?? null
  const topPoolAttr = topPool?.attributes ?? {}
  const topPoolAddress =
    typeof topPoolAttr.address === 'string'
      ? topPoolAttr.address
      : typeof topPool?.id === 'string'
        ? topPool.id.replace(/^solana_/, '')
        : null
  const topPoolDex =
    typeof topPool?.relationships?.dex?.data?.id === 'string'
      ? topPool.relationships.dex.data.id
      : null

  let poolAgeHours: number | null = null
  if (typeof topPoolAttr.pool_created_at === 'string') {
    const createdMs = Date.parse(topPoolAttr.pool_created_at)
    if (Number.isFinite(createdMs)) {
      poolAgeHours = Math.max(0, (Date.now() - createdMs) / 3_600_000)
    }
  }

  // Optional liquidity events on top pool if available
  let recentLpRemovalsUsd: number | null = null
  if (topPoolAddress) {
    const liqRes = await client.getJson<Record<string, any>>(
      `/onchain/networks/solana/pools/${topPoolAddress}/liquidity_events`,
    )
    const events: Array<Record<string, any>> = Array.isArray(liqRes?.data) ? liqRes.data : []
    if (events.length > 0) {
      let removed = 0
      for (const ev of events) {
        const attr = ev?.attributes ?? {}
        const kind = String(attr.kind ?? attr.type ?? '').toLowerCase()
        if (kind.includes('remove') || kind.includes('burn') || kind.includes('withdraw')) {
          removed += toNum(attr.volume_in_usd ?? attr.amount_usd) ?? 0
        }
      }
      recentLpRemovalsUsd = removed
    }
  }

  // Holders parsing
  const rawHolders: Array<Record<string, any>> = Array.isArray(holdersRes?.data?.attributes?.holders)
    ? holdersRes.data.attributes.holders
    : Array.isArray(holdersRes?.data)
      ? holdersRes.data
      : []

  const topHolders = rawHolders.slice(0, 20).map((h) => {
    const a = h?.attributes ?? h
    return {
      address: String(a.address ?? a.holder_address ?? 'unknown'),
      percentage: toNum(a.percentage ?? a.percent) ?? 0,
      label: typeof a.label === 'string' ? a.label : null,
    }
  })

  const top10Pct =
    toNum(infoAttr.holders?.distribution_percentage?.top_10) ??
    (topHolders.length > 0
      ? topHolders.slice(0, 10).reduce((acc, h) => acc + h.percentage, 0)
      : null)
  const top20Pct =
    topHolders.length > 0 ? topHolders.slice(0, 20).reduce((acc, h) => acc + h.percentage, 0) : null

  const holderChartRaw: Array<any> = Array.isArray(holdersChartRes?.data?.attributes?.holders_chart)
    ? holdersChartRes.data.attributes.holders_chart
    : Array.isArray(holdersChartRes?.data)
      ? holdersChartRes.data
      : []
  const holderTrend = holderChartRaw
    .map((pt) => {
      if (Array.isArray(pt) && pt.length >= 2) {
        return { timestamp: Number(pt[0]), count: Number(pt[1]) }
      }
      const a = pt?.attributes ?? pt
      return {
        timestamp: Number(a.timestamp ?? 0),
        count: Number(a.holders_count ?? a.count ?? 0),
      }
    })
    .filter((pt) => Number.isFinite(pt.timestamp) && pt.timestamp > 0)

  // Trades parsing
  const rawTrades: Array<Record<string, any>> = Array.isArray(tradesRes?.data) ? tradesRes.data : []
  let recentBuyCount = 0
  let recentSellCount = 0
  for (const t of rawTrades) {
    const kind = String(t?.attributes?.kind ?? '').toLowerCase()
    if (kind === 'buy') recentBuyCount++
    else if (kind === 'sell') recentSellCount++
  }
  const totalTrades = recentBuyCount + recentSellCount
  const buyRatio = totalTrades > 0 ? recentBuyCount / totalTrades : null

  // Top traders parsing
  const rawTraders: Array<Record<string, any>> = Array.isArray(tradersRes?.data?.attributes?.traders)
    ? tradersRes.data.attributes.traders
    : Array.isArray(tradersRes?.data)
      ? tradersRes.data
      : []
  const topTraders = rawTraders.slice(0, 10).map((tr) => {
    const a = tr?.attributes ?? tr
    return {
      address: String(a.address ?? a.wallet_address ?? 'unknown'),
      realizedPnlUsd: toNum(a.realized_pnl_usd ?? a.pnl_usd),
      tradesCount: toNum(a.trades_count ?? a.tx_count),
    }
  })

  const gtScore = toNum(infoAttr.gt_score ?? tokenAttr.gt_score)
  const mintAuthorityEnabled = toBool(
    infoAttr.mint_authority ?? infoAttr.security?.mint_authority_enabled,
  )
  const freezeAuthorityEnabled = toBool(
    infoAttr.freeze_authority ?? infoAttr.security?.freeze_authority_enabled,
  )
  const liquidityUsd =
    toNum(tokenAttr.total_reserve_in_usd) ?? toNum(topPoolAttr.reserve_in_usd)
  const volume24hUsd =
    toNum(tokenAttr.volume_usd?.h24) ?? toNum(topPoolAttr.volume_usd?.h24)
  const priceUsd = toNum(tokenAttr.price_usd) ?? toNum(topPoolAttr.base_token_price_usd)
  const priceChange24hPct = toNum(topPoolAttr.price_change_percentage?.h24)

  const risk = scoreTokenRisk({
    gtScore,
    mintAuthorityEnabled,
    freezeAuthorityEnabled,
    top10HolderPct: top10Pct,
    liquidityUsd,
    poolAgeHours,
    buyRatio24h: buyRatio,
    recentLpRemovalsUsd,
    volume24hUsd,
  })

  return {
    mint,
    network: 'solana',
    fetchedAt: new Date().toISOString(),
    cached: false,
    token: {
      name: String(infoAttr.name ?? tokenAttr.name ?? 'Unknown Token'),
      symbol: String(infoAttr.symbol ?? tokenAttr.symbol ?? mint.slice(0, 6)),
      decimals: toNum(tokenAttr.decimals ?? infoAttr.decimals),
      imageUrl: typeof infoAttr.image_url === 'string' ? infoAttr.image_url : null,
      priceUsd,
      priceChange24hPct,
      fdvUsd: toNum(tokenAttr.fdv_usd),
      marketCapUsd: toNum(tokenAttr.market_cap_usd),
      volume24hUsd,
      totalReserveUsd: liquidityUsd,
      gtScore,
      mintAuthorityEnabled,
      freezeAuthorityEnabled,
      poolAgeHours,
      topPoolAddress,
      topPoolDex,
    },
    holders: {
      top10Pct,
      top20Pct,
      topHolders,
      holderTrend,
    },
    trading: {
      recentBuyCount,
      recentSellCount,
      buyRatio,
      recentLpRemovalsUsd,
      topTraders,
    },
    risk,
    attribution: COINGECKO_ATTRIBUTION,
  }
}

export function createClientFromEnv(env: Env, fetchFn?: FetchLike): CoinGeckoProxyClient {
  return new CoinGeckoProxyClient({
    apiKey: env.COINGECKO_API_KEY,
    baseUrl: env.COINGECKO_BASE_URL,
    fetchFn,
  })
}
