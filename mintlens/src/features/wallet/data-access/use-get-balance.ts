import type { Address } from '@solana/kit'
import { useQuery } from '@tanstack/react-query'

import { useAppCluster } from '@/features/cluster/data-access/cluster-provider'
import { readRpc, RPC_QUERY_RETRY } from '@/lib/rpc'

export function useGetBalance(address: Address) {
  const { client, cluster } = useAppCluster()

  return useQuery({
    // Often the first read after a wallet round trip: wait for the foreground, then back off and retry.
    queryFn: ({ signal }) =>
      readRpc((abortSignal) => client.rpc.getBalance(address, { commitment: 'confirmed' }).send({ abortSignal }), {
        signal,
      }),
    queryKey: ['get-balance', cluster.id, cluster.url, address],
    ...RPC_QUERY_RETRY,
  })
}
