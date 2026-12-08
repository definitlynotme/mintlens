import { useLocalSearchParams } from 'expo-router'

import { XRayScreen } from '@/features/xray/xray-screen'

export default function TokenRoute() {
  const { mint, sheet } = useLocalSearchParams<{ mint: string; sheet?: string }>()
  const value = Array.isArray(mint) ? mint[0] : mint
  // Keyed by address so navigating token → token starts a clean scan.
  return <XRayScreen initialSheet={sheet === 'watch' ? 'watch' : null} key={value} mint={(value ?? '').trim()} />
}
