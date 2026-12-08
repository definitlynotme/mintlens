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
import { api } from '@/lib/api/client'
import type { XRayResponse } from '@/lib/api/contract'
import { recordStamp, type StampRecord } from '@/lib/storage'

export type StampCluster = 'devnet' | 'mainnet'

/** Memo transactions cost one signature (5,000 lamports); keep a small margin. */
const MIN_FEE_LAMPORTS = 10_000n

export class InsufficientSolError extends Error {
  readonly cluster: StampCluster

  constructor(cluster: StampCluster) {
    super(
      cluster === 'devnet'
        ? 'This wallet has no devnet SOL to pay the network fee.'
        : 'This wallet needs a little SOL to pay the network fee.',
    )
    this.name = 'InsufficientSolError'
    this.cluster = cluster
  }
}

export function explorerTxUrl(signature: string, cluster: StampCluster): string {
  return `https://explorer.solana.com/tx/${signature}${cluster === 'devnet' ? '?cluster=devnet' : ''}`
}

/**
 * Writes the current verdict on-chain as a Memo signed by the user's wallet.
 *
 * - Devnet, relayer available: the wallet only signs (`sign_transactions`), the MintLens
 *   relayer pays the fee and broadcasts — works with a brand-new, empty wallet.
 * - Otherwise: the wallet signs and sends (`sign_and_send_transactions`) and pays the fee itself.
 */
export async function executeStamp({
  client,
  cluster,
  wallet,
  walletAddress,
  xray,
}: {
  client: SolanaClient
  cluster: StampCluster
  wallet: MobileWallet
  walletAddress: string
  xray: XRayResponse
}): Promise<StampRecord> {
  const prepared = await api.stampPrepare({ wallet: walletAddress, mint: xray.mint, cluster })
  const codec = { decode: getTransactionDecoder(), encode: getTransactionEncoder() }
  const transaction = codec.decode.decode(getBase64Encoder().encode(prepared.transaction))

  let signature: string
  let explorerUrl: string

  if (prepared.sponsored) {
    const signed = await wallet.signTransactions(transaction)
    const wire = getBase64Decoder().decode(codec.encode.encode(signed))
    const submitted = await api.stampSubmit({ transaction: wire, ticket: prepared.ticket })
    signature = submitted.signature
    explorerUrl = submitted.explorerUrl
  } else {
    const [{ value: balance }, slot] = await Promise.all([
      client.rpc.getBalance(toAddress(walletAddress), { commitment: 'confirmed' }).send(),
      client.rpc.getSlot({ commitment: 'confirmed' }).send(),
    ])
    if (balance < MIN_FEE_LAMPORTS) throw new InsufficientSolError(cluster)
    // A lower bound a little behind the tip, so a wallet RPC node that lags slightly still accepts it.
    const minContextSlot = slot > 50n ? slot - 50n : 0n
    const signatureBytes = await wallet.signAndSendTransactions(transaction, minContextSlot)
    signature = getBase58Decoder().decode(signatureBytes)
    explorerUrl = explorerTxUrl(signature, cluster)
  }

  const record = {
    mint: xray.mint,
    symbol: xray.token.symbol,
    verdict: xray.risk.verdict,
    score: xray.risk.score,
    signature,
    cluster,
    explorerUrl,
    sponsored: prepared.sponsored,
  }
  recordStamp(record)
  return { ...record, at: Date.now() }
}
