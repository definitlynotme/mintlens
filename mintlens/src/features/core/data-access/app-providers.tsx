import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AppIdentity } from '@wallet-ui/react-native-kit'
import { MobileWalletProvider } from '@wallet-ui/react-native-kit'
import { StatusBar } from 'expo-status-bar'
import * as SystemUI from 'expo-system-ui'
import { HeroUINativeProvider } from 'heroui-native/provider'
import { useEffect, type PropsWithChildren, type ReactNode } from 'react'
import { AppState, View } from 'react-native'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { Uniwind } from 'uniwind'

import { ClusterProvider, useAppCluster } from '@/features/cluster/data-access/cluster-provider'
import { createClusterProps } from '@/features/cluster/data-access/create-cluster-props'
import { DEFAULT_API_BASE } from '@/lib/config'
import { colors } from '@/lib/theme'

// MintLens is dark-only; the component library follows the same theme.
Uniwind.setTheme('dark')

/**
 * What the wallet shows in its authorization prompt. When the API is served over
 * HTTPS its origin is used: it is the same domain the Sign In With Solana message
 * is bound to, and the wallet can load the app icon from it.
 */
function createIdentity(): AppIdentity {
  if (DEFAULT_API_BASE.startsWith('https://')) return { name: 'MintLens', uri: DEFAULT_API_BASE, icon: 'icon.png' }
  return { name: 'MintLens', uri: 'mintlens://app' }
}

const identity = createIdentity()
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, staleTime: 15_000, gcTime: 10 * 60_000 },
  },
})
const clusterConfig = createClusterProps()

export function AppProviders({ children }: { children: ReactNode }) {
  // Market data goes stale while the phone is in a pocket: refetch when the app comes back.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => focusManager.setFocused(state === 'active'))
    SystemUI.setBackgroundColorAsync(colors.bg).catch(() => undefined)
    return () => subscription.remove()
  }, [])

  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: colors.bg }}>
      <HeroUINativeProvider config={{ devInfo: { stylingPrinciples: false } }}>
        <QueryClientProvider client={queryClient}>
          <ClusterProvider store={clusterConfig.store}>
            <AppWalletProviders>{children}</AppWalletProviders>
          </ClusterProvider>
        </QueryClientProvider>
      </HeroUINativeProvider>
    </GestureHandlerRootView>
  )
}

function AppWalletProviders({ children }: PropsWithChildren) {
  const { cluster } = useAppCluster()

  return (
    <MobileWalletProvider cluster={cluster} identity={identity}>
      <View style={{ flex: 1, backgroundColor: colors.bg }}>
        {children}
        <StatusBar animated style="light" />
      </View>
    </MobileWalletProvider>
  )
}
