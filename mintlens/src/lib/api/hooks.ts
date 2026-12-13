import { keepPreviousData, useQuery } from '@tanstack/react-query'

import { ApiError, api } from './client'
import type { ChartRange, RadarResponse } from './contract'

/**
 * Query-level retry, on top of the API client's own resends. A request that got no response was
 * already sent up to three times by the client, and a timeout already waited out its full deadline,
 * so neither is repeated here. An upstream 5xx gets one more try. A query therefore makes at most
 * four requests (a 5xx, then three sends that got no response) and never multiplies into a storm.
 */
function retry(failureCount: number, error: unknown): boolean {
  if (!(error instanceof ApiError) || !error.isTransient || error.status === 0) return false
  // Hammering a rate-limited source only keeps it rate limited; the screen offers "Try again" instead.
  if (error.code === 'rate_limited' || error.status === 429) return false
  // Never retry "not found" or validation errors.
  return failureCount < 1
}

const retryDelay = (attempt: number) => Math.min(1500 * 2 ** attempt, 6000)

export function useHealth() {
  return useQuery({ queryKey: ['health'], queryFn: ({ signal }) => api.health(signal), staleTime: 60_000, retry })
}

export function useXRay(mint: string | null | undefined) {
  return useQuery({
    queryKey: ['xray', mint],
    queryFn: ({ signal }) => api.xray(mint as string, signal),
    enabled: Boolean(mint),
    staleTime: 15_000,
    gcTime: 10 * 60_000,
    // A source that was slow keeps being collected by the API after the verdict is sent.
    // Ask again shortly, at most twice, so the section fills in without the user pulling to refresh.
    refetchInterval: (query) => {
      const scan = query.state.data
      if (!scan || query.state.dataUpdateCount > 2) return false
      return scan.sources.some((source) => source.state === 'unavailable') ? 4_000 : false
    },
    retry,
    retryDelay,
  })
}

export function useOhlcv(mint: string | null | undefined, range: ChartRange, pool: string | null) {
  return useQuery({
    queryKey: ['ohlcv', mint, range, pool],
    queryFn: ({ signal }) => api.ohlcv(mint as string, range, pool, signal),
    enabled: Boolean(mint),
    staleTime: 20_000,
    placeholderData: keepPreviousData,
    retry,
    retryDelay,
  })
}

/** `live` is false while the Radar tab is not on screen, so a hidden tab stops spending API quota. */
export function useRadar(duration: RadarResponse['duration'], live = true) {
  return useQuery({
    queryKey: ['radar', duration],
    queryFn: ({ signal }) => api.radar(duration, signal),
    staleTime: 30_000,
    refetchInterval: live ? 60_000 : false,
    placeholderData: keepPreviousData,
    retry,
    retryDelay,
  })
}

export function useRwa(id: string | null | undefined) {
  return useQuery({
    queryKey: ['rwa', id],
    queryFn: ({ signal }) => api.rwa(id as string, signal),
    enabled: Boolean(id),
    staleTime: 60_000,
    retry,
    retryDelay,
  })
}

export function useSearch(query: string) {
  const q = query.trim()
  return useQuery({
    queryKey: ['search', q.toLowerCase()],
    queryFn: ({ signal }) => api.search(q, signal),
    enabled: q.length >= 2,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
    retry,
  })
}

export function useWalletAudit(address: string | null | undefined) {
  return useQuery({
    queryKey: ['wallet-audit', address],
    queryFn: ({ signal }) => api.walletAudit(address as string, signal),
    enabled: Boolean(address),
    staleTime: 30_000,
    retry,
    retryDelay,
  })
}

/** `live` is false where the list is not on screen (a hidden tab, a count on the X-Ray): no polling there. */
export function useAlerts(token: string | null | undefined, live = true) {
  return useQuery({
    queryKey: ['alerts', token],
    queryFn: ({ signal }) => api.alerts(token as string, signal),
    enabled: Boolean(token),
    staleTime: 15_000,
    refetchInterval: live ? 60_000 : false,
    retry,
    retryDelay,
  })
}
