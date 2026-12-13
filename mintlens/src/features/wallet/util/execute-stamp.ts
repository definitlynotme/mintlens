import {
  address as toAddress,
  getBase58Decoder,
  getBase64Decoder,
  getBase64Encoder,
  getTransactionDecoder,
  getTransactionEncoder,
} from '@solana/kit'

import type { SolanaClient } from '@/features/cluster/data-access/create-solana-client'
import type { MobileWallet } from '@/features/wallet/data-access/use-wallet-session'
import { api, ApiError } from '@/lib/api/client'
import type { RiskVerdict, StampPrepareResponse, XRayResponse } from '@/lib/api/contract'
import { FriendlyError, isMethodUnsupported, isNetworkUnsupported, isWalletStop } from '@/lib/errors'
import { readRpc } from '@/lib/rpc'
import { recordStamp, type StampRecord } from '@/lib/storage'
import { verdictLabel } from '@/lib/theme'

export type StampCluster = 'devnet' | 'mainnet'

/** Memo transactions cost one signature (5,000 lamports); keep a small margin. */
const MIN_FEE_LAMPORTS = 10_000n

export class InsufficientSolError extends FriendlyError {
  readonly cluster: StampCluster
  constructor(cluster: StampCluster) {
    super(
      'Not enough SOL',
      cluster === 'mainnet'
        ? 'This wallet needs a little SOL to pay the network fee.'
        : 'This wallet has no devnet SOL to pay the network fee.',
    )
    this.name = 'InsufficientSolError'
    this.cluster = cluster
  }
}

/** A known refusal before broadcast. Only a new, explicit tap may change the fee payer. */
export class StampSponsorshipError extends FriendlyError {
  constructor(reason: string) {
    super('Free stamp unavailable', reason)
    this.name = 'StampSponsorshipError'
  }
}

export function explorerTxUrl(signature: string, cluster: StampCluster): string {
  return `https://explorer.solana.com/tx/${signature}${cluster === 'devnet' ? '?cluster=devnet' : ''}`
}

/**
 * The memo as the API writes it, from the scan on screen. The API words it from its own latest scan
 * when the stamp is prepared, so the verdict or the time can differ from this preview.
 */
export function memoPreview(xray: XRayResponse): string {
  const symbol = xray.token.symbol.replace(/[^\x20-\x7E]/g, '').slice(0, 12) || 'TOKEN'
  return `MintLens X-Ray | ${symbol} ${xray.mint} | ${verdictLabel(xray.risk.verdict)} ${xray.risk.score}/100 | ${xray.fetchedAt.slice(0, 19)}Z`
}

const MEMO_VERDICT: Record<string, RiskVerdict> = {
  'LOW RISK': 'SAFE',
  CAUTION: 'CAUTION',
  'HIGH RISK': 'DANGER',
  UNKNOWN: 'UNKNOWN',
}

/** Reads the verdict and score the API actually wrote into the memo. */
function signedVerdict(memo: string): { verdict: RiskVerdict; score: number } | null {
  const match = /\| (LOW RISK|CAUTION|HIGH RISK|UNKNOWN) (\d{1,3})\/100 \|/.exec(memo)
  return match ? { verdict: MEMO_VERDICT[match[1]], score: Number(match[2]) } : null
}

/** The relayer's daily allowance of free stamps ran out (when the stamp was prepared, or when it was sent). */
function isStampQuota(error: unknown): error is ApiError {
  return error instanceof ApiError && error.code === 'stamp_quota'
}

async function signAndSend({
  client,
  cluster,
  getWallet,
  prepared,
  walletAddress,
}: {
  client: SolanaClient
  cluster: StampCluster
  getWallet: () => Promise<MobileWallet>
  prepared: StampPrepareResponse
  walletAddress: string
}): Promise<{ explorerUrl: string; signature: string }> {
  const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(prepared.transaction))
  const [{ value: balance }, slot] = await Promise.all([
    readRpc(
      (abortSignal) =>
        client.rpc.getBalance(toAddress(walletAddress), { commitment: 'confirmed' }).send({ abortSignal }),
      { resend: true },
    ),
    readRpc((abortSignal) => client.rpc.getSlot({ commitment: 'confirmed' }).send({ abortSignal }), { resend: true }),
  ])
  if (balance < MIN_FEE_LAMPORTS) throw new InsufficientSolError(cluster)
  // A lower bound a little behind the tip, so a wallet RPC node that lags slightly still accepts it.
  const minContextSlot = slot > 50n ? slot - 50n : 0n
  const signatureBytes = await (await getWallet()).signAndSendTransactions(transaction, minContextSlot)
  const signature = getBase58Decoder().decode(signatureBytes)
  return { signature, explorerUrl: explorerTxUrl(signature, cluster) }
}

/** A request has one network and one payer. Never turn a failed signature into a paid retry. */
export async function executeStamp({
  client,
  cluster,
  getWallet,
  selfPay = false,
  sponsorCluster = 'devnet',
  walletAddress,
  xray,
}: {
  client: SolanaClient
  cluster: StampCluster
  getWallet: () => Promise<MobileWallet>
  selfPay?: boolean
  sponsorCluster?: StampCluster
  walletAddress: string
  xray: XRayResponse
}): Promise<StampRecord> {
  if (!selfPay && cluster !== sponsorCluster) {
    throw new FriendlyError('Network mismatch', 'Switch MintLens and your wallet to the sponsored network first.')
  }

  let prepared: StampPrepareResponse
  try {
    prepared = await api.stampPrepare({
      wallet: walletAddress,
      mint: xray.mint,
      cluster,
      ...(selfPay ? { selfPay: true } : {}),
    })
  } catch (failure) {
    if (!selfPay && isStampQuota(failure)) throw new StampSponsorshipError(failure.message)
    throw failure
  }
  if (prepared.cluster !== cluster) {
    throw new FriendlyError(
      'Network changed',
      'The stamp is for a different network. Close this sheet and check your settings.',
    )
  }
  if (!selfPay && prepared.sponsored === false) {
    throw new StampSponsorshipError('The relayer cannot cover this stamp right now. No fee was charged.')
  }
  if (prepared.sponsored !== !selfPay || (prepared.feePayer === walletAddress) !== selfPay) {
    throw new FriendlyError('Fee payer changed', 'The fee payer did not match your choice. No signature was requested.')
  }

  let sent: { explorerUrl: string; signature: string }
  if (selfPay) {
    sent = await signAndSend({ client, cluster, getWallet, prepared, walletAddress })
  } else {
    const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(prepared.transaction))
    const wallet = await getWallet()
    let signed: typeof transaction
    try {
      signed = await wallet.signTransactions(transaction)
    } catch (failure) {
      if (isWalletStop(failure) || isNetworkUnsupported(failure) || !isMethodUnsupported(failure)) throw failure
      throw new StampSponsorshipError(
        'This wallet cannot sign without sending. Try another wallet or pay the network fee yourself.',
      )
    }
    const wire = getBase64Decoder().decode(getTransactionEncoder().encode(signed))
    try {
      sent = await api.stampSubmit({ transaction: wire, ticket: prepared.ticket })
    } catch (failure) {
      if (isStampQuota(failure)) throw new StampSponsorshipError(failure.message)
      throw failure
    }
  }

  const written = signedVerdict(prepared.memo)
  const record = {
    mint: xray.mint,
    symbol: xray.token.symbol,
    verdict: written?.verdict ?? xray.risk.verdict,
    score: written?.score ?? xray.risk.score,
    signature: sent.signature,
    // Where it landed: the sponsored network, or the wallet's own for a stamp it paid for.
    cluster: prepared.cluster,
    explorerUrl: sent.explorerUrl,
    sponsored: prepared.sponsored,
    wallet: walletAddress,
    memo: prepared.memo,
  }
  recordStamp(record)
  return { ...record, at: Date.now() }
}
