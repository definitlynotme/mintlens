import { hasSeekerGenesisToken } from '@solana-mobile/skr-genesis-token'
import type { Address } from '@solana/kit'
import { useQuery, useQueryClient } from '@tanstack/react-query'

import { useMainnetRpc } from '@/features/wallet/data-access/mainnet-rpc'
import { fetchSeekerProfile, readSeekerFacts, rememberSeekerFacts } from '@/features/wallet/data-access/seeker-profile'
import { readRpc, RPC_QUERY_RETRY } from '@/lib/rpc'

/**
 * Whether the wallet holds a Seeker Genesis Token. Shows the last answer at once, then asks the MintLens server
 * (cached there for a day), and reads mainnet from the phone only when the server cannot tell.
 */
export function useHasSeekerGenesisToken(address: Address | null | undefined) {
  const { rpc, url } = useMainnetRpc()
  const queryClient = useQueryClient()
  return useQuery({
    enabled: Boolean(address),
    queryFn: async ({ signal }) => {
      const target = address as Address
      const profile = await fetchSeekerProfile(queryClient, target)
      const held = profile?.sgt
        ? profile.sgt.length > 0
        : await readRpc((abortSignal) => hasSeekerGenesisToken(rpc, target, { abortSignal }), { signal })
      rememberSeekerFacts(target, { sgt: { held, at: Date.now() } })
      return held
    },
    queryKey: ['has-seeker-genesis-token', address ?? '', url],
    initialData: () => (address ? readSeekerFacts(address).sgt?.held : undefined),
    initialDataUpdatedAt: () => (address ? readSeekerFacts(address).sgt?.at : undefined),
    staleTime: 60 * 60 * 1000,
    ...RPC_QUERY_RETRY,
  })
}
