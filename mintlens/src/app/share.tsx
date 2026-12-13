import Ionicons from '@expo/vector-icons/Ionicons'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useEffect, useRef } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { Screen, ScreenHeader } from '@/components/screen'
import { Button, Card, StateView, Txt, type IconName } from '@/components/ui'
import { decodeSharedText, destinationFor, hrefFor, type Destination } from '@/lib/extract'
import { shortAddress } from '@/lib/format'
import { alpha, colors, space } from '@/lib/theme'

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? ''

/** What the landing screen says while it hands the shared text over. */
function handoverOf(destination: Destination): { icon: IconName; message: string; title: string } {
  if (destination.kind === 'wallet')
    return { icon: 'wallet', message: 'Opening the wallet audit…', title: 'Wallet found' }
  if (destination.kind === 'search')
    return { icon: 'search', message: `Searching for “${destination.value}”…`, title: 'Searching MintLens' }
  if (destination.via === 'pool')
    return { icon: 'git-network', message: 'Finding the token this pool trades…', title: 'Pool link found' }
  return { icon: 'scan', message: 'Opening the verdict…', title: 'Token found' }
}

/**
 * Landing screen for Android's share sheet and text-selection menu
 * ("X-Ray with MintLens"). One token in the text → straight to its verdict.
 */
export default function ShareScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const params = useLocalSearchParams<{ text?: string; text64?: string }>()
  // The share intent sends base64url (`text64`) so "&" and "#" survive; `text` still works for plain links.
  const encoded = first(params.text64)
  const text = (encoded ? decodeSharedText(encoded) : null) ?? first(params.text)
  const destination = destinationFor(text)
  const choices = destination?.kind === 'token' ? destination.choices : undefined
  const forwarded = useRef<string | null>(null)

  useEffect(() => {
    if (!destination || choices || forwarded.current === text) return
    forwarded.current = text
    router.replace(hrefFor(destination))
  }, [choices, destination, router, text])

  const handover = destination && !choices ? handoverOf(destination) : null

  return (
    <Screen>
      <ScreenHeader onBack={() => router.dismissTo('/')} title="Shared to MintLens" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + space.xxl }]}
        showsVerticalScrollIndicator={false}
      >
        {choices ? (
          <>
            <Txt variant="body">This text mentions {choices.length} addresses. Which one do you want to X-Ray?</Txt>
            {choices.map((mint) => (
              <Card
                key={mint}
                onPress={() => router.replace({ pathname: '/token/[mint]', params: { mint } })}
                style={styles.option}
              >
                <View style={styles.optionIcon}>
                  <Ionicons color={colors.mint} name="scan" size={18} />
                </View>
                <Txt style={{ flex: 1 }} variant="mono">
                  {shortAddress(mint, 12)}
                </Txt>
                <Ionicons color={colors.mint} name="arrow-forward" size={18} />
              </Card>
            ))}
          </>
        ) : handover ? (
          <StateView icon={handover.icon} message={handover.message} title={handover.title} tone={colors.mint} />
        ) : (
          <>
            <StateView
              icon="help-circle"
              message="MintLens looks for a Solana token address, a .skr name or a $ticker in what you share."
              title="Nothing to X-Ray in that"
            />
            {text ? (
              <Card>
                <Txt variant="label">What was shared</Txt>
                <Txt numberOfLines={8} style={{ marginTop: 6 }} variant="small">
                  {text}
                </Txt>
              </Card>
            ) : null}
            <Button
              full
              icon="search"
              label="Search in MintLens"
              // The search box opens with what was shared, ready to edit. dismissTo returns to a Lens that is
              // already open (a warm start) instead of stacking a second one; on a cold start it replaces.
              onPress={() =>
                router.dismissTo(text.trim() ? { pathname: '/', params: { q: text.trim().slice(0, 120) } } : '/')
              }
              size="lg"
            />
          </>
        )}
      </ScrollView>
    </Screen>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: space.lg, gap: space.md },
  option: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  optionIcon: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: alpha(colors.mint, 0.12),
  },
})
