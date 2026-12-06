export type RiskVerdict = 'SAFE' | 'CAUTION' | 'DANGER'
export type RiskSeverity = 'pass' | 'warn' | 'fail'

export interface AttributionMeta {
  provider: 'CoinGecko'
  onchainProvider: 'GeckoTerminal'
  text: string
  url: string
  onchainUrl: string
}

export const COINGECKO_ATTRIBUTION: AttributionMeta = {
  provider: 'CoinGecko',
  onchainProvider: 'GeckoTerminal',
  text: 'Data provided by CoinGecko • On-chain data by GeckoTerminal',
  url: 'https://www.coingecko.com/en/api',
  onchainUrl: 'https://www.geckoterminal.com',
}

export interface RiskCheckItem {
  id: string
  label: string
  detail: string
  severity: RiskSeverity
  impact: number
}

export interface TokenRiskInput {
  gtScore: number | null
  mintAuthorityEnabled: boolean | null
  freezeAuthorityEnabled: boolean | null
  top10HolderPct: number | null
  liquidityUsd: number | null
  poolAgeHours: number | null
  buyRatio24h: number | null
  recentLpRemovalsUsd: number | null
  volume24hUsd: number | null
}

export interface TokenRiskResult {
  score: number
  verdict: RiskVerdict
  hapticPattern: 'safe' | 'caution' | 'danger'
  recommendedMaxSlippageBps: number
  requiresRiskOverride: boolean
  summary: string
  checks: RiskCheckItem[]
}

export interface TokenXRayResponse {
  mint: string
  network: 'solana'
  fetchedAt: string
  cached: boolean
  token: {
    name: string
    symbol: string
    decimals: number | null
    imageUrl: string | null
    priceUsd: number | null
    priceChange24hPct: number | null
    fdvUsd: number | null
    marketCapUsd: number | null
    volume24hUsd: number | null
    totalReserveUsd: number | null
    gtScore: number | null
    mintAuthorityEnabled: boolean | null
    freezeAuthorityEnabled: boolean | null
    poolAgeHours: number | null
    topPoolAddress: string | null
    topPoolDex: string | null
  }
  holders: {
    top10Pct: number | null
    top20Pct: number | null
    topHolders: Array<{
      address: string
      percentage: number
      label: string | null
    }>
    holderTrend: Array<{ timestamp: number; count: number }>
  }
  trading: {
    recentBuyCount: number
    recentSellCount: number
    buyRatio: number | null
    recentLpRemovalsUsd: number | null
    topTraders: Array<{
      address: string
      realizedPnlUsd: number | null
      tradesCount: number | null
    }>
  }
  risk: TokenRiskResult
  attribution: AttributionMeta
}

export type AlertConditionType =
  | 'PRICE_ABOVE'
  | 'PRICE_BELOW'
  | 'LIQUIDITY_DROP_PCT'
  | 'TOP10_CONCENTRATION_ABOVE'
  | 'SELL_PRESSURE_ABOVE'

export interface WatchdogAlertRule {
  id: string
  wallet: string
  mint: string
  symbol: string
  type: AlertConditionType
  threshold: number
  baselineLiquidityUsd?: number | null
  expoPushToken?: string | null
  enabled: boolean
  createdAt: string
  lastTriggeredAt?: string | null
}

export interface AlertEvaluationInput {
  priceUsd: number | null
  liquidityUsd: number | null
  top10HolderPct: number | null
  buyRatio: number | null
}

export interface AlertEvaluationResult {
  triggered: boolean
  title: string
  body: string
  metricValue: number | null
}

export interface Env {
  COINGECKO_API_KEY?: string
  COINGECKO_BASE_URL?: string
  SESSION_SECRET?: string
  SOLANA_MAINNET_RPC?: string
  JUPITER_QUOTE_URL?: string
  ALERTS_KV?: KVNamespace
}

export interface KVNamespace {
  get(key: string, type?: 'text' | 'json'): Promise<unknown>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
  delete(key: string): Promise<void>
  list(options?: { prefix?: string }): Promise<{ keys: Array<{ name: string }> }>
}
