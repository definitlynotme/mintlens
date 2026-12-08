import Ionicons from '@expo/vector-icons/Ionicons'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useEffect, useRef } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'

import { Screen, ScreenHeader } from '@/components/screen'
import { Button, Card, StateView, Txt } from '@/components/ui'
import { destinationFor, extractFromText } from '@/lib/extract'
import { shortAddress } from '@/lib/format'
import { alpha, colors, space } from '@/lib/theme'

/**
 * Landing screen for Android's share sheet and text-selection menu
 * ("X-Ray with MintLens"). One token in the text → straight to its verdict.
 */
export default function ShareScreen() {
  const router = useRouter()
  const params = useLocalSearchParams<{ text?: string }>()
  const text = (Array.isArray(params.text) ? params.text[0] : params.text) ?? ''
  const found = extractFromText(text)
  const destination = destinationFor(text)
  const ambiguous = found.mints.length > 1 && !found.hinted
  const forwarded = useRef<string | null>(null)

  useEffect(() => {
    if (!destination || ambiguous || forwarded.current === text) return
    forwarded.current = text
    if (destination.kind === 'token') router.replace({ pathname: '/token/[mint]', params: { mint: destination.value } })
    else if (destination.kind === 'wallet')
      router.replace({ pathname: '/wallet/[address]', params: { address: destination.value } })
    else router.replace({ pathname: '/', params: { q: destination.value } })
  }, [ambiguous, destination, router, text])

  return (
    <Screen>
      <ScreenHeader onBack={() => router.replace('/')} title="Shared to MintLens" />
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {ambiguous ? (
          <>
            <Txt variant="body">This text mentions {found.mints.length} addresses. Which one do you want to X-Ray?</Txt>
            {found.mints.slice(0, 6).map((mint) => (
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
        ) : destination ? (
          <StateView icon="scan" message="Opening the verdict…" title="Token found" tone={colors.mint} />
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
            <Button full icon="search" label="Search in MintLens" onPress={() => router.replace('/')} size="lg" />
          </>
        )}
      </ScrollView>
    </Screen>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: space.lg, paddingBottom: space.xxl, gap: space.md },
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
