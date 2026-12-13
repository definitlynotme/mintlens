import { getPrimarySkrDomain, getSkrDomains } from '@solana-mobile/skr-domain'
import { address as toAddress, isAddress, type Address } from '@solana/kit'
import { useQuery, useQueryClient } from '@tanstack/react-query'

import { type MainnetRpc, useMainnetRpc } from '@/features/wallet/data-access/mainnet-rpc'
import { fetchSeekerProfile, readSeekerFacts, rememberSeekerFacts } from '@/features/wallet/data-access/seeker-profile'
import { readRpc, RPC_QUERY_RETRY } from '@/lib/rpc'

export interface SkrName {
  /** The wallet's `.skr` name: the primary one it picked, or else the first one it holds, alphabetically. */
  name: string
  /** True when the wallet picked this name as its primary name. */
  primary: boolean
  /** How many other `.skr` names the wallet holds, when it picked no primary name. */
  others: number
}

/** Listing the names a wallet holds scans the name service program, so it gets a longer deadline. */
const OWNED_NAMES_TIMEOUT_MS = 20_000

/**
 * Looks up the `.skr` identity of a wallet on mainnet. Most Seeker owners never pick a primary name,
 * so when there is none this falls back to the names the wallet holds. Resolves to null only when
 * both reads answered and found nothing; a read that fails throws, so a failure never reads as "no name".
 */
export async function lookUpSkrName(rpc: MainnetRpc, owner: Address, signal?: AbortSignal): Promise<SkrName | null> {
  const primary = await readRpc((abortSignal) => getPrimarySkrDomain(rpc, owner, { abortSignal }), { signal })
  if (primary) return { name: primary, primary: true, others: 0 }
  const owned = await readRpc((abortSignal) => getSkrDomains(rpc, owner, { abortSignal }), {
    signal,
    timeoutMs: OWNED_NAMES_TIMEOUT_MS,
  })
  const names = [...owned].sort()
  return names.length > 0 ? { name: names[0], primary: false, others: names.length - 1 } : null
}

/**
 * The one source of a wallet's `.skr` name for every screen (Me, the header wallet chip, wallet
 * audits). `data` is undefined while unknown, null when the wallet holds no `.skr` name.
 * Shows the last answer at once, then asks the MintLens server (cached there for a day); the phone
 * reads mainnet itself only when the server could not finish the lookup.
 */
export function useSkrName(walletAddress: string | null | undefined) {
  const owner = walletAddress && isAddress(walletAddress) ? toAddress(walletAddress) : null
  const { rpc, url } = useMainnetRpc()
  const queryClient = useQueryClient()
  return useQuery({
    enabled: owner !== null,
    queryFn: async ({ signal }) => {
      const wallet = owner as Address
      const profile = await fetchSeekerProfile(queryClient, wallet)
      // The server's "no name" counts only when it could read both the primary name and the names held.
      const name =
        profile && (profile.skrName || profile.skrNameLookup === 'full')
          ? profile.skrName
          : await lookUpSkrName(rpc, wallet, signal)
      rememberSeekerFacts(wallet, { skr: { name, at: Date.now() } })
      return name
    },
    queryKey: ['skr-name', owner, url],
    initialData: () => (owner ? readSeekerFacts(owner).skr?.name : undefined),
    initialDataUpdatedAt: () => (owner ? readSeekerFacts(owner).skr?.at : undefined),
    // Names rarely change, and the fallback is a slow program scan on the public RPC: keep answers for hours.
    staleTime: 6 * 60 * 60 * 1000,
    gcTime: 24 * 60 * 60 * 1000,
    ...RPC_QUERY_RETRY,
  })
}
