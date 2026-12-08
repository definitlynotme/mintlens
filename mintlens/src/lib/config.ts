import { $apiBaseOverride } from '@/lib/storage'

/**
 * The only backend the app talks to for market data. It is a public URL, not a secret:
 * the CoinGecko API key lives on that server and is never bundled into the app.
 *
 * Development builds fall back to a local `npm run dev` API reached through
 * `adb reverse tcp:8787 tcp:8787`.
 */
const BUILT_IN = (process.env.EXPO_PUBLIC_API_BASE_URL ?? '').trim().replace(/\/+$/, '')
const DEV_FALLBACK = 'http://localhost:8787'

export const DEFAULT_API_BASE = BUILT_IN || (__DEV__ ? DEV_FALLBACK : '')

export function apiBase(): string {
  const override = $apiBaseOverride.get().trim().replace(/\/+$/, '')
  return override || DEFAULT_API_BASE
}

export function isApiConfigured(): boolean {
  return apiBase().length > 0
}

export function normalizeApiBase(input: string): string | null {
  const value = input.trim().replace(/\/+$/, '')
  if (value === '') return ''
  if (
    !/^https:\/\/[\w.-]+(:\d+)?$/.test(value) &&
    !/^http:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2)(:\d+)?$/.test(value)
  )
    return null
  return value
}

export const SKR_MINT = 'SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3'
export const WSOL_MINT = 'So11111111111111111111111111111111111111112'
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

export const APP_VERSION = '1.0.0'
export const COINGECKO_API_URL = 'https://www.coingecko.com/en/api'
export const GECKOTERMINAL_URL = 'https://www.geckoterminal.com'

/** Tokens offered on the home screen so a first-time user can see a verdict with one tap. */
export const QUICK_PICKS: { mint: string; symbol: string; note: string }[] = [
  { mint: SKR_MINT, symbol: 'SKR', note: 'Seeker' },
  { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', symbol: 'BONK', note: 'Memecoin' },
  { mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', symbol: 'JUP', note: 'DeFi' },
  { mint: 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh', symbol: 'NVDAx', note: 'Tokenized stock' },
]
