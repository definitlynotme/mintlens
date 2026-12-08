import Ionicons from '@expo/vector-icons/Ionicons'
import { useStore } from '@nanostores/react'
import { useQueryClient } from '@tanstack/react-query'
import * as Linking from 'expo-linking'
import { useFocusEffect, useRouter } from 'expo-router'
import { useCallback, useState } from 'react'
import { Pressable, RefreshControl, ScrollView, StyleSheet, Switch, View } from 'react-native'

import { AttributionLine } from '@/components/attribution'
import { Screen, TabHeader } from '@/components/screen'
import { TokenAvatar } from '@/components/token-avatar'
import {
  Button,
  Card,
  Chip,
  Divider,
  Notice,
  SectionHeader,
  Skeleton,
  StateView,
  Tag,
  Txt,
  type IconName,
} from '@/components/ui'
import { useWalletSession } from '@/features/wallet/data-access/use-wallet-session'
import { api, ApiError } from '@/lib/api/client'
import type { AlertEvent, AlertRule, AlertsResponse } from '@/lib/api/contract'
import { useAlerts } from '@/lib/api/hooks'
import { describeError } from '@/lib/errors'
import { fmtPrice, fmtShare, fmtUsd, timeAgo } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { useTicker } from '@/lib/hooks'
import { notificationsAllowed, pollAlerts, requestNotifications } from '@/lib/notifications'
import { useNotify } from '@/lib/notify'
import { $history } from '@/lib/storage'
import { alpha, colors, space, verdictColor, verdictLabel } from '@/lib/theme'

const RULE_ICON: Record<AlertRule['type'], IconName> = {
  PRICE_ABOVE: 'trending-up',
  PRICE_BELOW: 'trending-down',
  LIQUIDITY_DROP_PCT: 'water',
  TOP10_ABOVE_PCT: 'people',
  SELL_PRESSURE_ABOVE_PCT: 'swap-vertical',
  VERDICT_WORSENS: 'shield-half',
}

function describeRule(rule: AlertRule): string {
  switch (rule.type) {
    case 'PRICE_ABOVE':
      return `Price rises above ${fmtPrice(rule.threshold)}`
    case 'PRICE_BELOW':
      return `Price falls below ${fmtPrice(rule.threshold)}`
    case 'LIQUIDITY_DROP_PCT':
      return `Liquidity drops ${rule.threshold}% from ${fmtUsd(rule.baseline.liquidityUsd)}`
    case 'TOP10_ABOVE_PCT':
      return `Top-10 holders exceed ${rule.threshold}%`
    case 'SELL_PRESSURE_ABOVE_PCT':
      return `Sells exceed ${rule.threshold}% of trades`
    default:
      return `Verdict gets worse than ${verdictLabel(rule.baseline.verdict)}`
  }
}

function describeValue(rule: AlertRule): string | null {
  if (rule.lastValue === null) return null
  switch (rule.type) {
    case 'PRICE_ABOVE':
    case 'PRICE_BELOW':
      return `now ${fmtPrice(rule.lastValue)}`
    case 'LIQUIDITY_DROP_PCT':
      // The API reports how far liquidity has moved from the level it was armed at, in percent.
      if (rule.lastValue >= 0.1) return `down ${rule.lastValue.toFixed(1)}% so far`
      if (rule.lastValue <= -0.1) return `up ${Math.abs(rule.lastValue).toFixed(1)}% since armed`
      return 'holding steady'
    case 'TOP10_ABOVE_PCT':
    case 'SELL_PRESSURE_ABOVE_PCT':
      return `now ${fmtShare(rule.lastValue, 0)}`
    default:
      return null
  }
}

function Intro({ busy, connected, onPress }: { busy: boolean; connected: boolean; onPress: () => void }) {
  const points: readonly { icon: IconName; text: string }[] = [
    { icon: 'water', text: 'Liquidity pulled from the pool — the classic rug' },
    { icon: 'shield-half', text: 'The X-Ray verdict drops a level' },
    { icon: 'people', text: 'Whales accumulating, or sells flooding the tape' },
    { icon: 'trending-down', text: 'Price crossing a line you set' },
  ]
  return (
    <Card style={{ gap: space.lg }}>
      <View style={styles.introIcon}>
        <Ionicons color={colors.mint} name="notifications" size={30} />
      </View>
      <View style={{ gap: 6 }}>
        <Txt style={{ textAlign: 'center' }} variant="h2">
          A watchdog for every bag
        </Txt>
        <Txt style={{ textAlign: 'center' }} variant="body">
          MintLens keeps re-running the X-Ray on the tokens you watch and buzzes your phone when something changes.
        </Txt>
      </View>
      <View style={{ gap: 10 }}>
        {points.map((point) => (
          <View key={point.text} style={styles.inline}>
            <Ionicons color={colors.mint} name={point.icon} size={17} />
            <Txt style={{ flex: 1 }} variant="small">
              {point.text}
            </Txt>
          </View>
        ))}
      </View>
      <Button
        full
        icon={connected ? 'finger-print' : 'wallet'}
        label={connected ? 'Sign in with Solana' : 'Connect wallet'}
        loading={busy}
        onPress={onPress}
        size="lg"
      />
      <Txt style={{ textAlign: 'center' }} variant="caption">
        One wallet signature proves it is you. No account, no email, and it costs nothing.
      </Txt>
    </Card>
  )
}

export default function AlertsScreen() {
  const router = useRouter()
  const session = useWalletSession()
  const notify = useNotify()
  const queryClient = useQueryClient()
  const history = useStore($history)
  const now = useTicker()
  const alerts = useAlerts(session.token)
  const [busy, setBusy] = useState<'signin' | 'test' | 'check' | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [canNotify, setCanNotify] = useState(true)

  useFocusEffect(
    useCallback(() => {
      notificationsAllowed().then(setCanNotify)
    }, []),
  )

  const data = alerts.data
  const expired = alerts.error instanceof ApiError && alerts.error.isUnauthorized

  function apply(next: AlertsResponse) {
    queryClient.setQueryData(['alerts', session.token], next)
  }

  async function signIn() {
    setBusy('signin')
    try {
      if (!session.isConnected) await session.connect()
      await session.signIn()
      setCanNotify(await requestNotifications())
      notify.success('Signed in', 'Your watchdogs are tied to this wallet.')
    } catch (error) {
      notify.failure(error, 'Could not sign in')
    } finally {
      setBusy(null)
    }
  }

  async function toggle(rule: AlertRule) {
    if (!session.token) return
    haptic.tap()
    try {
      apply(await api.updateAlert(session.token, rule.id, { enabled: !rule.enabled }))
    } catch (error) {
      notify.failure(error)
    }
  }

  async function remove(rule: AlertRule) {
    if (!session.token) return
    haptic.medium()
    try {
      apply(await api.deleteAlert(session.token, rule.id))
    } catch (error) {
      notify.failure(error)
    }
  }

  async function sendTest() {
    if (!session.token) return
    setBusy('test')
    try {
      const allowed = await requestNotifications()
      setCanNotify(allowed)
      if (!allowed) {
        notify.warning('Notifications are off', 'Allow notifications for MintLens, then try again.')
        return
      }
      const sent = await api.testAlert(session.token, data?.alerts[0]?.mint)
      // Deliver it through the same path real alerts take.
      let delivered = await pollAlerts({ evaluate: false })
      if (!delivered.some((event) => event.id === sent.events[0]?.id)) delivered = await pollAlerts({ evaluate: false })
      await alerts.refetch()
      notify.success('Test alert sent', 'Check your notifications and tap it to open the X-Ray.')
    } catch (error) {
      notify.failure(error, 'Could not send the test alert')
    } finally {
      setBusy(null)
    }
  }

  async function checkNow() {
    if (!session.token) return
    setBusy('check')
    try {
      const fresh = await pollAlerts()
      await alerts.refetch()
      if (fresh.length > 0)
        notify.warning(`${fresh.length} watchdog${fresh.length === 1 ? '' : 's'} triggered`, fresh[0].title)
      else notify.info('All quiet', 'No watchdog triggered on the latest data.')
    } catch (error) {
      notify.failure(error)
    } finally {
      setBusy(null)
    }
  }

  async function refresh() {
    setRefreshing(true)
    try {
      await alerts.refetch()
    } finally {
      setRefreshing(false)
    }
  }

  const openToken = (mint: string, sheet?: 'watch') =>
    router.push({ pathname: '/token/[mint]', params: sheet ? { mint, sheet } : { mint } })
  const signedIn = session.isSignedIn && !expired
  const watched = new Set((data?.alerts ?? []).map((rule) => rule.mint))
  const suggestions = history.filter((scan) => !watched.has(scan.mint)).slice(0, 6)
  const perk = data ? data.limit > 5 : false

  return (
    <Screen glow={colors.violet}>
      <TabHeader
        right={
          signedIn && data ? (
            <Tag
              color={perk ? colors.mint : colors.textSecondary}
              icon={perk ? 'star' : undefined}
              label={`${data.alerts.length} / ${data.limit}`}
            />
          ) : undefined
        }
        subtitle="Rug-watch alerts for the tokens you hold or stalk"
        title="Watchdogs"
      />
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          signedIn ? (
            <RefreshControl
              colors={[colors.mint]}
              onRefresh={refresh}
              progressBackgroundColor={colors.card}
              refreshing={refreshing}
              tintColor={colors.mint}
            />
          ) : undefined
        }
        showsVerticalScrollIndicator={false}
      >
        {!signedIn ? (
          <>
            {expired ? (
              <Notice
                icon="time"
                message="Your session expired. Sign in again to manage watchdogs."
                tone={colors.caution}
              />
            ) : null}
            <Intro busy={busy === 'signin'} connected={session.isConnected} onPress={signIn} />
          </>
        ) : (
          <>
            {!canNotify ? (
              <Notice
                actionLabel="Allow"
                icon="notifications-off"
                message="Notifications are off, so watchdogs cannot reach you."
                onAction={async () => {
                  const allowed = await requestNotifications()
                  setCanNotify(allowed)
                  if (!allowed) Linking.openSettings().catch(() => undefined)
                }}
                tone={colors.caution}
              />
            ) : null}

            <Card>
              <SectionHeader
                hint={
                  data
                    ? `${data.alerts.filter((rule) => rule.enabled).length} armed · checked by the MintLens API every few minutes`
                    : undefined
                }
                title="Your watchdogs"
              />
              {alerts.isPending ? (
                <View style={{ gap: 12 }}>
                  <Skeleton height={46} />
                  <Skeleton height={46} />
                </View>
              ) : alerts.isError && !data ? (
                <StateView
                  actionIcon="refresh"
                  actionLabel="Try again"
                  icon="cloud-offline"
                  message={describeError(alerts.error).message}
                  onAction={() => void alerts.refetch()}
                  title="Could not load watchdogs"
                  tone={colors.caution}
                />
              ) : data && data.alerts.length > 0 ? (
                data.alerts.map((rule, index) => (
                  <View key={rule.id}>
                    {index > 0 ? <Divider /> : null}
                    <Pressable
                      onLongPress={() => remove(rule)}
                      onPress={() => openToken(rule.mint)}
                      style={({ pressed }) => [styles.rule, pressed && { opacity: 0.7 }]}
                    >
                      <View>
                        <TokenAvatar size={40} symbol={rule.symbol} uri={rule.imageUrl} />
                        <View style={styles.ruleBadge}>
                          <Ionicons color={colors.mint} name={RULE_ICON[rule.type]} size={11} />
                        </View>
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Txt numberOfLines={1} variant="bodyStrong">
                          {rule.symbol}
                        </Txt>
                        <Txt numberOfLines={2} variant="small">
                          {describeRule(rule)}
                        </Txt>
                        <Txt numberOfLines={1} variant="caption">
                          {[
                            describeValue(rule),
                            rule.lastTriggeredAt
                              ? `fired ${timeAgo(rule.lastTriggeredAt, now)}`
                              : rule.lastCheckedAt
                                ? `checked ${timeAgo(rule.lastCheckedAt, now)}`
                                : 'not checked yet',
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </Txt>
                      </View>
                      <Switch
                        onValueChange={() => toggle(rule)}
                        thumbColor={rule.enabled ? colors.mint : colors.textMuted}
                        trackColor={{ false: colors.cardAlt, true: alpha(colors.mint, 0.35) }}
                        value={rule.enabled}
                      />
                    </Pressable>
                  </View>
                ))
              ) : (
                <Txt variant="small">
                  No watchdogs yet. Open any token and tap Watch, or pick one of your recent scans below.
                </Txt>
              )}
              {data && data.alerts.length > 0 ? (
                <Txt style={{ marginTop: space.sm }} variant="caption">
                  Tap to open the X-Ray · hold to delete
                </Txt>
              ) : null}
            </Card>

            {suggestions.length > 0 ? (
              <View>
                <Txt style={{ marginBottom: space.sm }} variant="label">
                  Watch a token you scanned
                </Txt>
                <View style={styles.wrap}>
                  {suggestions.map((scan) => (
                    <Chip
                      icon="add"
                      key={scan.mint}
                      label={scan.symbol}
                      onPress={() => openToken(scan.mint, 'watch')}
                      tone={verdictColor(scan.verdict)}
                    />
                  ))}
                </View>
              </View>
            ) : null}

            <View style={styles.buttons}>
              <Button
                icon="paper-plane"
                label="Send test alert"
                loading={busy === 'test'}
                onPress={sendTest}
                style={{ flex: 1 }}
                variant="secondary"
              />
              <Button
                icon="refresh"
                label="Check now"
                loading={busy === 'check'}
                onPress={checkNow}
                style={{ flex: 1 }}
                variant="secondary"
              />
            </View>

            <Card tone={perk ? colors.mint : undefined}>
              <View style={styles.inline}>
                <Ionicons
                  color={perk ? colors.mint : colors.textSecondary}
                  name={perk ? 'star' : 'star-outline'}
                  size={20}
                />
                <View style={{ flex: 1 }}>
                  <Txt variant="bodyStrong">{perk ? 'SKR holder perk active' : 'SKR holder perk'}</Txt>
                  <Txt variant="small">
                    {perk
                      ? `This wallet holds SKR, so it can arm ${data?.limit} watchdogs.`
                      : 'Hold 100+ SKR in this wallet to raise the limit from 5 to 25 watchdogs.'}
                  </Txt>
                </View>
              </View>
            </Card>

            {data && data.events.length > 0 ? (
              <Card>
                <SectionHeader title="Recent alerts" />
                {data.events.slice(0, 12).map((event: AlertEvent, index) => (
                  <View key={event.id}>
                    {index > 0 ? <Divider /> : null}
                    <Pressable
                      onPress={() => openToken(event.mint)}
                      style={({ pressed }) => [styles.event, pressed && { opacity: 0.7 }]}
                    >
                      <View
                        style={[
                          styles.eventDot,
                          { backgroundColor: event.test ? colors.info : verdictColor(event.verdict) },
                        ]}
                      />
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Txt numberOfLines={1} variant="smallStrong">
                          {event.title}
                        </Txt>
                        <Txt numberOfLines={2} variant="caption">
                          {event.body}
                        </Txt>
                      </View>
                      <Txt numberOfLines={1} style={{ flexShrink: 0 }} variant="caption">
                        {timeAgo(event.at, now)}
                      </Txt>
                    </Pressable>
                  </View>
                ))}
              </Card>
            ) : null}
          </>
        )}
        <AttributionLine />
      </ScrollView>
    </Screen>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: space.lg, paddingBottom: space.xxl, gap: space.lg },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  introIcon: {
    alignSelf: 'center',
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: alpha(colors.mint, 0.1),
    borderWidth: 1,
    borderColor: alpha(colors.mint, 0.35),
  },
  rule: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingVertical: 10 },
  ruleBadge: {
    position: 'absolute',
    right: -4,
    bottom: -4,
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.cardAlt,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  buttons: { flexDirection: 'row', gap: 10 },
  event: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, paddingVertical: 10 },
  eventDot: { width: 8, height: 8, borderRadius: 4, marginTop: 6 },
})
