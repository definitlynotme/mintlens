import {
  address as toAddress,
  getAddressEncoder,
  getBase58Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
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
import { FriendlyError } from '@/lib/errors'
import { fmtAmount, fromBaseUnits } from '@/lib/format'
import { readRpc } from '@/lib/rpc'

export interface SentSwap {
  signature: string
  /** The last block height at which the transaction can still land, when Jupiter reported it. */
  lastValidBlockHeight: number | null
}

/* ----------------------------------------------------- pre-sign check */

const SYSTEM_PROGRAM = '11111111111111111111111111111111'
const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111'
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
const ASSOCIATED_TOKEN_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
const JUPITER_V6_PROGRAM = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'
const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'
const MEMO_LEGACY_PROGRAM = 'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo'
const LIGHTHOUSE_PROGRAM = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95'

/** Top-level programs permitted in a Jupiter swap transaction built for MintLens. */
export const ALLOWED_SWAP_PROGRAMS: ReadonlySet<string> = new Set([
  SYSTEM_PROGRAM,
  COMPUTE_BUDGET_PROGRAM,
  TOKEN_PROGRAM,
  TOKEN_2022_PROGRAM,
  ASSOCIATED_TOKEN_PROGRAM,
  JUPITER_V6_PROGRAM,
  MEMO_PROGRAM,
  MEMO_LEGACY_PROGRAM,
  LIGHTHOUSE_PROGRAM,
])

/** Jupiter v6 Anchor instruction discriminators (first 8 bytes of sha256("global:<name>")). */
const JUP_EXACT_IN_ROUTES = new Set([
  'e517cb977ae3ad2a', // route
  'c1209b3341d69c81', // shared_accounts_route
])
const JUP_LEDGER_ROUTES = new Set([
  '96564774a75d0e68', // route_with_token_ledger
  'e6798f50779f6aaa', // shared_accounts_route_with_token_ledger
])
const JUP_SET_LEDGER = 'e455b9704e4f4d02' // set_token_ledger

/** Safe top-level SPL Token / Token-2022 housekeeping opcodes (never raw Transfer/Approve/SetAuthority). */
const ALLOWED_TOKEN_OPCODES = new Set([
  1, // InitializeAccount
  9, // CloseAccount
  16, // InitializeAccount2
  17, // SyncNative
  18, // InitializeAccount3
])

export class SwapVerificationError extends FriendlyError {
  constructor(reason: string) {
    super('Swap check failed', reason)
    this.name = 'SwapVerificationError'
  }
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0')
  return out
}

function dataViewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

async function derivedAtas(owner: string, mint: string): Promise<string[]> {
  const enc = getAddressEncoder()
  const ownerBytes = enc.encode(toAddress(owner))
  const mintBytes = enc.encode(toAddress(mint))
  const ataProgram = toAddress(ASSOCIATED_TOKEN_PROGRAM)
  const [spl, t22] = await Promise.all([
    getProgramDerivedAddress({
      programAddress: ataProgram,
      seeds: [ownerBytes, enc.encode(toAddress(TOKEN_PROGRAM)), mintBytes],
    }),
    getProgramDerivedAddress({
      programAddress: ataProgram,
      seeds: [ownerBytes, enc.encode(toAddress(TOKEN_2022_PROGRAM)), mintBytes],
    }),
  ])
  return [String(spl[0]), String(t22[0])]
}

function sealedExpiryMs(sealedQuote: unknown): number | null {
  if (!sealedQuote || typeof sealedQuote !== 'object') return null
  const seal = (sealedQuote as Record<string, unknown>)._mintlens as Record<string, unknown> | undefined
  const expiry = Number(seal?.expiry)
  return Number.isFinite(expiry) && expiry > 0 ? expiry * 1000 : null
}

/**
 * Verifies a built swap transaction locally before handing it to Mobile Wallet Adapter:
 *  1) Quote is not blocked by the risk guard and has not expired.
 *  2) The fee payer and sole required signer is `walletAddress`.
 *  3) Every top-level instruction calls an allowlisted Solana / Jupiter program, including a Jupiter swap.
 *  4) The target input and output assets (mints or the user's derived ATAs) are present in the transaction.
 *  5) SOL wrap transfers, CloseAccount destinations, and Jupiter swap amounts/slippage/fees match the quote.
 */
export async function verifySwapTransaction({
  now = Date.now(),
  quote,
  transactionBase64,
  walletAddress,
}: {
  now?: number
  quote: SwapQuoteResponse
  transactionBase64: string
  walletAddress: string
}): Promise<ReturnType<ReturnType<typeof getTransactionDecoder>['decode']>> {
  if (quote.guard.blocked) {
    throw new SwapVerificationError('This buy is paused by the risk guard and cannot be signed.')
  }
  const expiryMs = sealedExpiryMs(quote.quote)
  if (expiryMs !== null && expiryMs < now) {
    throw new SwapVerificationError('This quote expired before signing. Get a fresh quote and try again.')
  }
  if (!/^[1-9]\d{0,19}$/.test(quote.inAmount) || !/^\d{1,20}$/.test(quote.minOutAmount)) {
    throw new SwapVerificationError('The quote amounts are malformed. Get a fresh quote.')
  }

  const expectedIn = BigInt(quote.inAmount)
  const expectedMinOut = BigInt(quote.minOutAmount)

  let transaction: ReturnType<ReturnType<typeof getTransactionDecoder>['decode']>
  let msg: ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>['decode']>
  try {
    transaction = getTransactionDecoder().decode(getBase64Encoder().encode(transactionBase64))
    msg = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes)
  } catch {
    throw new SwapVerificationError('Could not read the swap transaction returned by routing. Nothing was signed.')
  }

  if (!('instructions' in msg)) {
    throw new SwapVerificationError('Unsupported transaction message version. Nothing was signed.')
  }
  const accounts = msg.staticAccounts.map((a) => String(a))
  if (accounts.length === 0 || accounts[0] !== walletAddress) {
    throw new SwapVerificationError('Transaction fee payer does not match your connected wallet. Nothing was signed.')
  }
  if (msg.header.numSignerAccounts !== 1) {
    throw new SwapVerificationError('Transaction requested unexpected extra signers. Nothing was signed.')
  }

  const [inputAtas, outputAtas, wsolAtas] = await Promise.all([
    derivedAtas(walletAddress, quote.inputMint),
    derivedAtas(walletAddress, quote.outputMint),
    quote.inputMint === WSOL_MINT ? derivedAtas(walletAddress, WSOL_MINT) : Promise.resolve([]),
  ])
  const accountSet = new Set(accounts)
  const hasInputAsset = accountSet.has(quote.inputMint) || inputAtas.some((ata) => accountSet.has(ata))
  const hasOutputAsset = accountSet.has(quote.outputMint) || outputAtas.some((ata) => accountSet.has(ata))
  if (!hasInputAsset || !hasOutputAsset) {
    throw new SwapVerificationError(
      'Transaction accounts do not match the expected input and output tokens. Nothing was signed.',
    )
  }

  const wsolAtaSet = new Set(wsolAtas)
  let totalSolTransfer = 0n
  let sawJupiterSwap = false

  for (const ix of msg.instructions) {
    const programId = accounts[ix.programAddressIndex]
    if (!programId || !ALLOWED_SWAP_PROGRAMS.has(programId)) {
      throw new SwapVerificationError(
        `Transaction calls an unexpected program (${programId ?? 'lookup-table'}). Nothing was signed.`,
      )
    }
    const data = ix.data ? new Uint8Array(ix.data) : new Uint8Array(0)
    const ixAccounts = ix.accountIndices ?? []

    if (programId === SYSTEM_PROGRAM) {
      if (data.length < 4) {
        throw new SwapVerificationError('Transaction contains an unreadable System Program instruction.')
      }
      const opcode = dataViewOf(data).getUint32(0, true)
      if (opcode !== 2 || data.length < 12) {
        throw new SwapVerificationError('Transaction contains an unexpected System Program action. Nothing was signed.')
      }
      if (quote.inputMint !== WSOL_MINT) {
        throw new SwapVerificationError('Non-SOL swap attempted to transfer SOL directly. Nothing was signed.')
      }
      const from = accounts[ixAccounts[0]]
      const to = accounts[ixAccounts[1]]
      if (from !== walletAddress || !to || !wsolAtaSet.has(to)) {
        throw new SwapVerificationError('SOL transfer destination is not your wrapped-SOL account. Nothing was signed.')
      }
      totalSolTransfer += dataViewOf(data).getBigUint64(4, true)
      if (totalSolTransfer > expectedIn) {
        throw new SwapVerificationError('Transaction transfers more SOL than the quoted amount. Nothing was signed.')
      }
    } else if (programId === TOKEN_PROGRAM || programId === TOKEN_2022_PROGRAM) {
      const opcode = data.length > 0 ? data[0] : -1
      if (!ALLOWED_TOKEN_OPCODES.has(opcode)) {
        throw new SwapVerificationError('Transaction contains an unexpected token instruction. Nothing was signed.')
      }
      if (opcode === 9) {
        // CloseAccount: destination (index 1) must return rent back to the user's wallet.
        const dest = accounts[ixAccounts[1]]
        if (dest !== walletAddress) {
          throw new SwapVerificationError('Token account closure sends rent to another address. Nothing was signed.')
        }
      }
    } else if (programId === JUPITER_V6_PROGRAM) {
      if (data.length < 8) {
        throw new SwapVerificationError('Transaction contains a truncated Jupiter instruction. Nothing was signed.')
      }
      const disc = bytesToHex(data.subarray(0, 8))
      if (disc === JUP_SET_LEDGER) continue
      if (JUP_EXACT_IN_ROUTES.has(disc)) {
        if (data.length < 8 + 19) {
          throw new SwapVerificationError('Jupiter swap instruction is truncated. Nothing was signed.')
        }
        const view = dataViewOf(data)
        const base = data.length - 19
        const txIn = view.getBigUint64(base, true)
        const txQuotedOut = view.getBigUint64(base + 8, true)
        const txSlippageBps = view.getUint16(base + 16, true)
        const txPlatformFeeBps = data[base + 18]
        if (txIn !== expectedIn) {
          throw new SwapVerificationError(
            'Swap input amount does not match the quote you reviewed. Nothing was signed.',
          )
        }
        if (txQuotedOut < expectedMinOut) {
          throw new SwapVerificationError('Swap output amount is below your quoted minimum. Nothing was signed.')
        }
        if (txSlippageBps > quote.guard.slippageBps) {
          throw new SwapVerificationError('Swap slippage exceeds the limit you reviewed. Nothing was signed.')
        }
        if (txPlatformFeeBps !== 0) {
          throw new SwapVerificationError('Transaction added an unexpected platform fee. Nothing was signed.')
        }
        sawJupiterSwap = true
      } else if (JUP_LEDGER_ROUTES.has(disc)) {
        if (data.length < 8 + 11) {
          throw new SwapVerificationError('Jupiter swap instruction is truncated. Nothing was signed.')
        }
        const view = dataViewOf(data)
        const base = data.length - 11
        const txQuotedOut = view.getBigUint64(base, true)
        const txSlippageBps = view.getUint16(base + 8, true)
        const txPlatformFeeBps = data[base + 10]
        if (txQuotedOut < expectedMinOut) {
          throw new SwapVerificationError('Swap output amount is below your quoted minimum. Nothing was signed.')
        }
        if (txSlippageBps > quote.guard.slippageBps) {
          throw new SwapVerificationError('Swap slippage exceeds the limit you reviewed. Nothing was signed.')
        }
        if (txPlatformFeeBps !== 0) {
          throw new SwapVerificationError('Transaction added an unexpected platform fee. Nothing was signed.')
        }
        sawJupiterSwap = true
      } else {
        throw new SwapVerificationError('Transaction contains an unsupported Jupiter instruction. Nothing was signed.')
      }
    }
  }

  if (!sawJupiterSwap) {
    throw new SwapVerificationError('Transaction does not contain a verified Jupiter swap. Nothing was signed.')
  }
  return transaction
}

/**
 * Turns a guarded quote into a Jupiter transaction, verifies wallet, assets, amounts and programs locally,
 * and only then hands it to the wallet. The API also re-checks the risk guard when building.
 */
export async function executeSwap({
  client,
  expectedIntent,
  getWallet,
  now = Date.now(),
  override,
  quote,
  walletAddress,
}: {
  client: SolanaClient
  expectedIntent?: { inAmount: string; inputMint: string; outputMint: string }
  getWallet: () => Promise<MobileWallet>
  now?: number
  override: boolean
  quote: SwapQuoteResponse
  walletAddress: string
}): Promise<SentSwap> {
  if (quote.guard.blocked) {
    throw new SwapVerificationError('This buy is paused by the risk guard and cannot be signed.')
  }
  if (
    expectedIntent &&
    (quote.inputMint !== expectedIntent.inputMint ||
      quote.outputMint !== expectedIntent.outputMint ||
      quote.inAmount !== expectedIntent.inAmount)
  ) {
    throw new SwapVerificationError(
      'The quote no longer matches your selected token and amount. Get a fresh quote before signing.',
    )
  }
  const expiryMs = sealedExpiryMs(quote.quote)
  if (expiryMs !== null && expiryMs < now) {
    throw new SwapVerificationError('This quote expired before building. Get a fresh quote and try again.')
  }
  const built = await api.swapBuild({ quote: quote.quote, userPublicKey: walletAddress, override })
  const transaction = await verifySwapTransaction({
    now,
    quote,
    transactionBase64: built.transaction,
    walletAddress,
  })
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
