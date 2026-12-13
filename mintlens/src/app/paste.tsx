import * as Clipboard from 'expo-clipboard'
import { useRouter } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState, StyleSheet, View } from 'react-native'

import { Screen, ScreenHeader } from '@/components/screen'
import { StateView } from '@/components/ui'
import { colors, space } from '@/lib/theme'

/** Android lets only the focused app read the clipboard: a read right as the activity opens can come back empty. */
const FOCUS_SETTLE_MS = 250
const RETRY_MS = 700
const MAX_TEXT = 2000

function whenActive(): Promise<void> {
  if (AppState.currentState === 'active') return Promise.resolve()
  return new Promise((resolve) => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return
      subscription.remove()
      resolve()
    })
  })
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** The clipboard text, read once MintLens has focus; with `retry`, a second read if the first came back empty. */
async function readClipboard(retry: boolean): Promise<string> {
  await whenActive()
  await sleep(FOCUS_SETTLE_MS)
  const first = (await Clipboard.getStringAsync().catch(() => '')).trim()
  if (first || !retry) return first
  await sleep(RETRY_MS)
  return (await Clipboard.getStringAsync().catch(() => '')).trim()
}

/**
 * `mintlens://paste?auto=1`: the "X-Ray copied" Quick Settings tile, the widget's Paste button and the Paste
 * shortcut land here. MintLens reads the clipboard itself, in the foreground, and hands the text to the share
 * screen, which routes it exactly like text shared from another app (token, wallet, several choices, or search).
 */
export default function PasteScreen() {
  const router = useRouter()
  const [state, setState] = useState<'reading' | 'empty'>('reading')
  const done = useRef(false)

  const handle = useCallback(
    (text: string) => {
      if (done.current) return
      if (!text) {
        setState('empty')
        return
      }
      done.current = true
      router.replace({ pathname: '/share', params: { text: text.slice(0, MAX_TEXT) } })
    },
    [router],
  )

  useEffect(() => {
    void readClipboard(true).then(handle)
  }, [handle])

  // Tapping the tile again while this screen is still open reuses it instead of mounting a new one:
  // read again each time MintLens comes back to the foreground.
  useEffect(() => {
    if (state !== 'empty') return
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') void readClipboard(false).then(handle)
    })
    return () => subscription.remove()
  }, [state, handle])

  return (
    <Screen>
      <ScreenHeader onBack={() => router.dismissTo('/')} title="X-Ray copied" />
      <View style={styles.content}>
        {state === 'reading' ? (
          <StateView
            icon="clipboard"
            message="Reading what you copied…"
            title="Checking the clipboard"
            tone={colors.mint}
          />
        ) : (
          <StateView
            actionIcon="clipboard"
            actionLabel="Paste again"
            icon="clipboard-outline"
            message="Copy a token address, a link or a $ticker, then tap the tile again."
            onAction={() => {
              setState('reading')
              void readClipboard(false).then(handle)
            }}
            title="Nothing copied"
          />
        )}
      </View>
    </Screen>
  )
}

const styles = StyleSheet.create({
  content: { flex: 1, paddingHorizontal: space.lg, justifyContent: 'center' },
})
