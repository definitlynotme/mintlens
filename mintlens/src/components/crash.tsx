import Ionicons from '@expo/vector-icons/Ionicons'
import { router, type ErrorBoundaryProps } from 'expo-router'
import { useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'

import { Screen } from '@/components/screen'
import { Button, Txt } from '@/components/ui'
import { alpha, colors, space } from '@/lib/theme'

/**
 * Shown in place of a screen that failed to render, so a release build never closes on the user.
 * No exception text reaches the screen; development builds log it.
 */
export function CrashScreen({ error, retry }: ErrorBoundaryProps) {
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (__DEV__) console.warn('[MintLens] a screen failed to render:', error)
  }, [error])

  async function home() {
    setBusy(true)
    try {
      // Leave the failing screen first, so it does not render again on the way out.
      router.replace('/')
    } catch {
      // No navigator to leave from (the whole app failed): starting over lands on Lens anyway.
    }
    await retry()
    setBusy(false)
  }

  return (
    <Screen glow={colors.caution}>
      <View style={styles.body}>
        <View style={styles.icon}>
          <Ionicons color={colors.caution} name="warning" size={30} />
        </View>
        <Txt style={{ textAlign: 'center' }} variant="h2">
          This screen ran into a problem
        </Txt>
        <Txt style={{ textAlign: 'center' }} variant="body">
          MintLens could not show it. Try again, or go back to Lens and pick up from there.
        </Txt>
        <Button full icon="refresh" label="Try again" onPress={() => void retry()} size="lg" />
        <Button full icon="scan" label="Back to Lens" loading={busy} onPress={home} variant="secondary" />
      </View>
    </Screen>
  )
}

const styles = StyleSheet.create({
  body: { flex: 1, justifyContent: 'center', gap: space.md, paddingHorizontal: space.xl },
  icon: {
    alignSelf: 'center',
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: alpha(colors.caution, 0.1),
  },
})
