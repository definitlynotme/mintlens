import type { QueryClient } from '@tanstack/react-query'

import { api } from '@/lib/api/client'
import type { SeekerProfileResponse } from '@/lib/api/contract'
import { storage } from '@/lib/storage'

/**
 * A wallet's Seeker identity as the MintLens server sees it: one request that the server answers from a day-long cache,
 * instead of several mainnet RPC reads from the phone (one of them a slow program scan). Resolves to null when the
 * server could not answer; callers then read the chain themselves. Shared by every hook that asks within 5 minutes.
 */
export function fetchSeekerProfile(queryClient: QueryClient, wallet: string): Promise<SeekerProfileResponse | null> {
  return queryClient.fetchQuery({
    queryKey: ['seeker-profile', wallet],
    queryFn: ({ signal }) => api.seekerProfile(wallet, signal).catch(() => null),
    staleTime: 5 * 60 * 1000,
    retry: false,
  })
}

/** What the phone last learned about a wallet, so a screen can show it at once and refresh in the background. */
interface SeekerFacts {
  sgt?: { held: boolean; at: number }
  skr?: { name: { name: string; primary: boolean; others: number } | null; at: number }
}

const FACTS_PREFIX = 'seeker-facts:v1:'

export function readSeekerFacts(wallet: string): SeekerFacts {
  try {
    const raw = storage.getString(FACTS_PREFIX + wallet)
    return raw ? (JSON.parse(raw) as SeekerFacts) : {}
  } catch {
    return {}
  }
}

export function rememberSeekerFacts(wallet: string, facts: SeekerFacts): void {
  try {
    storage.set(FACTS_PREFIX + wallet, JSON.stringify({ ...readSeekerFacts(wallet), ...facts }))
  } catch {
    // Best effort: the next visit reads the chain again.
  }
}
