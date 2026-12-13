import { isAddress } from '@solana/kit'
import type { Href } from 'expo-router'

/**
 * Pulls Solana addresses out of whatever the user threw at MintLens: a bare address, a Solana Pay
 * QR, a tweet, a Telegram message, a DEX or explorer link, or a CoinGecko coin page.
 */

const BASE58 = '1-9A-HJ-NP-Za-km-z'
/** Base58 runs at least as long as an address. Longer runs (transaction signatures) are not addresses. */
const BASE58_RUN = new RegExp(`[${BASE58}]{32,}`, 'g')
/** An address in a link: 32–44 base58 characters that do not run on into more of them. */
const ADDRESS = `([${BASE58}]{32,44})(?![${BASE58}])`

/** Addresses that appear in almost every link but are never the token someone wants scanned. */
const NOISE = new Set([
  'So11111111111111111111111111111111111111112', // wrapped SOL
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
  '11111111111111111111111111111111', // system program
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
])

/**
 * What a link says its address is. `pool`: a trading pair, resolved to its token by the X-Ray.
 * `account`: an explorer page, which looks the same for a token and for a wallet.
 */
export type LinkKind = 'mint' | 'pool' | 'wallet' | 'account'

/** Case-sensitive on purpose: base58 tells "l" from "L", so a case-blind match could swallow a wrong character. */
const shape = (source: string) => new RegExp(source.replace('<address>', ADDRESS))

/** URL shapes where we know what the address is. */
const LINK_SHAPES: readonly { kind: LinkKind; pattern: RegExp }[] = [
  { kind: 'mint', pattern: shape('[?&]spl-token=<address>') }, // Solana Pay
  {
    kind: 'mint',
    pattern: shape('[?&](?:outputMint|outputCurrency|buy|token|tokenAddress|mint|address|ca)=<address>'),
  },
  { kind: 'mint', pattern: shape('pump\\.fun/(?:coin/)?<address>') },
  { kind: 'mint', pattern: shape('(?:birdeye\\.so|solscan\\.io|solana\\.fm)/token/<address>') },
  { kind: 'mint', pattern: shape('jup\\.ag/(?:swap|tokens)/(?:[\\w-]+-)?<address>') },
  { kind: 'mint', pattern: shape('geckoterminal\\.com/solana/tokens/<address>') },
  { kind: 'mint', pattern: shape('gmgn\\.ai/sol/token/(?:\\w+_)?<address>') },
  { kind: 'mint', pattern: shape('mintlens://token/<address>') },
  { kind: 'mint', pattern: shape('mintlens[^/\\s]*/token/<address>') },
  // Trading sites whose links name the pool (pair), not the token. DexScreener is matched on its own below.
  { kind: 'pool', pattern: shape('geckoterminal\\.com/solana/pools/<address>') },
  { kind: 'pool', pattern: shape('photon-sol\\.tinyastro\\.io/(?:[a-z]{2}/)?lp/<address>') },
  { kind: 'pool', pattern: shape('axiom\\.trade/meme/<address>') },
  { kind: 'pool', pattern: shape('meteora\\.ag/(?:dlmm|pools|dammv2|damm)/<address>') },
  // Wallet pages.
  { kind: 'wallet', pattern: shape('solscan\\.io/account/<address>') },
  { kind: 'wallet', pattern: shape('birdeye\\.so/profile/<address>') },
  { kind: 'wallet', pattern: shape('gmgn\\.ai/sol/address/(?:\\w+_)?<address>') },
  // Explorers show tokens and wallets under the same path.
  { kind: 'account', pattern: shape('(?:explorer\\.solana\\.com|solana\\.fm)/address/<address>') },
]

/**
 * DexScreener lowercases the pair address in the links it shares (`dexscreener.com/solana/vy1zqxjq…`). Lowercased,
 * the address is no longer base58 (an "L" turns into "l", which base58 lacks), so it is matched case-blind and is
 * only ever a search term for its pool, never a candidate token address.
 */
const DEXSCREENER = /dexscreener\.com\/solana\/([1-9a-z]{32,44})(?![0-9a-z])/i
const DEXSCREENER_ALL = new RegExp(DEXSCREENER.source, 'gi')

const COINGECKO_COIN = /coingecko\.com\/(?:[a-z]{2}(?:-[a-z]{2,4})?\/)?coins\/([a-z0-9][a-z0-9-]{0,79})/i

/** Public X / Twitter post links (Android's X app shares only the link, not the post text). */
const X_POST_URL =
  /https?:\/\/(?:(?:www|mobile)\.)?(?:x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com)\/(?:i\/web\/)?[A-Za-z0-9_]{1,30}\/status(?:es)?\/\d{5,22}(?:[/?#][^\s]*)?/i

export function xPostUrl(input: string | null | undefined): string | null {
  const match = X_POST_URL.exec(input ?? '')
  return match ? match[0].replace(/[),.;!?]+$/, '') : null
}

export function isMintLike(value: string): boolean {
  return value.length >= 32 && value.length <= 44 && isAddress(value)
}

/**
 * An address as a pool link may carry it: 32–44 letters and digits, its case possibly lost. Good enough to search
 * for, never to scan.
 */
export function isPoolTerm(value: string): boolean {
  return /^[1-9a-z]{32,44}$/i.test(value)
}

export interface Extraction {
  /** Candidate token addresses, best guess first. May include pool and explorer addresses from links. */
  mints: string[]
  /** `$TICKER` cashtags found in the text, without the dollar sign. */
  cashtags: string[]
  /** `.skr` names found in the text. */
  skrNames: string[]
  /** True when a recognised link shape told us which address matters (no need to ask the user). */
  hinted: boolean
  /** The first recognised link in the text and what it says its address is. */
  lead: { address: string; kind: LinkKind } | null
}

export function extractFromText(input: string | null | undefined): Extraction {
  const text = (input ?? '').slice(0, 4000)
  const dexScreener = DEXSCREENER.exec(text)
  const links = [
    ...LINK_SHAPES.flatMap(({ kind, pattern }) => {
      const match = pattern.exec(text)
      return match && isMintLike(match[1]) ? [{ address: match[1], at: match.index, kind }] : []
    }),
    // Kept as written: the X-Ray resolves it through search, case-blind.
    ...(dexScreener ? [{ address: dexScreener[1], at: dexScreener.index, kind: 'pool' as const }] : []),
  ].sort((a, b) => a.at - b.at)
  // A wallet page names a wallet: never offer it as a token.
  const wallets = new Set(links.filter((link) => link.kind === 'wallet').map((link) => link.address))

  const ordered: string[] = []
  const push = (candidate: string) => {
    if (isMintLike(candidate) && !wallets.has(candidate) && !ordered.includes(candidate)) ordered.push(candidate)
  }
  for (const link of links) if (link.address !== dexScreener?.[1]) push(link.address)
  // DexScreener pair addresses are blanked out first, so neither they nor the pieces between their
  // non-base58 characters pass for token addresses.
  const loose = text.replace(DEXSCREENER_ALL, (link) => ' '.repeat(link.length))
  for (const run of loose.match(BASE58_RUN) ?? []) if (run.length <= 44) push(run)

  const meaningful = ordered.filter((m) => !NOISE.has(m))
  const cashtags = [...new Set([...text.matchAll(/\$([A-Za-z][A-Za-z0-9]{1,11})\b/g)].map((m) => m[1].toUpperCase()))]
  const skrNames = [
    ...new Set([...text.matchAll(/\b([a-z0-9][a-z0-9-]{0,62}\.skr)\b/gi)].map((m) => m[1].toLowerCase())),
  ]
  const lead = links[0] ? { address: links[0].address, kind: links[0].kind } : null

  return { mints: meaningful.length > 0 ? meaningful : ordered, cashtags, skrNames, hinted: links.length > 0, lead }
}

/** The single best token address in the text, or null. */
export function firstMint(input: string | null | undefined): string | null {
  return extractFromText(input).mints[0] ?? null
}

/** The search a CoinGecko coin page link stands for (`coingecko.com/en/coins/dogwifcoin` → "dogwifcoin"). */
export function coinGeckoSearch(input: string | null | undefined): string | null {
  const slug = COINGECKO_COIN.exec(input ?? '')?.[1]
  const words = slug?.toLowerCase().replace(/-+/g, ' ').trim()
  return words && words.length >= 2 ? words : null
}

export type Destination =
  | {
      kind: 'token'
      value: string
      /** Set when the link named a pool or an explorer account rather than a token for certain. */
      via?: 'pool' | 'account'
      /** Set when the text holds several addresses and nothing says which one is the token. */
      choices?: string[]
    }
  | { kind: 'wallet'; value: string }
  | { kind: 'search'; value: string }
  | { kind: 'post'; value: string }

/**
 * Solana Pay: `solana:<recipient>?amount=…&spl-token=<mint>`. A request for an SPL token opens that
 * token's X-Ray; a SOL, USDC or USDT request has no token worth judging, so the recipient is audited.
 */
function solanaPayDestination(text: string): Destination | null {
  const request = new RegExp(`^solana:${ADDRESS}(?:\\?(\\S*))?`).exec(text)
  if (!request || !isMintLike(request[1])) return null
  const splToken = new RegExp(`(?:^|&)spl-token=${ADDRESS}`).exec(request[2] ?? '')?.[1]
  if (splToken && isMintLike(splToken) && !NOISE.has(splToken)) return { kind: 'token', value: splToken }
  return { kind: 'wallet', value: request[1] }
}

/**
 * Decides where a scanned code, a pasted text or a piece of shared text should take the user.
 */
export function destinationFor(input: string | null | undefined): Destination | null {
  const text = (input ?? '').trim()
  if (!text) return null
  const pay = solanaPayDestination(text)
  if (pay) return pay

  const found = extractFromText(text)
  const lead = found.lead
  if (lead?.kind === 'wallet') return { kind: 'wallet', value: lead.address }
  if ((lead?.kind === 'pool' || lead?.kind === 'account') && !NOISE.has(lead.address))
    return { kind: 'token', value: lead.address, via: lead.kind }
  if (found.mints.length > 0) {
    const ambiguous = !found.hinted && found.mints.length > 1
    return ambiguous
      ? { kind: 'token', value: found.mints[0], choices: found.mints.slice(0, 6) }
      : { kind: 'token', value: found.mints[0] }
  }
  if (found.skrNames.length > 0) return { kind: 'wallet', value: found.skrNames[0] }
  const coin = coinGeckoSearch(text)
  if (coin) return { kind: 'search', value: coin }
  if (found.cashtags.length > 0) return { kind: 'search', value: found.cashtags[0] }
  const post = xPostUrl(text)
  if (post) return { kind: 'post', value: post }
  return null
}

/** The screen a destination opens. */
export function hrefFor(destination: Destination): Href {
  if (destination.kind === 'token')
    return {
      pathname: '/token/[mint]',
      params: destination.via ? { mint: destination.value, via: destination.via } : { mint: destination.value },
    }
  if (destination.kind === 'wallet') return { pathname: '/wallet/[address]', params: { address: destination.value } }
  if (destination.kind === 'post') return { pathname: '/share', params: { text: destination.value } }
  return { pathname: '/', params: { q: destination.value } }
}

const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

/**
 * Reads the text the Android share intent hands over as base64url-encoded UTF-8 (`text64`), so
 * "&", "#", "%" and "+" in a shared post survive the deep link. Returns null when it is not that.
 */
export function decodeSharedText(encoded: string | null | undefined): string | null {
  const clean = (encoded ?? '').trim().replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  if (!clean || clean.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(clean)) return null
  let bits = 0
  let buffer = 0
  let escaped = ''
  for (const char of clean) {
    buffer = ((buffer << 6) | BASE64URL.indexOf(char)) & 0xffff
    bits += 6
    if (bits >= 8) {
      bits -= 8
      escaped += `%${((buffer >> bits) & 0xff).toString(16).padStart(2, '0')}`
    }
  }
  try {
    // Percent-escaped bytes let the engine do the UTF-8 decoding, emoji and CJK included.
    return decodeURIComponent(escaped)
  } catch {
    return null
  }
}
