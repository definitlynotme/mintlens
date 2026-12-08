import '../global.css'

import { SpaceGrotesk_500Medium } from '@expo-google-fonts/space-grotesk/500Medium'
import { SpaceGrotesk_600SemiBold } from '@expo-google-fonts/space-grotesk/600SemiBold'
import { SpaceGrotesk_700Bold } from '@expo-google-fonts/space-grotesk/700Bold'
import { useStore } from '@nanostores/react'
import { useFonts } from 'expo-font'
import * as Notifications from 'expo-notifications'
import { DarkTheme, ThemeProvider, useRouter } from 'expo-router'
import { Stack } from 'expo-router/stack'
import * as SplashScreen from 'expo-splash-screen'
import { useEffect } from 'react'
import { AppState } from 'react-native'

import { AppProviders, queryClient } from '@/features/core/data-access/app-providers'
import { ensureChannel, mintFromResponse, pollAlerts, registerWatchdogTask } from '@/lib/notifications'
import { $alertWallet } from '@/lib/storage'
import { colors } from '@/lib/theme'

SplashScreen.preventAutoHideAsync().catch(() => undefined)

const navigationTheme = {
  ...DarkTheme,
  colors: {
    ...DarkTheme.colors,
    background: colors.bg,
    border: colors.border,
    card: colors.bg,
    primary: colors.mint,
    text: colors.text,
  },
}

export default function RootLayout() {
  const [fontsLoaded, fontError] = useFonts({ SpaceGrotesk_500Medium, SpaceGrotesk_600SemiBold, SpaceGrotesk_700Bold })
  const ready = fontsLoaded || fontError !== null

  useEffect(() => {
    if (ready) SplashScreen.hideAsync().catch(() => undefined)
  }, [ready])

  if (!ready) return null

  return (
    <AppProviders>
      <ThemeProvider value={navigationTheme}>
        <AppServices />
        <Stack
          screenOptions={{
            animation: 'slide_from_right',
            contentStyle: { backgroundColor: colors.bg },
            headerShown: false,
          }}
        >
          <Stack.Screen name="(tabs)" />
          <Stack.Screen name="token/[mint]" />
          <Stack.Screen name="rwa/[id]" />
          <Stack.Screen name="wallet/[address]" />
          <Stack.Screen name="scan" options={{ animation: 'fade' }} />
          <Stack.Screen name="share" options={{ animation: 'fade' }} />
          <Stack.Screen name="swap" options={{ animation: 'slide_from_bottom' }} />
          <Stack.Screen name="settings" />
        </Stack>
      </ThemeProvider>
    </AppProviders>
  )
}

/** App-wide wiring that has no UI: notification taps and watchdog collection. */
function AppServices() {
  const router = useRouter()
  const alertWallet = useStore($alertWallet)

  // Tapping a watchdog notification opens the token's X-Ray, from a cold start too.
  useEffect(() => {
    void ensureChannel()
    const open = (response: Notifications.NotificationResponse | null) => {
      const mint = mintFromResponse(response)
      if (mint) setTimeout(() => router.push({ pathname: '/token/[mint]', params: { mint } }), 60)
    }
    const initial = Notifications.getLastNotificationResponse()
    if (initial) {
      Notifications.clearLastNotificationResponse()
      open(initial)
    }
    const subscription = Notifications.addNotificationResponseReceivedListener(open)
    return () => subscription.remove()
  }, [router])

  // While the app is open, collect watchdog events every 90 seconds; a background task covers the rest.
  useEffect(() => {
    if (!alertWallet) return
    void registerWatchdogTask()
    const collect = () => {
      if (AppState.currentState !== 'active') return
      pollAlerts()
        .then((events) => {
          if (events.length > 0) void queryClient.invalidateQueries({ queryKey: ['alerts'] })
        })
        .catch(() => undefined)
    }
    collect()
    const timer = setInterval(collect, 90_000)
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') collect()
    })
    return () => {
      clearInterval(timer)
      subscription.remove()
    }
  }, [alertWallet])

  return null
}
