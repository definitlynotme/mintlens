import { createSolanaRpc } from '@solana/kit'

import { useAppCluster } from '@/features/cluster/data-access/cluster-provider'

/** The built-in public endpoint, used until the mainnet RPC is changed in Settings. */
export const PUBLIC_MAINNET_RPC_URL = 'https://api.mainnet-beta.solana.com'

export type MainnetRpc = ReturnType<typeof createSolanaRpc>

const clients = new Map<string, MainnetRpc>()

/** One client per endpoint, so a lookup reuses its connection instead of building a client each time. */
export function mainnetRpcFor(url: string): MainnetRpc {
  let rpc = clients.get(url)
  if (!rpc) {
    rpc = createSolanaRpc(url)
    clients.set(url, rpc)
  }
  return rpc
}

/**
 * `.skr` names and Seeker Genesis Tokens live on mainnet no matter which cluster the app targets.
 * They are read through the mainnet endpoint set in Settings (the public one by default), so a
 * private RPC entered there also serves these lookups. `url` belongs in query keys: changing the
 * endpoint asks again.
 */
export function useMainnetRpc(): { rpc: MainnetRpc; url: string } {
  const { clusters } = useAppCluster()
  const url = clusters.find((cluster) => cluster.id === 'solana:mainnet')?.url || PUBLIC_MAINNET_RPC_URL
  return { rpc: mainnetRpcFor(url), url }
}
