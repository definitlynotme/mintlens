import { isAddress } from '@solana/kit'

/**
 * Pulls Solana token addresses out of whatever the user threw at MintLens: a bare
 * address, a Solana Pay QR, a tweet, a Telegram message or a DEX / explorer link.
 */

const BASE58_RUN = /[1-9A-HJ-NP-Za-km-z]{32,44}/g

/** Addresses that appear in almost every link but are never the token someone wants scanned. */
const NOISE = new Set([
  'So11111111111111111111111111111111111111112', // wrapped SOL
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
  '11111111111111111111111111111111', // system program
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
])

/** URL shapes where we know which address is the token mint. */
const MINT_HINTS: RegExp[] = [
  /[?&]spl-token=([1-9A-HJ-NP-Za-km-z]{32,44})/, // Solana Pay
  /[?&](?:outputMint|outputCurrency|buy|token|mint|address|ca)=([1-9A-HJ-NP-Za-km-z]{32,44})/i,
  /pump\.fun\/(?:coin\/)?([1-9A-HJ-NP-Za-km-z]{32,44})/i,
  /(?:birdeye\.so|solscan\.io|explorer\.solana\.com|solana\.fm)\/(?:token|address)\/([1-9A-HJ-NP-Za-km-z]{32,44})/i,
  /jup\.ag\/(?:swap|tokens)\/(?:[\w-]+-)?([1-9A-HJ-NP-Za-km-z]{32,44})/i,
  /(?:gmgn\.ai|photon-sol\.tinyastro\.io|bullx\.io|axiom\.trade)\/[^\s]*?([1-9A-HJ-NP-Za-km-z]{32,44})/i,
  /mintlens:\/\/token\/([1-9A-HJ-NP-Za-km-z]{32,44})/i,
]

export function isMintLike(value: string): boolean {
  return value.length >= 32 && value.length <= 44 && isAddress(value)
}

export interface Extraction {
  /** Candidate token addresses, best guess first. May include pool addresses from DEX links. */
  mints: string[]
  /** `$TICKER` cashtags found in the text, without the dollar sign. */
  cashtags: string[]
  /** `.skr` names found in the text. */
  skrNames: string[]
  /** True when a recognised link shape told us which address is the token (no need to ask the user). */
  hinted: boolean
}

export function extractFromText(input: string | null | undefined): Extraction {
  const text = (input ?? '').slice(0, 4000)
  const ordered: string[] = []
  const push = (candidate: string | undefined) => {
    if (candidate && isMintLike(candidate) && !ordered.includes(candidate)) ordered.push(candidate)
  }

  for (const hint of MINT_HINTS) push(hint.exec(text)?.[1])
  const hinted = ordered.length > 0
  for (const match of text.match(BASE58_RUN) ?? []) push(match)

  const meaningful = ordered.filter((m) => !NOISE.has(m))
  const cashtags = [...new Set([...text.matchAll(/\$([A-Za-z][A-Za-z0-9]{1,11})\b/g)].map((m) => m[1].toUpperCase()))]
  const skrNames = [
    ...new Set([...text.matchAll(/\b([a-z0-9][a-z0-9-]{0,62}\.skr)\b/gi)].map((m) => m[1].toLowerCase())),
  ]

  return { mints: meaningful.length > 0 ? meaningful : ordered, cashtags, skrNames, hinted }
}

/** The single best token address in the text, or null. */
export function firstMint(input: string | null | undefined): string | null {
  return extractFromText(input).mints[0] ?? null
}

export type Destination =
  { kind: 'token'; value: string } | { kind: 'wallet'; value: string } | { kind: 'search'; value: string }

/**
 * Decides where a scanned code or a piece of shared text should take the user.
 * A Solana Pay request for an SPL token goes to that token's X-Ray; a plain SOL
 * request has no token to judge, so the recipient wallet is audited instead.
 */
export function destinationFor(input: string | null | undefined): Destination | null {
  const text = (input ?? '').trim()
  if (!text) return null
  const found = extractFromText(text)
  const solanaPay = /^solana:([1-9A-HJ-NP-Za-km-z]{32,44})/.exec(text)
  if (solanaPay && !/[?&]spl-token=/.test(text)) return { kind: 'wallet', value: solanaPay[1] }
  if (found.mints.length > 0) return { kind: 'token', value: found.mints[0] }
  if (found.skrNames.length > 0) return { kind: 'wallet', value: found.skrNames[0] }
  if (found.cashtags.length > 0) return { kind: 'search', value: found.cashtags[0] }
  return null
}
