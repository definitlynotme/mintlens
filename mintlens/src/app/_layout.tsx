import '../global.css'

import { SpaceGrotesk_500Medium } from '@expo-google-fonts/space-grotesk/500Medium'
import { SpaceGrotesk_600SemiBold } from '@expo-google-fonts/space-grotesk/600SemiBold'
import { SpaceGrotesk_700Bold } from '@expo-google-fonts/space-grotesk/700Bold'
import { useStore } from '@nanostores/react'
import { useMobileWallet } from '@wallet-ui/react-native-kit'
import { useFonts } from 'expo-font'
import * as Notifications from 'expo-notifications'
import { DarkTheme, ThemeProvider, useRouter, type ErrorBoundaryProps } from 'expo-router'
import { Stack } from 'expo-router/stack'
import * as SplashScreen from 'expo-splash-screen'
import { useEffect } from 'react'
import { AppState } from 'react-native'

import { CrashScreen } from '@/components/crash'
import { AppProviders, queryClient } from '@/features/core/data-access/app-providers'
import { shortAddress } from '@/lib/format'
import { startHomeSurfaces } from '@/lib/home-surfaces'
import {
  ensureChannel,
  muteMint,
  pollAlerts,
  registerWatchdogTask,
  responseKey,
  routeForResponse,
} from '@/lib/notifications'
import { useNotify } from '@/lib/notify'
import { $alertWallet, $lastWallet, $sessions } from '@/lib/storage'
import { colors } from '@/lib/theme'

SplashScreen.preventAutoHideAsync().catch(() => undefined)

/** A screen that throws while rendering shows the crash screen in its place; the app keeps running. */
export const unstable_settings = { screenErrorBoundary: CrashScreen }

/** Last line of defence when the app shell itself fails: never close on the user. */
export function ErrorBoundary(props: ErrorBoundaryProps) {
  return <CrashScreen {...props} />
}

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
          <Stack.Screen name="paste" options={{ animation: 'fade' }} />
          <Stack.Screen name="swap" options={{ animation: 'slide_from_bottom' }} />
          <Stack.Screen name="settings" />
        </Stack>
      </ThemeProvider>
    </AppProviders>
  )
}

/** App-wide wiring that has no UI: notification taps, watchdog collection, wallet account changes. */
function AppServices() {
  const router = useRouter()
  const notify = useNotify()
  const alertWallet = useStore($alertWallet)
  const account = useMobileWallet().account?.address ?? null

  // Some wallets (the Solana Fake Wallet, for one) hand out a new account on every authorization,
  // for instance after a network switch. MintLens then rightly shows "Not signed in" and the old
  // account's watchdogs drop out of view: say what happened instead of leaving it a mystery.
  useEffect(() => {
    if (!account) return
    const previous = $lastWallet.get()
    if (previous === account) return
    $lastWallet.set(account)
    if (!previous) return
    const hadSession = previous in $sessions.get()
    notify.warning(
      'Wallet switched accounts',
      hadSession
        ? `Now ${shortAddress(account, 4)}. Watchdogs stay with the account that armed them: sign in again to see this account's.`
        : `Now ${shortAddress(account, 4)} instead of ${shortAddress(previous, 4)}.`,
    )
  }, [account, notify])

  // A watchdog notification, from a cold start too: the body and Open X-Ray open the verdict, Exit to USDC opens the
  // guarded swap prefilled to sell (reviewed and signed by the user; nothing is signed from the notification), and
  // Mute 24 h silences that token on this phone. Every action brings MintLens to the foreground.
  useEffect(() => {
    void ensureChannel()
    const handled = new Set<string>()
    const open = (response: Notifications.NotificationResponse | null) => {
      if (!response) return
      const key = responseKey(response)
      if (handled.has(key)) return
      handled.add(key)
      const route = routeForResponse(response)
      if (!route) return
      // An action button leaves its notification in the shade on Android; the tap on the body already cleared it.
      Notifications.dismissNotificationAsync(response.notification.request.identifier).catch(() => undefined)
      if (route.kind === 'mute') {
        muteMint(route.mint)
        notify.info(`${route.symbol} muted for 24 h`, 'Its watchdogs keep running; this phone stays quiet about it.')
        return
      }
      setTimeout(() => {
        if (route.kind === 'exit') router.push(route.href)
        else if (route.kind === 'alerts') router.push('/alerts')
        else router.push({ pathname: '/token/[mint]', params: { mint: route.mint } })
      }, 60)
    }
    const initial = Notifications.getLastNotificationResponse()
    if (initial) {
      Notifications.clearLastNotificationResponse()
      open(initial)
    }
    const subscription = Notifications.addNotificationResponseReceivedListener(open)
    return () => subscription.remove()
  }, [notify, router])

  // Launcher shortcuts follow the scan history; the widget redraws so its "Updated … ago" line is current.
  useEffect(() => startHomeSurfaces(), [])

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
