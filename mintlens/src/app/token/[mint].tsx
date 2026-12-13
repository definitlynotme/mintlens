import { useLocalSearchParams } from 'expo-router'

import { XRayScreen } from '@/features/xray/xray-screen'

export default function TokenRoute() {
  const { mint, sheet, via } = useLocalSearchParams<{ mint: string; sheet?: string; via?: string }>()
  const value = Array.isArray(mint) ? mint[0] : mint
  // Keyed by address so navigating token → token starts a clean scan.
  return (
    <XRayScreen
      initialSheet={sheet === 'watch' ? 'watch' : null}
      key={value}
      mint={(value ?? '').trim()}
      via={via === 'pool' || via === 'account' ? via : null}
    />
  )
}
