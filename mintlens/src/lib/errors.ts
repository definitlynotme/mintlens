import { ApiError } from '@/lib/api/client'

function field(error: unknown, key: 'code' | 'message'): string {
  if (error !== null && typeof error === 'object' && key in error) {
    return String((error as Record<string, unknown>)[key] ?? '')
  }
  return key === 'message' && typeof error === 'string' ? error : ''
}

/** True when the user backed out of a wallet prompt — not an error worth shouting about. */
export function isUserCancel(error: unknown): boolean {
  const code = field(error, 'code')
  const message = field(error, 'message')
  return (
    code === 'ERROR_ASSOCIATION_CANCELLED' ||
    /CancellationException|cancell?ed by user|request declined|user declined|user rejected/i.test(message) ||
    /cancell?ed by user/i.test(code)
  )
}

export function isWalletMissing(error: unknown): boolean {
  return (
    field(error, 'code') === 'ERROR_WALLET_NOT_FOUND' ||
    /no installed wallet|wallet not found/i.test(field(error, 'message'))
  )
}

export interface Problem {
  title: string
  message: string
  /** Whether trying again can reasonably help. */
  retryable: boolean
}

/** Turns anything thrown in the app into words a person can act on. */
export function describeError(error: unknown): Problem {
  if (error instanceof ApiError) {
    if (error.code === 'not_configured') {
      return {
        title: 'API endpoint not set',
        message: 'Set the MintLens API endpoint in Me → Settings.',
        retryable: false,
      }
    }
    if (error.code === 'network' || error.code === 'timeout') {
      return { title: 'No connection', message: error.message, retryable: true }
    }
    if (error.status === 404) {
      return {
        title: 'Nothing found',
        message: error.message || 'CoinGecko has no data for this address yet.',
        retryable: false,
      }
    }
    if (error.status === 429 || error.code === 'rate_limited') {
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
    return { title: 'Request failed', message: error.message, retryable: false }
  }
  if (isWalletMissing(error)) {
    return {
      title: 'No wallet found',
      message:
        'Install a Mobile Wallet Adapter wallet (Seed Vault Wallet, Phantom, Solflare, or the Solana Fake Wallet for testing) and try again.',
      retryable: true,
    }
  }
  if (isUserCancel(error)) {
    return { title: 'Cancelled', message: 'The wallet request was dismissed.', retryable: true }
  }
  const message = field(error, 'message')
  return { title: 'Something went wrong', message: message || 'Unknown error.', retryable: true }
}
