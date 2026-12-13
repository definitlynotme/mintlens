import Ionicons from '@expo/vector-icons/Ionicons'
import { useStore } from '@nanostores/react'
import { useQueryClient } from '@tanstack/react-query'
import type { SolanaClusterId } from '@wallet-ui/react-native-kit'
import * as Linking from 'expo-linking'
import { useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { Keyboard, KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { Attribution } from '@/components/attribution'
import { Screen, ScreenHeader } from '@/components/screen'
import { Button, Card, Divider, Notice, SectionHeader, Segmented, Tag, Txt, type IconName } from '@/components/ui'
import { useAppCluster } from '@/features/cluster/data-access/cluster-provider'
import { $forceSeekerConnect } from '@/features/wallet/data-access/seeker-connect'
import { useHealth } from '@/lib/api/hooks'
import { APP_VERSION, COINGECKO_API_URL, DEFAULT_API_BASE, apiBase, normalizeApiBase } from '@/lib/config'
import { describeError } from '@/lib/errors'
import { haptic } from '@/lib/haptics'
import { notificationsAllowed, requestNotifications } from '@/lib/notifications'
import { useNotify } from '@/lib/notify'
import { $apiBaseOverride, $history, $sessions, clearHistory } from '@/lib/storage'
import { colors, radius, space } from '@/lib/theme'

const TIER_LABEL = {
  analyst: 'CoinGecko Analyst API',
  demo: 'CoinGecko Demo API',
  keyless: 'GeckoTerminal public API',
} as const

function LinkRow({
  icon,
  label,
  onPress,
  value,
}: {
  icon: IconName
  label: string
  onPress: () => void
  value?: string
}) {
  return (
    <Pressable
      onPress={() => {
        haptic.tap()
        onPress()
      }}
      style={({ pressed }) => [styles.linkRow, pressed && { opacity: 0.7 }]}
    >
      <Ionicons color={colors.textSecondary} name={icon} size={19} />
      <Txt style={{ flex: 1 }} variant="bodyStrong">
        {label}
      </Txt>
      {value ? <Txt variant="caption">{value}</Txt> : null}
      <Ionicons color={colors.textFaint} name="chevron-forward" size={16} />
    </Pressable>
  )
}

export default function SettingsScreen() {
  const insets = useSafeAreaInsets()
  const notify = useNotify()
  const queryClient = useQueryClient()
  const { cluster, clusters, resetClusters, setCluster, updateClusterUrl } = useAppCluster()
  const forceSeeker = useStore($forceSeekerConnect)
  const override = useStore($apiBaseOverride)
  const history = useStore($history)
  const sessions = useStore($sessions)
  const health = useHealth()
  const [endpoint, setEndpoint] = useState(override)
  const [rpcUrl, setRpcUrl] = useState(clusters.find((item) => item.id === 'solana:mainnet')?.url ?? '')
  const [canNotify, setCanNotify] = useState(true)

  useFocusEffect(
    useCallback(() => {
      notificationsAllowed().then(setCanNotify)
    }, []),
  )

  const base = apiBase()
  const open = (url: string) => Linking.openURL(url).catch(() => undefined)

  function saveEndpoint() {
    Keyboard.dismiss()
    const next = normalizeApiBase(endpoint)
    if (next === null) {
      notify.warning('Not a valid endpoint', 'Use an https:// URL (http://localhost is allowed for development).')
      return
    }
    $apiBaseOverride.set(next)
    setEndpoint(next)
    queryClient.clear()
    notify.success(next ? 'API endpoint saved' : 'Using the built-in API endpoint')
  }

  function saveRpc() {
    Keyboard.dismiss()
    const next = rpcUrl.trim()
    if (next && !/^https:\/\/\S+$/.test(next)) {
      notify.warning('Not a valid RPC URL', 'Use an https:// endpoint.')
      return
    }
    try {
      if (next) updateClusterUrl('solana:mainnet' as SolanaClusterId, next)
      else resetClusters()
      notify.success(next ? 'Mainnet RPC saved' : 'RPC endpoints reset')
    } catch (error) {
      notify.failure(error)
    }
  }

  return (
    <Screen>
      <ScreenHeader subtitle={`MintLens ${APP_VERSION}`} title="Settings" />
      {/* The endpoint fields sit low on the page: keep them above the keyboard. */}
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
        <ScrollView
          contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + space.xxl }]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <Card>
            <SectionHeader
              hint="Used for wallet signatures: stamps and swaps. Market data is always mainnet."
              title="Solana network"
            />
            <Segmented
              onChange={(value) => {
                try {
                  setCluster(value as SolanaClusterId)
                } catch (error) {
                  notify.failure(error)
                }
              }}
              options={clusters
                .filter((item) => item.isEnabled)
                .map((item) => ({ label: item.label, value: item.id as string }))}
              value={cluster.id as string}
            />
            {/* Developer switch, hidden behind a long press: route wallet requests through Seeker Connect. */}
            <Pressable
              delayLongPress={1500}
              onLongPress={() => {
                haptic.tap()
                $forceSeekerConnect.set(!$forceSeekerConnect.get())
              }}
            >
              <Txt style={{ marginTop: space.md }} variant="small">
                {cluster.id === 'solana:mainnet'
                  ? 'Mainnet swaps use real funds. For a sponsored devnet stamp, switch both MintLens and your wallet to devnet.'
                  : 'Devnet uses test SOL. In Phantom, enable Testnet Mode in Developer Settings and select Solana Devnet.'}
              </Txt>
            </Pressable>
            {forceSeeker ? (
              <Txt color={colors.caution} style={{ marginTop: space.sm }} variant="caption">
                Developer: wallet requests go through Seeker Connect. Long-press the line above to turn this off.
              </Txt>
            ) : null}
            <Divider style={{ marginVertical: space.md }} />
            <Txt variant="label">Mainnet RPC endpoint</Txt>
            <View style={styles.field}>
              <TextInput
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                onChangeText={setRpcUrl}
                onSubmitEditing={saveRpc}
                placeholder="https://…"
                placeholderTextColor={colors.textMuted}
                returnKeyType="done"
                selectionColor={colors.mint}
                style={styles.input}
                value={rpcUrl}
              />
              <Button label="Save" onPress={saveRpc} size="sm" variant="secondary" />
            </View>
            <Txt variant="caption">
              Also used for Seeker Genesis Token and .skr lookups. Leave empty and save to go back to the public
              endpoints.
            </Txt>
          </Card>

          <Card>
            <SectionHeader
              hint="The only server the app talks to for market data. The CoinGecko key lives there, never in this app."
              title="MintLens API"
            />
            <View style={styles.status}>
              <Ionicons
                color={health.isSuccess ? colors.safe : health.isError ? colors.danger : colors.textMuted}
                name={health.isSuccess ? 'checkmark-circle' : health.isError ? 'close-circle' : 'ellipse-outline'}
                size={18}
              />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Txt numberOfLines={1} variant="smallStrong">
                  {base || 'No endpoint configured'}
                </Txt>
                <Txt variant="caption">
                  {health.isSuccess
                    ? `v${health.data.version} · ${TIER_LABEL[health.data.tier]} · alerts ${health.data.features.alertsStorage === 'kv' ? 'persistent' : 'in memory'}`
                    : !base
                      ? 'Enter the URL of your MintLens API below.'
                      : health.isError
                        ? describeError(health.error).message
                        : 'Checking…'}
                </Txt>
              </View>
              <Button
                label="Test"
                loading={health.isFetching}
                onPress={() => void health.refetch()}
                size="sm"
                variant="secondary"
              />
            </View>
            {health.isSuccess ? (
              <View style={styles.wrap}>
                <Tag
                  color={health.data.features.analyst ? colors.mint : colors.textMuted}
                  icon={health.data.features.analyst ? 'checkmark' : 'lock-closed'}
                  label="Analyst endpoints"
                />
                <Tag
                  color={health.data.features.sponsoredStamps ? colors.mint : colors.textMuted}
                  icon={health.data.features.sponsoredStamps ? 'checkmark' : 'close'}
                  label="Sponsored stamps"
                />
                <Tag
                  color={health.data.features.swap ? colors.mint : colors.textMuted}
                  icon={health.data.features.swap ? 'checkmark' : 'close'}
                  label="Guarded swap"
                />
              </View>
            ) : null}
            <Divider style={{ marginVertical: space.md }} />
            <Txt variant="label">Custom endpoint (self-hosting)</Txt>
            <View style={styles.field}>
              <TextInput
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                onChangeText={setEndpoint}
                onSubmitEditing={saveEndpoint}
                placeholder={DEFAULT_API_BASE || 'https://your-worker.workers.dev'}
                placeholderTextColor={colors.textMuted}
                returnKeyType="done"
                selectionColor={colors.mint}
                style={styles.input}
                value={endpoint}
              />
              <Button label="Save" onPress={saveEndpoint} size="sm" variant="secondary" />
            </View>
            <Txt variant="caption">Leave empty and save to use the built-in endpoint.</Txt>
          </Card>

          <Card>
            <SectionHeader title="Notifications" />
            {canNotify ? (
              <Notice
                icon="notifications"
                message="Watchdog alerts can reach you. Send yourself a test from the Watchdogs tab."
                tone={colors.safe}
              />
            ) : (
              <Notice
                actionLabel="Allow"
                icon="notifications-off"
                message="Notifications are off for MintLens."
                onAction={async () => {
                  const allowed = await requestNotifications()
                  setCanNotify(allowed)
                  if (!allowed) Linking.openSettings().catch(() => undefined)
                }}
                tone={colors.caution}
              />
            )}
          </Card>

          <Card>
            <SectionHeader hint="Everything below is stored on this phone only" title="Your data" />
            <LinkRow
              icon="trash-outline"
              label="Clear scan history"
              onPress={() => {
                clearHistory()
                notify.success('Scan history cleared')
              }}
              value={`${history.length} tokens`}
            />
            <Divider />
            <LinkRow
              icon="log-out-outline"
              label="Sign out of all wallets"
              onPress={() => {
                $sessions.set({})
                queryClient.removeQueries({ queryKey: ['alerts'] })
                notify.success('Signed out')
              }}
              value={`${Object.keys(sessions).length} session${Object.keys(sessions).length === 1 ? '' : 's'}`}
            />
          </Card>

          <Card>
            <SectionHeader title="About" />
            {base ? (
              <>
                <LinkRow icon="shield-outline" label="Privacy policy" onPress={() => open(`${base}/privacy`)} />
                <Divider />
                <LinkRow icon="document-text-outline" label="Terms of use" onPress={() => open(`${base}/terms`)} />
                <Divider />
              </>
            ) : null}
            <LinkRow icon="analytics-outline" label="CoinGecko API" onPress={() => open(COINGECKO_API_URL)} />
            <Txt style={{ marginTop: space.md }} variant="small">
              MintLens is a risk screen, not a guarantee and not financial advice. It reads public market and on-chain
              data, never holds funds, and only ever asks your wallet to sign what you can see.
            </Txt>
          </Card>

          <Attribution tier={health.data?.tier} />
        </ScrollView>
      </KeyboardAvoidingView>
    </Screen>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: space.lg, paddingTop: space.xs, paddingBottom: space.xxl, gap: space.lg },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: space.md },
  field: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 8, marginBottom: 6 },
  input: {
    flex: 1,
    height: 42,
    paddingHorizontal: 12,
    borderRadius: radius.sm,
    backgroundColor: colors.bgElevated,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    color: colors.text,
    fontSize: 13.5,
  },
  status: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  linkRow: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingVertical: 12 },
})
