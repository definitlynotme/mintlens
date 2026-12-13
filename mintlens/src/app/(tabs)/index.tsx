import Ionicons from '@expo/vector-icons/Ionicons'
import { useStore } from '@nanostores/react'
import * as Clipboard from 'expo-clipboard'
import { Image } from 'expo-image'
import { LinearGradient } from 'expo-linear-gradient'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useEffect, useRef, useState, type ComponentRef } from 'react'
import { ActivityIndicator, Keyboard, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native'

import { AttributionLine } from '@/components/attribution'
import { ScanRow, SearchRow } from '@/components/rows'
import { Screen } from '@/components/screen'
import { Card, Chip, Divider, Notice, SectionHeader, Txt, type IconName } from '@/components/ui'
import { AccuracyCard } from '@/features/track-record/accuracy-card'
import { WalletChip } from '@/features/wallet/ui/wallet-chip'
import { useHealth, useSearch } from '@/lib/api/hooks'
import { QUICK_PICKS } from '@/lib/config'
import { destinationFor, extractFromText, hrefFor, type Destination } from '@/lib/extract'
import { shortAddress } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { useDebounced, useScreenFocused, useTicker } from '@/lib/hooks'
import { useNotify } from '@/lib/notify'
import { $history, clearHistory, removeScan } from '@/lib/storage'
import { alpha, colors, font, gradients, radius, space } from '@/lib/theme'

const HOW_IT_WORKS: readonly { icon: IconName; title: string; body: string }[] = [
  {
    icon: 'share-social',
    title: 'Share to MintLens',
    body: 'From X, Telegram or any app: share a post or link that contains a token address.',
  },
  { icon: 'qr-code', title: 'Scan a code', body: 'Point the camera at a token QR or a Solana Pay request.' },
  {
    icon: 'search',
    title: 'Paste or search',
    body: 'Drop a token address or link into the box above, or search by $ticker.',
  },
]

export default function LensScreen() {
  const router = useRouter()
  const notify = useNotify()
  const params = useLocalSearchParams<{ focus?: string; q?: string }>()
  const history = useStore($history)
  const health = useHealth()
  const focused = useScreenFocused()
  const now = useTicker(30_000, focused)
  const [text, setText] = useState('')

  // A shared cashtag or a search handed over from another screen lands here.
  const handedOver = typeof params.q === 'string' && params.q.length > 0 ? params.q : null
  const [adopted, setAdopted] = useState<string | null>(null)
  if (handedOver !== adopted) {
    setAdopted(handedOver)
    if (handedOver) setText(handedOver)
  }

  // "Search in MintLens" from a link that led nowhere lands here with an empty box, ready to type in.
  const input = useRef<ComponentRef<typeof TextInput>>(null)
  const focusRequest = typeof params.focus === 'string' && params.focus.length > 0 ? params.focus : null
  const [focusHandled, setFocusHandled] = useState<string | null>(null)
  if (focusRequest !== focusHandled) {
    setFocusHandled(focusRequest)
    if (focusRequest) setText('')
  }
  useEffect(() => {
    if (!focusRequest) return
    // After the screen transition, or the keyboard comes up under a moving screen.
    const timer = setTimeout(() => input.current?.focus(), 350)
    return () => clearTimeout(timer)
  }, [focusRequest])

  // Pasting, typing, sharing and scanning all decide the same way where an input leads.
  const found = extractFromText(text)
  const destination = destinationFor(text)
  const solanaPay = text.trim().startsWith('solana:')
  const walletTarget = destination?.kind === 'wallet' ? destination.value : null
  const postTarget = destination?.kind === 'post' ? destination.value : null
  const tokenVia = destination?.kind === 'token' ? (destination.via ?? null) : null
  const tokenTargets = solanaPay
    ? destination?.kind === 'token'
      ? [destination.value]
      : []
    : [
        ...(destination?.kind === 'token' ? [destination.value] : []),
        ...found.mints.filter((address) => address !== walletTarget && address !== destination?.value),
      ].slice(0, 3)
  const debounced = useDebounced(text.trim(), 400)
  const settled = destinationFor(debounced)
  const searchTerm = settled ? (settled.kind === 'search' ? settled.value : '') : debounced.replace(/^\$/, '')
  const search = useSearch(searchTerm)
  const typing = text.trim().length > 0
  const flagged = history.filter((scan) => scan.verdict === 'DANGER').length

  function open(next: Destination) {
    Keyboard.dismiss()
    router.push(hrefFor(next))
  }

  function openToken(address: string, via: 'pool' | 'account' | null = null) {
    open(via ? { kind: 'token', value: address, via } : { kind: 'token', value: address })
  }

  async function paste() {
    haptic.tap()
    const clip = (await Clipboard.getStringAsync().catch(() => '')).trim()
    if (!clip) {
      notify.info('Clipboard is empty', 'Copy a token address or a link first.')
      return
    }
    const pasted = destinationFor(clip)
    if (pasted && pasted.kind !== 'search' && !(pasted.kind === 'token' && pasted.choices)) {
      setText('')
      open(pasted)
      return
    }
    // Several addresses to choose from, a $ticker or a CoinGecko page: show it in the box.
    setText((pasted?.kind === 'search' ? pasted.value : clip).slice(0, 400))
  }

  function submit() {
    if (destination && destination.kind !== 'search') open(destination)
  }

  return (
    <Screen>
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.brandRow}>
          <Image contentFit="contain" source={require('../../../assets/images/logo-mark.png')} style={styles.logo} />
          <Txt style={{ flex: 1 }} variant="h2">
            MintLens
          </Txt>
          <WalletChip />
        </View>

        <View style={{ gap: 6 }}>
          <Txt variant="display">
            Know before{'\n'}you{' '}
            <Txt color={colors.mint} variant="display">
              ape
            </Txt>
            .
          </Txt>
          <Txt variant="body">
            Paste, scan or share any Solana token. Get a rug-risk verdict in seconds, built on CoinGecko on-chain data.
          </Txt>
        </View>

        <View style={styles.search}>
          <Ionicons color={colors.textMuted} name="search" size={19} />
          <TextInput
            // The placeholder stays short enough for a 360 dp screen; a screen reader gets the full list.
            accessibilityLabel="Token address, link or $ticker"
            autoCapitalize="none"
            autoCorrect={false}
            maxFontSizeMultiplier={1.25}
            onChangeText={setText}
            onSubmitEditing={submit}
            placeholder="Address or $ticker"
            ref={input}
            placeholderTextColor={colors.textMuted}
            returnKeyType="search"
            selectionColor={colors.mint}
            style={styles.input}
            value={text}
          />
          {typing ? (
            <Pressable accessibilityLabel="Clear" hitSlop={10} onPress={() => setText('')}>
              <Ionicons color={colors.textMuted} name="close-circle" size={20} />
            </Pressable>
          ) : (
            <Pressable
              accessibilityLabel="Paste from clipboard"
              hitSlop={10}
              onPress={paste}
              style={styles.pasteButton}
            >
              <Ionicons color={colors.mint} name="clipboard-outline" size={15} />
              <Txt color={colors.mint} variant="smallStrong">
                Paste
              </Txt>
            </Pressable>
          )}
        </View>

        {typing ? (
          <View style={{ gap: space.md }}>
            {tokenTargets.map((address, index) => {
              const via = index === 0 ? tokenVia : null
              return (
                <Card
                  key={address}
                  onPress={() => openToken(address, via)}
                  style={styles.actionCard}
                  tone={index === 0 ? colors.mint : undefined}
                >
                  <View style={[styles.actionIcon, { backgroundColor: alpha(colors.mint, 0.15) }]}>
                    <Ionicons color={colors.mint} name={via === 'pool' ? 'git-network' : 'scan'} size={20} />
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Txt variant="bodyStrong">
                      {via === 'pool'
                        ? 'X-Ray the token in this pool'
                        : via === 'account'
                          ? 'X-Ray this address'
                          : 'X-Ray this token'}
                    </Txt>
                    <Txt numberOfLines={1} variant="mono">
                      {shortAddress(address, 10)}
                    </Txt>
                  </View>
                  <Ionicons color={colors.mint} name="arrow-forward" size={20} />
                </Card>
              )
            })}
            {postTarget ? (
              <Card
                onPress={() => open({ kind: 'post', value: postTarget })}
                style={styles.actionCard}
                tone={colors.cyan}
              >
                <View style={[styles.actionIcon, { backgroundColor: alpha(colors.cyan, 0.15) }]}>
                  <Ionicons color={colors.cyan} name="chatbox-ellipses" size={20} />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Txt numberOfLines={1} variant="bodyStrong">
                    Read X post for token
                  </Txt>
                  <Txt numberOfLines={1} variant="caption">
                    Fetch the post and X-Ray any contract address or $ticker inside
                  </Txt>
                </View>
                <Ionicons color={colors.cyan} name="arrow-forward" size={20} />
              </Card>
            ) : null}
            {walletTarget ? (
              <Card
                onPress={() => open({ kind: 'wallet', value: walletTarget })}
                style={styles.actionCard}
                tone={colors.violet}
              >
                <View style={[styles.actionIcon, { backgroundColor: alpha(colors.violet, 0.15) }]}>
                  <Ionicons color={colors.violet} name="wallet" size={20} />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Txt numberOfLines={1} variant="bodyStrong">
                    Audit {walletTarget.endsWith('.skr') ? walletTarget : 'this wallet'}
                  </Txt>
                  <Txt numberOfLines={1} variant={walletTarget.endsWith('.skr') ? 'caption' : 'mono'}>
                    {walletTarget.endsWith('.skr')
                      ? 'Resolve the .skr name and check what that wallet holds'
                      : solanaPay
                        ? `Payment request to ${shortAddress(walletTarget, 6)}`
                        : shortAddress(walletTarget, 10)}
                  </Txt>
                </View>
                <Ionicons color={colors.violet} name="arrow-forward" size={20} />
              </Card>
            ) : null}
            {searchTerm.length >= 2 ? (
              <Card>
                <SectionHeader
                  right={search.isFetching ? <ActivityIndicator color={colors.mint} size="small" /> : undefined}
                  title={`Results for “${searchTerm}”`}
                />
                {search.data && search.data.hits.length > 0 ? (
                  search.data.hits.slice(0, 8).map((hit, index) => (
                    <View key={`${hit.mint}-${hit.topPool}`}>
                      {index > 0 ? <Divider /> : null}
                      <SearchRow hit={hit} onPress={() => openToken(hit.mint)} />
                    </View>
                  ))
                ) : search.isFetching ? (
                  <Txt variant="small">Searching Solana pools…</Txt>
                ) : search.isError ? (
                  // A failed search is not "no results": say so, and offer the retry.
                  <Notice
                    actionLabel="Try again"
                    icon="cloud-offline"
                    message="Search did not answer this time. Try again, or paste the token address."
                    onAction={() => void search.refetch()}
                    tone={colors.caution}
                  />
                ) : (
                  <Txt variant="small">No Solana token matches. Paste the token address for an exact X-Ray.</Txt>
                )}
                <AttributionLine />
              </Card>
            ) : null}
          </View>
        ) : (
          <>
            <Pressable
              accessibilityLabel="Scan a QR code"
              accessibilityRole="button"
              onPress={() => {
                haptic.light()
                router.push('/scan')
              }}
              style={({ pressed }) => [pressed && { opacity: 0.8 }]}
            >
              <LinearGradient
                colors={gradients.brand}
                end={{ x: 1, y: 1 }}
                start={{ x: 0, y: 0 }}
                style={styles.scanButton}
              >
                <View style={styles.scanIcon}>
                  <Ionicons color="#03130E" name="qr-code" size={24} />
                </View>
                <View style={{ flex: 1 }}>
                  <Txt color="#03130E" style={{ fontFamily: font.bold, fontSize: 17 }}>
                    Scan a QR code
                  </Txt>
                  <Txt color="#0B3A2C" variant="small">
                    Token address, Solana Pay request or link
                  </Txt>
                </View>
                <Ionicons color="#03130E" name="arrow-forward" size={22} />
              </LinearGradient>
            </Pressable>

            <View>
              <Txt style={{ marginBottom: space.sm }} variant="label">
                Try one
              </Txt>
              <View style={styles.wrap}>
                {QUICK_PICKS.map((pick) => (
                  <Chip
                    icon="flash-outline"
                    key={pick.mint}
                    label={`${pick.symbol} · ${pick.note}`}
                    onPress={() => openToken(pick.mint)}
                  />
                ))}
              </View>
            </View>

            <AccuracyCard now={now} />

            {history.length > 0 ? (
              <Card>
                <SectionHeader
                  hint={`${history.length} scanned${flagged > 0 ? ` · ${flagged} flagged high risk` : ''}`}
                  right={
                    <Pressable
                      hitSlop={10}
                      onPress={() => {
                        haptic.tap()
                        clearHistory()
                      }}
                    >
                      <Txt color={colors.textMuted} variant="smallStrong">
                        Clear
                      </Txt>
                    </Pressable>
                  }
                  title="Recent X-Rays"
                />
                {history.slice(0, 8).map((scan, index) => (
                  <View key={scan.mint}>
                    {index > 0 ? <Divider /> : null}
                    <ScanRow
                      now={now}
                      onLongPress={() => removeScan(scan.mint)}
                      onPress={() => openToken(scan.mint)}
                      scan={scan}
                    />
                  </View>
                ))}
              </Card>
            ) : (
              <Card>
                <SectionHeader title="Three ways in" />
                <View style={{ gap: space.md }}>
                  {HOW_IT_WORKS.map((step) => (
                    <View key={step.title} style={styles.step}>
                      <View style={styles.stepIcon}>
                        <Ionicons color={colors.mint} name={step.icon} size={18} />
                      </View>
                      <View style={{ flex: 1 }}>
                        <Txt variant="bodyStrong">{step.title}</Txt>
                        <Txt variant="small">{step.body}</Txt>
                      </View>
                    </View>
                  ))}
                </View>
              </Card>
            )}

            {health.isError ? (
              <Notice
                actionLabel="Settings"
                icon="cloud-offline"
                message="Cannot reach the MintLens API."
                onAction={() => router.push('/settings')}
                tone={colors.caution}
              />
            ) : null}
            <AttributionLine />
          </>
        )}
      </ScrollView>
    </Screen>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: space.lg, paddingTop: space.md, paddingBottom: space.xxl, gap: space.xl },
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  logo: { width: 30, height: 30 },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    height: 54,
    paddingHorizontal: 14,
    borderRadius: radius.md,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  input: { flex: 1, color: colors.text, fontSize: 15.5, paddingVertical: 0 },
  pasteButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    height: 32,
    paddingHorizontal: 10,
    borderRadius: radius.sm,
    backgroundColor: alpha(colors.mint, 0.1),
    borderWidth: 1,
    borderColor: alpha(colors.mint, 0.35),
  },
  actionCard: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  actionIcon: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  scanButton: { flexDirection: 'row', alignItems: 'center', gap: space.md, padding: space.lg, borderRadius: radius.lg },
  scanIcon: {
    width: 46,
    height: 46,
    borderRadius: 14,
    backgroundColor: alpha('#03130E', 0.12),
    alignItems: 'center',
    justifyContent: 'center',
  },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  step: { flexDirection: 'row', alignItems: 'flex-start', gap: space.md },
  stepIcon: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: alpha(colors.mint, 0.1),
    borderWidth: 1,
    borderColor: alpha(colors.mint, 0.3),
    alignItems: 'center',
    justifyContent: 'center',
  },
})
