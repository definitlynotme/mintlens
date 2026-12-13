import {
  address as toAddress,
  getBase58Decoder,
  getBase64Encoder,
  getTransactionDecoder,
  signature as toSignature,
  type Address,
  type TransactionError,
} from '@solana/kit'

import type { SolanaClient } from '@/features/cluster/data-access/create-solana-client'
import type { MobileWallet } from '@/features/wallet/data-access/use-wallet-session'
import { api } from '@/lib/api/client'
import type { SwapQuoteResponse } from '@/lib/api/contract'
import { WSOL_MINT } from '@/lib/config'
import { fmtAmount, fromBaseUnits } from '@/lib/format'
import { readRpc } from '@/lib/rpc'

export interface SentSwap {
  signature: string
  /** The last block height at which the transaction can still land, when Jupiter reported it. */
  lastValidBlockHeight: number | null
}

/**
 * Turns a guarded quote into a Jupiter transaction and hands it to the wallet.
 * The API re-checks the risk guard when it builds the transaction, so a client
 * cannot skip the override step for a high-risk token. `getWallet` is called right
 * before signing, so a wallet connected a moment earlier is not asked to authorize again.
 */
export async function executeSwap({
  client,
  getWallet,
  override,
  quote,
  walletAddress,
}: {
  client: SolanaClient
  getWallet: () => Promise<MobileWallet>
  override: boolean
  quote: SwapQuoteResponse
  walletAddress: string
}): Promise<SentSwap> {
  const built = await api.swapBuild({ quote: quote.quote, userPublicKey: walletAddress, override })
  const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(built.transaction))
  const slot = await readRpc((abortSignal) => client.rpc.getSlot({ commitment: 'confirmed' }).send({ abortSignal }), {
    resend: true,
  })
  const minContextSlot = slot > 50n ? slot - 50n : 0n
  const signatureBytes = await (await getWallet()).signAndSendTransactions(transaction, minContextSlot)
  return { signature: getBase58Decoder().decode(signatureBytes), lastValidBlockHeight: built.lastValidBlockHeight }
}

/* ------------------------------------------------------------ funds check */

/**
 * SOL kept back on top of the swap itself: the network fee, a priority fee, and the rent for the
 * token accounts a swap may open (the wrapped-SOL account and the output token's account).
 */
const FEE_RESERVE_LAMPORTS = 10_000_000n
const LIVE = 'the quote and risk check above are live.'

function sol(lamports: bigint): string {
  return fmtAmount(Number(lamports) / 1e9)
}

async function tokenBalance(client: SolanaClient, owner: Address, mint: string): Promise<bigint> {
  const { value } = await readRpc(
    (abortSignal) =>
      client.rpc
        .getTokenAccountsByOwner(owner, { mint: toAddress(mint) }, { commitment: 'confirmed', encoding: 'jsonParsed' })
        .send({ abortSignal }),
    { resend: true },
  )
  return value.reduce((sum, account) => sum + BigInt(account.account.data.parsed.info.tokenAmount.amount), 0n)
}

/**
 * Checks on-chain that the wallet can pay for this swap before the wallet opens: an unfunded
 * swap the user signs can only fail on the network. Returns what is missing in plain words, or
 * null when the balances cover it.
 */
export async function findSwapShortfall({
  client,
  input,
  quote,
  walletAddress,
}: {
  client: SolanaClient
  input: { decimals: number | null; symbol: string }
  quote: SwapQuoteResponse
  walletAddress: string
}): Promise<string | null> {
  if (!/^\d+$/.test(quote.inAmount)) return null
  const owner = toAddress(walletAddress)
  const needed = BigInt(quote.inAmount)
  const paysSol = quote.inputMint === WSOL_MINT
  const [{ value: lamports }, held] = await Promise.all([
    readRpc((abortSignal) => client.rpc.getBalance(owner, { commitment: 'confirmed' }).send({ abortSignal }), {
      resend: true,
    }),
    paysSol ? Promise.resolve(null) : tokenBalance(client, owner, quote.inputMint),
  ])

  if (paysSol) {
    const total = needed + FEE_RESERVE_LAMPORTS
    if (lamports >= total) return null
    return lamports === 0n
      ? `This wallet has 0 SOL on mainnet. Fund it to swap — ${LIVE}`
      : `This wallet has ${sol(lamports)} SOL on mainnet and this swap needs about ${sol(total)} SOL with network fees. Fund it or lower the amount — ${LIVE}`
  }
  if (held !== null && held < needed) {
    const amount = (raw: bigint) =>
      input.decimals !== null ? fmtAmount(fromBaseUnits(raw.toString(), input.decimals)) : raw.toString()
    return `This wallet holds ${amount(held)} ${input.symbol} on mainnet and this swap needs ${amount(needed)} ${input.symbol}. Fund it or lower the amount — ${LIVE}`
  }
  if (lamports < FEE_RESERVE_LAMPORTS) {
    return `This wallet has ${sol(lamports)} SOL on mainnet. Keep about ${sol(FEE_RESERVE_LAMPORTS)} SOL in it for network fees to swap — ${LIVE}`
  }
  return null
}

/* ----------------------------------------------------------- confirmation */

export type SwapOutcome = { status: 'confirmed' } | { status: 'failed'; reason: string } | { status: 'pending' }

const POLL_MS = 2_000
/** How long to follow a swap before handing over to the explorer. */
const FOLLOW_MS = 90_000
/** Jupiter's "slippage tolerance exceeded" program error (0x1771). */
const JUPITER_SLIPPAGE_EXCEEDED = 6001
/** The token program's "insufficient funds" error. */
const TOKEN_INSUFFICIENT_FUNDS = 1

const EXPIRED =
  'The swap expired before Solana processed it, so nothing was traded and no fee was charged. Get a fresh quote and try again.'

function failureReason(error: TransactionError): string {
  if (error === 'InsufficientFundsForFee' || error === 'AccountNotFound') {
    return 'This wallet did not have enough SOL to pay the network fee, so nothing was traded.'
  }
  if (error === 'BlockhashNotFound') return EXPIRED
  if (typeof error === 'object') {
    if ('InsufficientFundsForRent' in error) {
      return 'This wallet did not have enough SOL to open the token account the swap needs. Nothing was traded; only the network fee was charged.'
    }
    if ('InstructionError' in error) {
      const cause = error.InstructionError[1]
      const code = typeof cause === 'object' && cause !== null && 'Custom' in cause ? Number(cause.Custom) : null
      if (code === JUPITER_SLIPPAGE_EXCEEDED) {
        return 'The price moved past your slippage tolerance before the swap landed, so Solana cancelled it. Only the network fee was charged. Get a fresh quote and try again.'
      }
      if (code === TOKEN_INSUFFICIENT_FUNDS) {
        return 'The wallet did not hold enough of the token for this swap. Nothing was traded; only the network fee was charged.'
      }
    }
  }
  return 'Solana rejected the swap, so nothing was traded. Only the network fee was charged.'
}

/** Waits `ms`, or less when `signal` aborts first. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish)
  })
}

/**
 * Follows a sent swap until Solana confirms it, rejects it, or it can no longer land. After
 * about a minute and a half without an answer it reports "pending" and the screen points to the
 * explorer. A poll that fails in transit is simply asked again on the next tick.
 */
export async function followSwap({
  client,
  lastValidBlockHeight,
  signal,
  signature,
}: SentSwap & { client: SolanaClient; signal: AbortSignal }): Promise<SwapOutcome> {
  const id = toSignature(signature)
  const startedAt = Date.now()
  const lookUp = async (searchTransactionHistory: boolean): Promise<SwapOutcome | null> => {
    const { value } = await readRpc(
      (abortSignal) => client.rpc.getSignatureStatuses([id], { searchTransactionHistory }).send({ abortSignal }),
      { signal },
    )
    const status = value[0]
    if (!status) return null
    if (status.err) return { status: 'failed', reason: failureReason(status.err) }
    return status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized'
      ? { status: 'confirmed' }
      : null
  }

  while (!signal.aborted && Date.now() - startedAt < FOLLOW_MS) {
    try {
      const outcome = await lookUp(false)
      if (outcome) return outcome
      if (lastValidBlockHeight !== null) {
        const height = await readRpc(
          (abortSignal) => client.rpc.getBlockHeight({ commitment: 'confirmed' }).send({ abortSignal }),
          { signal },
        )
        // Past its last valid block the transaction can never land; look once more in full history first.
        if (height > BigInt(lastValidBlockHeight)) {
          return (await lookUp(true)) ?? { status: 'failed', reason: EXPIRED }
        }
      }
    } catch {
      // No answer this time (a dropped connection, a rate limit): ask again on the next tick.
    }
    await pause(POLL_MS, signal)
  }
  return { status: 'pending' }
}
