import { ApiError } from '@/lib/api/client'
import { RpcTimeoutError } from '@/lib/rpc'

/**
 * An error MintLens throws on purpose, worded for the person using the app. Its message is shown
 * as is; every other error is mapped to fixed text, so no exception text ever reaches the screen.
 */
export class FriendlyError extends Error {
  readonly title: string

  constructor(title: string, message: string) {
    super(message)
    this.name = 'FriendlyError'
    this.title = title
  }
}

function field(error: unknown, key: 'code' | 'message' | 'name'): string {
  if (error !== null && typeof error === 'object' && key in error) {
    return String((error as Record<string, unknown>)[key] ?? '')
  }
  return key === 'message' && typeof error === 'string' ? error : ''
}

/** Mobile Wallet Adapter puts the useful part of a failure in the code, the message, or both. */
function raw(error: unknown): string {
  return `${field(error, 'code')} ${field(error, 'message')}`
}

/** Mobile Wallet Adapter JSON-RPC error codes from the spec (the SDK names only some of them). */
const MWA = {
  AUTHORIZATION_FAILED: -1,
  INVALID_PAYLOADS: -2,
  NOT_SIGNED: -3,
  NOT_SUBMITTED: -4,
  CHAIN_NOT_SUPPORTED: -7,
  ATTEST_ORIGIN_ANDROID: -100,
  /** Plain JSON-RPC: the wallet does not know the method or its parameters. */
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
} as const

/** The wallet's JSON-RPC error code, when the wallet itself answered with an error. */
function walletCode(error: unknown): number | null {
  if (field(error, 'name') !== 'SolanaMobileWalletAdapterProtocolError') return null
  const code = (error as { code?: unknown }).code
  return typeof code === 'number' ? code : null
}

/** Seeker Connect's error code (`cancelled`, `no-wallet-found`, …), when the error came from Seeker Connect. */
function seekerCode(error: unknown): string | null {
  return field(error, 'name') === 'SeekerConnectError' ? field(error, 'code') : null
}

function isWalletError(error: unknown): boolean {
  return field(error, 'name').startsWith('SolanaMobileWalletAdapter') || seekerCode(error) !== null
}

/**
 * True when the wallet itself answered that the user declined or rejected the prompt (authorization or signing).
 * Distinct from backing out of the wallet/chooser without an answer (`isSystemCancel`) and from transport failures
 * (`isWalletCommunicationError`).
 */
export function isWalletDeclined(error: unknown): boolean {
  const code = walletCode(error)
  const seeker = seekerCode(error)
  const message = field(error, 'message')
  return (
    code === MWA.AUTHORIZATION_FAILED ||
    code === MWA.NOT_SIGNED ||
    seeker === 'authorization-declined' ||
    seeker === 'request-declined' ||
    /request declined|user declined|user rejected|authori[sz](e|ation) (request )?(declined|denied|rejected)/i.test(
      message,
    )
  )
}

/**
 * True when the user backed out of the wallet or dismissed the system chooser before the wallet returned a protocol
 * answer. Distinct from an explicit wallet decline (`isWalletDeclined`).
 */
export function isSystemCancel(error: unknown): boolean {
  if (isWalletDeclined(error) || walletCode(error) !== null) return false
  const code = field(error, 'code')
  const message = field(error, 'message')
  const seeker = seekerCode(error)
  return (
    seeker === 'cancelled' ||
    code === 'ERROR_ASSOCIATION_CANCELLED' ||
    /CancellationException|cancell?ed by user/i.test(message) ||
    /cancell?ed by user/i.test(code)
  )
}

/** True when the user declined in the wallet or cancelled out of a wallet prompt — not an unexpected error. */
export function isUserCancel(error: unknown): boolean {
  return isWalletDeclined(error) || isSystemCancel(error)
}

/**
 * A cancel that came from leaving the wallet (Back, or closing it), not from the wallet answering "declined". Only this
 * kind can hide an approval: a wallet that answered at all found MintLens awake to read the answer.
 */
export function isCancelWithoutAnswer(error: unknown): boolean {
  return isSystemCancel(error)
}

/**
 * A wallet request that ended as a cancel after the wallet had been open for a while.
 *
 * Some Android skins (HyperOS among them) freeze an app a few seconds after it leaves the screen. A frozen MintLens
 * cannot read the wallet's answer, so a request the user approved hangs until they leave the wallet, and then reads as
 * a cancel. It may also be a real change of mind: the wording says "may".
 */
export class WalletPausedError extends Error {
  /** The request could have sent a transaction before its answer was lost. */
  readonly maySend: boolean
  readonly original: unknown

  constructor(original: unknown, maySend: boolean) {
    super('The wallet request ended while MintLens may have been paused')
    this.name = 'WalletPausedError'
    this.maySend = maySend
    this.original = original
  }
}

export function isWalletMissing(error: unknown): boolean {
  return (
    field(error, 'code') === 'ERROR_WALLET_NOT_FOUND' ||
    seekerCode(error) === 'no-wallet-found' ||
    /no installed wallet|wallet not found/i.test(field(error, 'message'))
  )
}

/**
 * The wallet never answered. Typically the user stayed in the wallet long enough for Android to
 * freeze MintLens, the wallet gave up on the silent app, and the request timed out once it thawed.
 */
export function isWalletTimeout(error: unknown): boolean {
  return (
    seekerCode(error) === 'association-failed' ||
    /ERROR_SESSION_TIMEOUT|TimeoutException|Timed out waiting for/i.test(raw(error))
  )
}

/**
 * The wallet session ended before an answer came back. A session the user closed before it was
 * established ("Session not established: Local association cancelled by user") is a cancel, not this.
 */
export function isWalletSessionClosed(error: unknown): boolean {
  const seeker = seekerCode(error)
  if (seeker === 'session-closed' || seeker === 'no-activity') return true
  const text = raw(error)
  if (/cancell?ed by user/i.test(text)) return false
  return /ERROR_SESSION_CLOSED|ERROR_ILLEGAL_TRANSPORT_STATE|session (is |was )?closed|session not established|without an active session|Failed to end session|ConnectionFailedException/i.test(
    text,
  )
}

/**
 * The wallet does not serve the Solana network MintLens asked for, or is set to another one: Phantom serves devnet only
 * in Testnet Mode, and Solflare answers "Network mismatch" on devnet.
 */
export function isNetworkUnsupported(error: unknown): boolean {
  return (
    walletCode(error) === MWA.CHAIN_NOT_SUPPORTED ||
    /(cluster|chain).{0,30}(not supported|unsupported)|(unsupported|unknown|invalid) (cluster|chain)|(network|cluster|chain) mismatch|wrong (network|cluster)/i.test(
      field(error, 'message'),
    )
  )
}

/** The wallet does not offer the method MintLens called (an optional Mobile Wallet Adapter feature). */
export function isMethodUnsupported(error: unknown): boolean {
  const code = walletCode(error)
  return (
    code === MWA.METHOD_NOT_FOUND ||
    /(method|feature|request).{0,30}(not supported|unsupported|not implemented)/i.test(field(error, 'message'))
  )
}

/** The wallet rejected authorization due to origin attestation or an invalid stored token (not a plain user decline). */
export function isWalletAuthFailed(error: unknown): boolean {
  const code = walletCode(error)
  return (
    code === MWA.ATTEST_ORIGIN_ANDROID ||
    /authori[sz](e|ation) (request )?failed|auth_token not valid/i.test(field(error, 'message'))
  )
}

/** True when the wallet transport failed (timeout, dropped session, or OS freeze while the wallet was open). */
export function isWalletCommunicationError(error: unknown): boolean {
  return error instanceof WalletPausedError || isWalletTimeout(error) || isWalletSessionClosed(error)
}

export type WalletErrorKind =
  'declined' | 'cancelled' | 'communication' | 'missing' | 'network' | 'auth_failed' | 'unsupported' | 'other'

/** Classifies a wallet error into explicit user-decline, system-cancel, communication, or protocol categories. */
export function classifyWalletError(error: unknown): WalletErrorKind {
  if (isWalletMissing(error)) return 'missing'
  if (isWalletCommunicationError(error)) return 'communication'
  if (isWalletDeclined(error)) return 'declined'
  if (isSystemCancel(error)) return 'cancelled'
  if (isNetworkUnsupported(error)) return 'network'
  if (isWalletAuthFailed(error)) return 'auth_failed'
  if (isMethodUnsupported(error) || isSignInUnsupported(error)) return 'unsupported'
  return 'other'
}

/**
 * The user stopped the wallet request, or the wallet is missing, silent, gone or refused MintLens.
 * Asking the wallet again another way cannot help, so these go straight back to the screen. Any
 * other wallet failure, including shapes no known wallet produces, may be a missing capability
 * that a second, simpler request works around.
 */
export function isWalletStop(error: unknown): boolean {
  return (
    isWalletCommunicationError(error) ||
    isWalletDeclined(error) ||
    isSystemCancel(error) ||
    isWalletMissing(error) ||
    isWalletAuthFailed(error)
  )
}

/** The wallet cannot do a native Sign In With Solana, or answered without a sign-in result. */
export function isSignInUnsupported(error: unknown): boolean {
  const code = walletCode(error)
  if (code === MWA.INVALID_PAYLOADS || code === MWA.METHOD_NOT_FOUND || code === MWA.INVALID_PARAMS) return true
  return /sign in result not retrieved|sign[ _-]?in.{0,40}(not supported|unsupported)|(not supported|unsupported).{0,40}sign[ _-]?in/i.test(
    field(error, 'message'),
  )
}

export interface Problem {
  title: string
  message: string
  /** Whether trying again can reasonably help. */
  retryable: boolean
  /** Lifting battery limits for MintLens in its system settings can stop this from happening again. */
  batterySettings?: boolean
}

const UNEXPECTED: Problem = {
  title: 'Something went wrong',
  message: 'That did not work this time. Please try again.',
  retryable: true,
}

const reported = new WeakSet<object>()

/** Development builds log the raw error once, so the friendly text never hides what really happened. */
function logRaw(error: unknown): void {
  if (!__DEV__) return
  if (error !== null && typeof error === 'object') {
    if (reported.has(error)) return
    reported.add(error)
  }
  console.warn('[MintLens] mapped error to a friendly message:', error)
}

function describeApiError(error: ApiError): Problem {
  switch (error.code) {
    case 'not_configured':
      return {
        title: 'API endpoint not set',
        message: 'Set the MintLens API endpoint in Me → Settings.',
        retryable: false,
      }
    case 'network':
      return {
        title: 'No connection',
        message: 'Could not reach the MintLens API. Check your connection and try again.',
        retryable: true,
      }
    case 'timeout':
      return {
        title: 'No connection',
        message: 'The MintLens API took too long to answer. Check your connection and try again.',
        retryable: true,
      }
    case 'unauthorized':
      return {
        title: 'Signed out',
        message: 'Your MintLens session expired. Sign in with your wallet again.',
        retryable: true,
      }
    case 'bad_nonce':
    case 'expired':
    case 'nonce_reused':
      return {
        title: 'Sign in again',
        message: 'That sign-in request is no longer valid. Sign in again.',
        retryable: true,
      }
    case 'bad_signature':
    case 'domain_mismatch':
    case 'wallet_mismatch':
      return {
        title: 'Signature not accepted',
        message: 'MintLens could not verify the wallet signature. Try again.',
        retryable: true,
      }
    case 'ticket_expired':
      return {
        title: 'Stamp expired',
        message: 'The stamp expired before it reached Solana. Try again to prepare a fresh one.',
        retryable: true,
      }
    // The signed stamp came back different from the one MintLens prepared: the free relayer will not pay for it.
    case 'stamp_edited':
      return {
        title: 'Wallet changed the stamp',
        message:
          "Your wallet changed the stamp's fees beyond what MintLens pays for, so it was not sent. Try again; if it repeats, lower the priority fee in your wallet's settings.",
        retryable: true,
      }
    case 'stamp_used':
      return {
        title: 'Stamp already sent',
        message: 'This stamp was already submitted once, so this copy was not sent. Try again for a fresh stamp.',
        retryable: true,
      }
    case 'ticket_mismatch':
      return {
        title: 'Stamp changed in the wallet',
        message:
          'The signed stamp no longer matches the verdict MintLens prepared, so it was not sent. Try again for a fresh one.',
        retryable: true,
      }
    case 'bad_transaction':
      return {
        title: 'Stamp not readable',
        message: 'Your wallet returned the stamp in a form MintLens cannot read. Try again, or use another wallet.',
        retryable: true,
      }
    case 'not_sponsored':
      return {
        title: 'Free stamps unavailable',
        message: 'This server is not paying for stamps right now. Stamp with your own SOL instead.',
        retryable: false,
      }
    case 'send_failed':
      return {
        title: 'Stamp not sent',
        message: 'Solana turned the stamp down this time. Try again in a moment.',
        retryable: true,
      }
    // A 429 that is not about speed: the relayer's daily allowance of free stamps.
    case 'stamp_quota':
      return {
        title: 'Free stamps used up',
        message: error.message || "Today's free stamps are used up. Stamp with your own SOL instead.",
        retryable: false,
      }
    case 'client_rate_limited':
      return {
        title: 'Too many requests',
        message: 'Too many requests in a short time. Wait a few seconds and try again.',
        retryable: true,
      }
    case 'duplicate_alert':
      return { title: 'Already watching', message: error.message, retryable: false }
    case 'condition_already_met':
      return { title: 'Already past that line', message: error.message, retryable: false }
    case 'quote_expired':
    case 'quote_tampered':
      return {
        title: 'Quote refreshed',
        message: 'That quote was out of date, so MintLens fetched a fresh one. Check it and tap again.',
        retryable: true,
      }
    // MintLens' own services, not the market data source: neutral titles, the API's own words.
    case 'skr_unverified':
      return { title: 'SKR balance not checked', message: error.message, retryable: true }
    case 'storage_unavailable':
      return { title: 'Watchdogs unavailable', message: error.message, retryable: true }
    case 'sessions_unavailable':
      return { title: 'Sign-in unavailable', message: error.message, retryable: false }
  }
  if (error.status === 404) {
    return {
      title: 'Nothing found',
      message: error.message || 'CoinGecko has no data for this address yet.',
      retryable: false,
    }
  }
  // A 429 is the MintLens API's own request limit, whatever code it carries: neutral words. The API
  // reports CoinGecko's limit as a 503 with the `rate_limited` code, and only that names CoinGecko.
  if (error.status === 429) {
    return {
      title: 'Too many requests',
      message: 'Too many requests in a short time. Wait a few seconds and try again.',
      retryable: true,
    }
  }
  if (error.code === 'rate_limited') {
    return {
      title: 'Too many requests',
      message: 'CoinGecko is rate limiting right now. Give it a few seconds and retry.',
      retryable: true,
    }
  }
  if (error.status >= 500) {
    return {
      title: 'Data source is busy',
      message: error.message || 'The market data source did not answer. Try again in a moment.',
      retryable: true,
    }
  }
  // The API words its 4xx answers for people ("Free limit of 5 watchdogs reached…").
  return {
    title: 'Request failed',
    message: error.message || 'MintLens could not complete that request.',
    retryable: false,
  }
}

function describeWalletError(error: unknown): Problem | null {
  if (error instanceof WalletPausedError) {
    return {
      title: 'Wallet answer missed',
      message: error.maySend
        ? "Your phone paused MintLens while the wallet was open. Check your wallet's activity before you try again: the transaction may have gone through. To prevent this, App settings opens MintLens' App info page, where you can lift its battery restrictions."
        : "Your phone paused MintLens while the wallet was open. Try again. If it keeps happening, App settings opens MintLens' App info page, where you can lift its battery restrictions (Battery saver on Xiaomi).",
      retryable: true,
      batterySettings: true,
    }
  }
  if (isWalletMissing(error)) {
    return {
      title: 'No wallet found',
      message:
        'Install a Mobile Wallet Adapter wallet (Seed Vault Wallet, Phantom, Solflare, or the Solana Fake Wallet for testing) and try again.',
      retryable: true,
    }
  }
  if (isWalletDeclined(error)) {
    return {
      title: 'Declined in wallet',
      message: 'The request was declined in your wallet. Nothing was connected or signed.',
      retryable: true,
    }
  }
  if (isSystemCancel(error)) {
    return {
      title: 'Cancelled',
      message: 'Returned before the wallet answered. Nothing was connected or signed.',
      retryable: true,
    }
  }
  if (isWalletTimeout(error)) {
    return {
      title: 'Wallet did not respond',
      message: 'Communication with your wallet timed out. Open it again and confirm the request.',
      retryable: true,
    }
  }
  if (isWalletSessionClosed(error)) {
    return {
      title: 'Wallet connection interrupted',
      message: 'The connection to your wallet closed before it answered. Open it again and confirm the request.',
      retryable: true,
    }
  }
  if (isNetworkUnsupported(error)) {
    return {
      title: 'Wallet is on another network',
      message:
        'Your wallet does not serve the Solana network this step needs. Phantom: turn on Testnet Mode (Settings → Developer Settings) for devnet, or switch MintLens to Mainnet in Me → Settings.',
      retryable: false,
    }
  }
  if (isWalletAuthFailed(error)) {
    return {
      title: 'Wallet authorization failed',
      message: 'The wallet rejected app authorization. Open your wallet, verify the app identity, and try again.',
      retryable: true,
    }
  }
  if (walletCode(error) === MWA.NOT_SUBMITTED) {
    return {
      title: 'Not sent',
      message: 'The wallet could not send the transaction. Check its activity list, then try again.',
      retryable: true,
    }
  }
  if (isMethodUnsupported(error)) {
    return {
      title: 'Not supported by this wallet',
      message: 'Your wallet cannot do this step. Try again with another Mobile Wallet Adapter wallet.',
      retryable: false,
    }
  }
  if (isWalletError(error) || isSignInUnsupported(error)) {
    return {
      title: 'Wallet error',
      message: 'The wallet could not complete the request. Try again, or use another wallet.',
      retryable: true,
    }
  }
  return null
}

/** Turns anything thrown in the app into words a person can act on. Never returns raw exception text. */
export function describeError(error: unknown): Problem {
  if (error instanceof FriendlyError) return { title: error.title, message: error.message, retryable: true }
  if (error instanceof ApiError) return describeApiError(error)

  logRaw(error)
  const wallet = describeWalletError(error)
  if (wallet) return wallet
  if (error instanceof RpcTimeoutError || field(error, 'name') === 'SolanaError') {
    return {
      title: 'Solana network busy',
      message: 'The Solana network did not answer. Try again in a moment.',
      retryable: true,
    }
  }
  if (error instanceof TypeError && /network request failed/i.test(error.message)) {
    return { title: 'No connection', message: 'Check your connection and try again.', retryable: true }
  }
  return UNEXPECTED
}
