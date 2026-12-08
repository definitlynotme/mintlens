import { getBase58Decoder, getBase64Encoder, getTransactionDecoder } from '@solana/kit'

import type { SolanaClient } from '@/features/cluster/data-access/create-solana-client'
import type { MobileWallet } from '@/features/wallet/data-access/use-wallet-session'
import { api } from '@/lib/api/client'
import type { SwapQuoteResponse } from '@/lib/api/contract'

/**
 * Turns a guarded quote into a Jupiter transaction and hands it to the wallet.
 * The API re-checks the risk guard when it builds the transaction, so a client
 * cannot skip the override step for a high-risk token.
 */
export async function executeSwap({
  client,
  override,
  quote,
  wallet,
  walletAddress,
}: {
  client: SolanaClient
  override: boolean
  quote: SwapQuoteResponse
  wallet: MobileWallet
  walletAddress: string
}): Promise<string> {
  const built = await api.swapBuild({ quote: quote.quote, userPublicKey: walletAddress, override })
  const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(built.transaction))
  const slot = await client.rpc.getSlot({ commitment: 'confirmed' }).send()
  const minContextSlot = slot > 50n ? slot - 50n : 0n
  const signatureBytes = await wallet.signAndSendTransactions(transaction, minContextSlot)
  return getBase58Decoder().decode(signatureBytes)
}
