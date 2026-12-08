/** Minimal KV surface used by the Worker (matches Cloudflare's KVNamespace). */
export interface KVNamespace {
  get(key: string, type?: 'text'): Promise<string | null>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
  delete(key: string): Promise<void>
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    keys: Array<{ name: string }>
    list_complete?: boolean
    cursor?: string
  }>
}

export interface Env {
  /** CoinGecko API key. Lives ONLY in Worker secrets / .dev.vars — never in the app or the repo. */
  COINGECKO_API_KEY?: string
  /** `analyst` (default when a key is set) or `demo`. Auto-corrected if CoinGecko says the key type is wrong. */
  COINGECKO_API_TIER?: string
  /** Optional root URL override (tests / self-hosted mirrors). */
  COINGECKO_BASE_URL?: string
  /** `false` disables the keyless GeckoTerminal fallback used for local development. */
  ALLOW_PUBLIC_FALLBACK?: string
  /** HMAC secret for SIWS nonces, session tokens and stamp tickets. */
  SESSION_SECRET?: string
  /** Comma-separated mainnet JSON-RPC URLs, tried in order. */
  SOLANA_MAINNET_RPC?: string
  /** Comma-separated devnet JSON-RPC URLs, tried in order. */
  SOLANA_DEVNET_RPC?: string
  JUPITER_API_BASE?: string
  JUPITER_API_KEY?: string
  /** Base58 64-byte secret key of the devnet fee relayer (optional; enables gasless verdict stamps). */
  STAMP_RELAYER_SECRET_KEY?: string
  /** Domain shown in the SIWS message. */
  SIWS_DOMAIN?: string
  /** Milliseconds optional data sources may take before a response is sent without them (default 4500). */
  SOURCE_TIMEOUT_MS?: string
  /** SKR balance that unlocks the higher alert limit (default 100). */
  SKR_PERK_MIN_BALANCE?: string
  /** Android package allowed to present this origin as its wallet identity (default `com.mintlens.app`). */
  ANDROID_PACKAGE?: string
  /** Comma-separated SHA-256 signing-certificate fingerprints of the released APK. Public, not a secret. */
  ANDROID_CERT_SHA256?: string
  ALERTS_KV?: KVNamespace
}

// Two independent operators per cluster: public endpoints meter or block by IP address, and a
// Worker shares its outgoing addresses with every other Worker. Measured from a deployed Worker
// (GET /v1/health/rpc, December 2026): the solana.com endpoints answer 403 on both clusters,
// PublicNode answers on mainnet, and the keyless devnet fallback answers 429. So mainnet works
// out of the box, while devnet (gasless stamps) needs a keyed endpoint in SOLANA_DEVNET_RPC.
export const DEFAULT_MAINNET_RPCS = ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com']
export const DEFAULT_DEVNET_RPCS = ['https://api.devnet.solana.com', 'https://solana-devnet.api.onfinality.io/public']
export const DEFAULT_JUPITER_BASE = 'https://lite-api.jup.ag'
export const DEV_SESSION_SECRET = 'mintlens-dev-only-session-secret'

export function sessionSecret(env: Env): string {
  return env.SESSION_SECRET?.trim() || DEV_SESSION_SECRET
}

/** Configured endpoints first, in order; the public ones stay behind them as a last resort. */
export function rpcUrls(env: Env, cluster: 'mainnet' | 'devnet'): string[] {
  const raw = cluster === 'mainnet' ? env.SOLANA_MAINNET_RPC : env.SOLANA_DEVNET_RPC
  const configured = (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return [...new Set([...configured, ...(cluster === 'mainnet' ? DEFAULT_MAINNET_RPCS : DEFAULT_DEVNET_RPCS)])]
}
