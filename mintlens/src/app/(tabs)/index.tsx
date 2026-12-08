import Ionicons from '@expo/vector-icons/Ionicons'
import { useStore } from '@nanostores/react'
import * as Clipboard from 'expo-clipboard'
import { Image } from 'expo-image'
import { LinearGradient } from 'expo-linear-gradient'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useState } from 'react'
import { ActivityIndicator, Keyboard, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native'

import { AttributionLine } from '@/components/attribution'
import { ScanRow, SearchRow } from '@/components/rows'
import { Screen } from '@/components/screen'
import { Card, Chip, Divider, Notice, SectionHeader, Txt, type IconName } from '@/components/ui'
import { WalletChip } from '@/features/wallet/ui/wallet-chip'
import { useHealth, useSearch } from '@/lib/api/hooks'
import { QUICK_PICKS } from '@/lib/config'
import { extractFromText } from '@/lib/extract'
import { shortAddress } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { useDebounced, useTicker } from '@/lib/hooks'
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
    icon: 'pulse',
    title: 'Feel the verdict',
    body: 'A score, the reasons behind it, and a haptic you can read without looking.',
  },
]

export default function LensScreen() {
  const router = useRouter()
  const notify = useNotify()
  const params = useLocalSearchParams<{ q?: string }>()
  const history = useStore($history)
  const health = useHealth()
  const now = useTicker()
  const [text, setText] = useState('')

  // A shared cashtag or a search handed over from another screen lands here.
  const handedOver = typeof params.q === 'string' && params.q.length > 0 ? params.q : null
  const [adopted, setAdopted] = useState<string | null>(null)
  if (handedOver !== adopted) {
    setAdopted(handedOver)
    if (handedOver) setText(handedOver)
  }

  const found = extractFromText(text)
  const mint = found.mints[0] ?? null
  const skrName = found.skrNames[0] ?? null
  const debounced = useDebounced(text.trim(), 400)
  const searchTerm = !mint && !skrName ? debounced.replace(/^\$/, '') : ''
  const search = useSearch(searchTerm)
  const typing = text.trim().length > 0
  const flagged = history.filter((scan) => scan.verdict === 'DANGER').length

  function openToken(address: string) {
    Keyboard.dismiss()
    router.push({ pathname: '/token/[mint]', params: { mint: address } })
  }

  function openWallet(address: string) {
    Keyboard.dismiss()
    router.push({ pathname: '/wallet/[address]', params: { address } })
  }

  async function paste() {
    haptic.tap()
    const clip = (await Clipboard.getStringAsync().catch(() => '')).trim()
    if (!clip) {
      notify.info('Clipboard is empty', 'Copy a token address or a link first.')
      return
    }
    const pasted = extractFromText(clip)
    if (pasted.mints.length === 1) {
      setText('')
      openToken(pasted.mints[0])
      return
    }
    setText(clip.slice(0, 400))
  }

  function submit() {
    if (mint) openToken(mint)
    else if (skrName) openWallet(skrName)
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
            autoCapitalize="none"
            autoCorrect={false}
            onChangeText={setText}
            onSubmitEditing={submit}
            placeholder="Token address, link or $ticker"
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
            {found.mints.slice(0, 3).map((address, index) => (
              <Card
                key={address}
                onPress={() => openToken(address)}
                style={styles.actionCard}
                tone={index === 0 ? colors.mint : undefined}
              >
                <View style={[styles.actionIcon, { backgroundColor: alpha(colors.mint, 0.15) }]}>
                  <Ionicons color={colors.mint} name="scan" size={20} />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Txt variant="bodyStrong">X-Ray this token</Txt>
                  <Txt numberOfLines={1} variant="mono">
                    {shortAddress(address, 10)}
                  </Txt>
                </View>
                <Ionicons color={colors.mint} name="arrow-forward" size={20} />
              </Card>
            ))}
            {skrName ? (
              <Card onPress={() => openWallet(skrName)} style={styles.actionCard} tone={colors.violet}>
                <View style={[styles.actionIcon, { backgroundColor: alpha(colors.violet, 0.15) }]}>
                  <Ionicons color={colors.violet} name="wallet" size={20} />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Txt variant="bodyStrong">Audit {skrName}</Txt>
                  <Txt variant="caption">Resolve the .skr name and check what that wallet holds</Txt>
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
                  <Txt color={colors.caution} variant="small">
                    Search is unavailable right now. Paste the token address instead.
                  </Txt>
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
