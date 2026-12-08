// GENERATED — do not edit. Source: mintlens-api/src/contract.ts (run `npm run sync:contract`).
/**
 * MintLens API contract — the single source of truth for every JSON shape the
 * Worker returns. The mobile app consumes a verbatim copy of this file
 * (`mintlens/src/lib/api/contract.ts`, synced by `npm run sync:contract`).
 *
 * Keep this file free of runtime imports so it can be copied as-is.
 */

export type RiskVerdict = 'SAFE' | 'CAUTION' | 'DANGER' | 'UNKNOWN'
export type RiskSeverity = 'pass' | 'info' | 'warn' | 'fail'

/** Which CoinGecko plan the proxy is currently talking to. */
export type DataTier = 'analyst' | 'demo' | 'keyless'

export interface Attribution {
  text: string
  coingecko: { label: string; url: string }
  geckoterminal: { label: string; url: string }
}

export const ATTRIBUTION: Attribution = {
  text: 'Data provided by CoinGecko · On-chain data provided by GeckoTerminal',
  coingecko: { label: 'Data provided by CoinGecko', url: 'https://www.coingecko.com/en/api' },
  geckoterminal: { label: 'On-chain data provided by GeckoTerminal', url: 'https://www.geckoterminal.com' },
}

/** Per-upstream status so the app can show honest "data coverage". */
/**
 * `not_tracked`: CoinGecko answered that it does not collect this data for the pool's DEX
 * (liquidity events exist for some Solana DEXes only). Nothing failed and nothing will change on a retry.
 */
export type SourceState = 'ok' | 'plan_restricted' | 'rate_limited' | 'not_found' | 'not_tracked' | 'unavailable' | 'skipped'

export interface SourceStatus {
  id:
    | 'token'
    | 'info'
    | 'pools'
    | 'top_holders'
    | 'holders_chart'
    | 'top_traders'
    | 'liquidity_events'
    | 'trades'
    | 'onchain_mint'
    | 'onchain_holders'
  label: string
  provider: 'coingecko' | 'solana-rpc'
  /** True when the endpoint needs the CoinGecko Analyst plan or above. */
  analystOnly: boolean
  state: SourceState
}

export interface RiskCheck {
  id: string
  label: string
  detail: string
  severity: RiskSeverity
  /** Signed score contribution. */
  impact: number
  /** Where the signal came from, shown next to the check. */
  source: 'coingecko' | 'geckoterminal' | 'solana-rpc' | 'derived'
}

export interface RiskResult {
  verdict: RiskVerdict
  /** 0–100, higher is safer. */
  score: number
  headline: string
  summary: string
  checks: RiskCheck[]
  /** Flags that force DANGER regardless of score. */
  criticalFlags: string[]
  /** How many of the tracked signals were actually available. */
  coverage: { available: number; total: number }
  /**
   * True when evidence a low-risk verdict depends on could not be read (rate limit, timeout,
   * no data). An incomplete scan is never reported as low risk.
   */
  incomplete: boolean
  /** The evidence that is missing, in plain words. Empty when the scan is complete. */
  gaps: string[]
  haptic: 'safe' | 'caution' | 'danger'
  requiresOverride: boolean
  recommendedSlippageBps: number
}

export interface TokenIdentity {
  address: string
  name: string
  symbol: string
  decimals: number | null
  imageUrl: string | null
  coingeckoCoinId: string | null
  verified: boolean
  description: string | null
  websites: string[]
  twitter: string | null
  telegram: string | null
  discord: string | null
  categories: string[]
}

export interface MarketSummary {
  priceUsd: number | null
  change: { m5: number | null; h1: number | null; h6: number | null; h24: number | null }
  fdvUsd: number | null
  marketCapUsd: number | null
  volume24hUsd: number | null
  /** Total DEX reserve across the token's pools, as reported by CoinGecko (`total_reserve_in_usd`). */
  liquidityUsd: number | null
  poolCount: number
  oldestPoolAgeHours: number | null
}

export interface GtScoreDetails {
  pool: number | null
  transaction: number | null
  creation: number | null
  info: number | null
  holders: number | null
}

export interface Token2022Extension {
  id: string
  label: string
  severity: RiskSeverity
  detail: string
}

export interface SecuritySummary {
  gtScore: number | null
  gtScoreDetails: GtScoreDetails | null
  mintAuthority: boolean | null
  freezeAuthority: boolean | null
  honeypot: boolean | null
  /** True when the Solana RPC cross-check agreed with CoinGecko (null = not checked). */
  onchainVerified: boolean | null
  tokenProgram: 'spl-token' | 'token-2022' | null
  extensions: Token2022Extension[]
  developerAddress: string | null
  developerHoldingPct: number | null
  communitySusReports: number | null
  launchpad: { graduated: boolean; graduationPct: number | null } | null
}

export interface HolderRow {
  rank: number
  address: string
  label: string | null
  percentage: number
  valueUsd: number | null
  realizedPnlUsd: number | null
  unrealizedPnlUsd: number | null
}

export interface HoldersSummary {
  count: number | null
  top10Pct: number | null
  /** [top 10, 11–20, 21–40, rest] share of supply, when CoinGecko provides it. */
  distribution: { top10: number; r11to20: number; r21to40: number; rest: number } | null
  topHolders: HolderRow[]
  topHoldersSource: 'coingecko' | 'solana-rpc' | null
  trend: { t: number; count: number }[]
  trendChangePct: number | null
}

export interface FlowWindow {
  buys: number
  sells: number
  buyers: number
  sellers: number
  volumeUsd: number | null
}

export interface FlowSummary {
  m5: FlowWindow | null
  h1: FlowWindow | null
  h6: FlowWindow | null
  h24: FlowWindow | null
  /** 0–1 share of sells in the most meaningful window. */
  sellPressure: number | null
  sellPressureWindow: 'h1' | 'h24' | null
}

export interface PoolSummary {
  address: string
  name: string
  dex: string
  createdAt: string | null
  ageHours: number | null
  liquidityUsd: number | null
  volume24hUsd: number | null
  priceUsd: number | null
  change24h: number | null
  quoteSymbol: string | null
}

export interface LiquidityEvent {
  kind: 'add' | 'remove'
  usd: number
  at: string
  wallet: string
  txHash: string
}

export interface LiquiditySummary {
  events: LiquidityEvent[]
  addedUsd: number
  removedUsd: number
  /** Net liquidity removed in the last 24h as a share of the pool before the removals, in percent. */
  drainPct: number | null
}

export interface TraderRow {
  address: string
  label: string | null
  realizedPnlUsd: number | null
  unrealizedPnlUsd: number | null
  buyUsd: number | null
  sellUsd: number | null
  buys: number | null
  sells: number | null
}

export interface TradeRow {
  kind: 'buy' | 'sell'
  usd: number
  at: string
  wallet: string
  txHash: string
}

export interface XRayResponse {
  mint: string
  fetchedAt: string
  /** True when CoinGecko was unreachable or rate limiting and cached data (at most 15 minutes old) was used. */
  stale: boolean
  tier: DataTier
  token: TokenIdentity
  market: MarketSummary
  security: SecuritySummary
  holders: HoldersSummary
  flow: FlowSummary
  pools: PoolSummary[]
  liquidity: LiquiditySummary | null
  smartMoney: TraderRow[] | null
  whaleTrades: TradeRow[]
  risk: RiskResult
  sources: SourceStatus[]
  attribution: Attribution
}

export type ChartRange = '1H' | '6H' | '1D' | '1W' | '1M'

export interface OhlcvResponse {
  mint: string
  range: ChartRange
  pool: string | null
  /** [unix seconds, open, high, low, close, volume USD], oldest first. */
  candles: [number, number, number, number, number, number][]
  attribution: Attribution
}

export type QuickRiskLevel = 'ok' | 'warn' | 'high'

export interface PoolCard {
  poolAddress: string
  name: string
  dex: string
  token: { address: string; symbol: string; name: string; imageUrl: string | null }
  quoteSymbol: string | null
  priceUsd: number | null
  change: { m5: number | null; h1: number | null; h6: number | null; h24: number | null }
  volume24hUsd: number | null
  liquidityUsd: number | null
  fdvUsd: number | null
  ageHours: number | null
  tx24h: { buys: number; sells: number } | null
  quickRisk: { level: QuickRiskLevel; reasons: string[] }
}

export interface RwaCard {
  id: string
  symbol: string
  name: string
  assetType: 'stock' | 'commodity' | 'etf'
  imageUrl: string | null
  priceUsd: number | null
  change24hPct: number | null
  change7dPct: number | null
  marketCapUsd: number | null
  volume24hUsd: number | null
  sparkline: number[]
}

export interface SkrSpotlight {
  mint: string
  name: string
  symbol: string
  imageUrl: string | null
  priceUsd: number | null
  change24hPct: number | null
  liquidityUsd: number | null
  volume24hUsd: number | null
  marketCapUsd: number | null
  gtScore: number | null
  holders: number | null
}

export interface RadarResponse {
  fetchedAt: string
  tier: DataTier
  duration: '5m' | '1h' | '6h' | '24h'
  trending: PoolCard[]
  fresh: PoolCard[]
  /** Trending pools that passed CoinGecko's megafilter safety checks (Analyst plan). */
  vetted: PoolCard[] | null
  skr: SkrSpotlight | null
  stocks: RwaCard[]
  attribution: Attribution
}

export interface RwaVenue {
  market: string
  pair: string
  priceUsd: number | null
  volumeUsd: number | null
  spreadPct: number | null
  depthUpUsd: number | null
  depthDownUsd: number | null
  isDex: boolean
  tradeUrl: string | null
}

export interface RwaSolanaToken {
  mint: string
  symbol: string
  name: string
  issuer: string | null
  priceUsd: number | null
  /** On-chain DEX price vs CoinGecko aggregated tokenized price, in percent. */
  premiumPct: number | null
  liquidityUsd: number | null
  volume24hUsd: number | null
}

export interface RwaDetailResponse {
  id: string
  symbol: string
  name: string
  assetType: 'stock' | 'commodity' | 'etf'
  imageUrl: string | null
  priceUsd: number | null
  change24hPct: number | null
  marketCapUsd: number | null
  volume24hUsd: number | null
  perpsVolume24hUsd: number | null
  perpsOpenInterestUsd: number | null
  sparkline: number[]
  solanaTokens: RwaSolanaToken[]
  otherChains: { chain: string; symbol: string; issuer: string | null }[]
  venues: RwaVenue[] | null
  tier: DataTier
  attribution: Attribution
}

export interface SearchHit {
  mint: string
  symbol: string
  name: string
  imageUrl: string | null
  priceUsd: number | null
  liquidityUsd: number | null
  volume24hUsd: number | null
  change24hPct: number | null
  topPool: string
  dex: string
}

export interface SearchResponse {
  query: string
  hits: SearchHit[]
  attribution: Attribution
}

export type HoldingFlag = 'illiquid' | 'hard_to_exit' | 'dumping' | 'unpriced' | 'ok'

export interface WalletHolding {
  mint: string
  symbol: string
  name: string
  imageUrl: string | null
  isNative: boolean
  balance: number
  priceUsd: number | null
  valueUsd: number | null
  change24hPct: number | null
  liquidityUsd: number | null
  /** Position value as a share of the token's DEX liquidity, in percent. */
  exitSharePct: number | null
  flags: HoldingFlag[]
}

export interface WalletPnlToken {
  mint: string
  symbol: string
  realizedPnlUsd: number | null
  unrealizedPnlUsd: number | null
  buyUsd: number | null
  sellUsd: number | null
}

export interface WalletAuditResponse {
  wallet: string
  fetchedAt: string
  tier: DataTier
  source: 'coingecko' | 'solana-rpc'
  totalValueUsd: number
  holdingsCount: number
  flaggedValueUsd: number
  flaggedCount: number
  unpricedCount: number
  skrBalance: number
  holdings: WalletHolding[]
  pnl: {
    realizedUsd: number | null
    unrealizedUsd: number | null
    tokensTraded: number | null
    tokens: WalletPnlToken[]
  } | null
  attribution: Attribution
}

export type AlertType =
  | 'PRICE_ABOVE'
  | 'PRICE_BELOW'
  | 'LIQUIDITY_DROP_PCT'
  | 'TOP10_ABOVE_PCT'
  | 'SELL_PRESSURE_ABOVE_PCT'
  | 'VERDICT_WORSENS'

export interface AlertRule {
  id: string
  wallet: string
  mint: string
  symbol: string
  imageUrl: string | null
  type: AlertType
  threshold: number
  /** Snapshot taken when the rule was created; drop/worsen rules compare against it. */
  baseline: { priceUsd: number | null; liquidityUsd: number | null; verdict: RiskVerdict | null }
  enabled: boolean
  createdAt: string
  lastCheckedAt: string | null
  lastTriggeredAt: string | null
  lastValue: number | null
}

export interface AlertEvent {
  id: string
  ruleId: string
  wallet: string
  mint: string
  symbol: string
  type: AlertType
  title: string
  body: string
  value: number | null
  verdict: RiskVerdict | null
  at: string
  test?: boolean
}

export interface AlertsResponse {
  wallet: string
  limit: number
  alerts: AlertRule[]
  events: AlertEvent[]
}

export interface AlertCheckResponse {
  checkedAt: string
  checked: number
  events: AlertEvent[]
}

export interface AuthNonceResponse {
  nonce: string
  domain: string
  uri: string
  statement: string
  issuedAt: string
  expirationTime: string
}

export interface AuthSessionResponse {
  token: string
  wallet: string
  expiresAt: string
}

export interface SwapGuard {
  verdict: RiskVerdict
  score: number
  /** Jupiter's price impact, in percent. */
  priceImpactPct: number | null
  /** Trade size as a share of the token's DEX liquidity, in percent. */
  liquiditySharePct: number | null
  slippageBps: number
  warnings: string[]
  requiresOverride: boolean
  blocked: boolean
}

export interface SwapQuoteResponse {
  inputMint: string
  outputMint: string
  inAmount: string
  outAmount: string
  minOutAmount: string
  inUsd: number | null
  outUsd: number | null
  route: string[]
  guard: SwapGuard
  /** Opaque Jupiter quote, passed back unchanged to /v1/swap/build. */
  quote: unknown
  attribution: Attribution
}

export interface SwapBuildResponse {
  /** Base64 versioned transaction, ready for MWA signAndSendTransactions. */
  transaction: string
  lastValidBlockHeight: number | null
}

export interface StampPrepareResponse {
  cluster: 'devnet' | 'mainnet'
  /** True when the MintLens relayer pays the fee (devnet only). */
  sponsored: boolean
  memo: string
  /** Base64 wire transaction with empty signature slots. */
  transaction: string
  ticket: string
  feePayer: string
  lastValidBlockHeight: number
}

export interface StampSubmitResponse {
  signature: string
  cluster: 'devnet' | 'mainnet'
  explorerUrl: string
}

export interface HealthResponse {
  status: 'ok'
  service: 'mintlens-api'
  version: string
  tier: DataTier
  features: {
    analyst: boolean
    alertsStorage: 'kv' | 'memory'
    sponsoredStamps: boolean
    swap: boolean
  }
  attribution: Attribution
  time: string
}

export interface ApiError {
  error: string
  code?: string
}
