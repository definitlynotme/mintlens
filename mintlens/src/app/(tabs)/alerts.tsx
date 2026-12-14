import Ionicons from '@expo/vector-icons/Ionicons'
import { useStore } from '@nanostores/react'
import { address as toAddress } from '@solana/kit'
import { useQueryClient } from '@tanstack/react-query'
import * as Linking from 'expo-linking'
import { useFocusEffect, useRouter } from 'expo-router'
import { useCallback, useState } from 'react'
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Switch, View } from 'react-native'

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
import { useHasSeekerGenesisToken } from '@/features/wallet/data-access/use-has-seeker-genesis-token'
import { useWalletSession } from '@/features/wallet/data-access/use-wallet-session'
import { api, ApiError } from '@/lib/api/client'
import type { AlertEvent, AlertRule, AlertsResponse } from '@/lib/api/contract'
import { useAlerts, useWalletAudit } from '@/lib/api/hooks'
import { USDC_MINT, WSOL_MINT } from '@/lib/config'
import { describeError } from '@/lib/errors'
import { fmtPrice, fmtShare, fmtUsd, shortAddress, timeAgo } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { useScreenFocused, useTicker } from '@/lib/hooks'
import { notificationsAllowed, notifyEvent, pollAlerts, requestNotifications } from '@/lib/notifications'
import { useNotify } from '@/lib/notify'
import { $endedSession, $history } from '@/lib/storage'
import { alpha, colors, space, verdictColor, verdictLabel } from '@/lib/theme'

const RULE_ICON: Record<AlertRule['type'], IconName> = {
  PRICE_ABOVE: 'trending-up',
  PRICE_BELOW: 'trending-down',
  LIQUIDITY_DROP_PCT: 'water',
  TOP10_ABOVE_PCT: 'people',
  SELL_PRESSURE_ABOVE_PCT: 'swap-vertical',
  VERDICT_WORSENS: 'shield-half',
}

const DEEP_SCAN_TYPES: ReadonlySet<AlertRule['type']> = new Set([
  'TOP10_ABOVE_PCT',
  'SELL_PRESSURE_ABOVE_PCT',
  'VERDICT_WORSENS',
])

function ineffectiveReasonOf(rule: AlertRule): string | null {
  if (rule.ineffectiveReason) return rule.ineffectiveReason
  if (rule.type === 'VERDICT_WORSENS' && rule.baseline.verdict === 'DANGER' && rule.lastTriggeredAt === null) {
    return 'Already High risk — "Verdict gets worse" cannot trigger unless risk improves. Replace with a liquidity or price alert.'
  }
  return null
}

function pendingBaselineOf(rule: AlertRule): string | null {
  if (rule.pendingBaselineReason) return rule.pendingBaselineReason
  if (rule.type === 'LIQUIDITY_DROP_PCT' && (rule.baseline.liquidityUsd === null || rule.baseline.liquidityUsd <= 0)) {
    return 'Waiting for first positive liquidity reading — not protecting yet. Use a price alert for immediate coverage.'
  }
  return null
}

function isRuleDelayed(rule: AlertRule, now: number, estimatedDeepMinutes: number): boolean {
  if (!rule.enabled) return false
  const deep = DEEP_SCAN_TYPES.has(rule.type)
  const thresholdMs = deep ? Math.max(45, estimatedDeepMinutes + 30) * 60_000 : 20 * 60_000
  const ref = rule.lastCheckedAt ? Date.parse(rule.lastCheckedAt) : Date.parse(rule.createdAt)
  return Number.isFinite(ref) && now - ref > thresholdMs
}

function formatDurationMinutes(minutes: number): string {
  if (minutes < 60) return `~${minutes}m`
  const hours = Math.round((minutes / 60) * 10) / 10
  return `~${hours}h`
}

const SKIP_WALLET_SUGGESTIONS: ReadonlySet<string> = new Set([
  WSOL_MINT,
  USDC_MINT,
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
])

function describeRule(rule: AlertRule): string {
  switch (rule.type) {
    case 'PRICE_ABOVE':
      return `Price rises above ${fmtPrice(rule.threshold)}`
    case 'PRICE_BELOW':
      return `Price falls below ${fmtPrice(rule.threshold)}`
    case 'LIQUIDITY_DROP_PCT':
      return rule.baseline.liquidityUsd !== null && rule.baseline.liquidityUsd > 0
        ? `Liquidity drops ${rule.threshold}% from ${fmtUsd(rule.baseline.liquidityUsd)}`
        : `Liquidity drops ${rule.threshold}% (waiting for first valid reading)`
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
      if (rule.lastValue >= 0.1) return `down ${fmtShare(rule.lastValue)} so far`
      if (rule.lastValue <= -0.1) return `up ${fmtShare(Math.abs(rule.lastValue))} since armed`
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
  // Tabs stay mounted: polling and the clock pause while another tab is in front.
  const focused = useScreenFocused()
  const now = useTicker(30_000, focused)
  const alerts = useAlerts(session.token, focused)
  const genesis = useHasSeekerGenesisToken(session.address ? toAddress(session.address) : null)
  const audit = useWalletAudit(session.isSignedIn ? session.address : null)
  const [busy, setBusy] = useState<'signin' | 'test' | 'check' | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [canNotify, setCanNotify] = useState(true)
  // Switches flipped by the user whose save is still on its way: shown in their new position meanwhile.
  const [flipping, setFlipping] = useState<Record<string, boolean>>({})

  useFocusEffect(
    useCallback(() => {
      notificationsAllowed().then(setCanNotify)
    }, []),
  )

  // Back from another tab: catch up at once if the list went stale meanwhile, rather than at the next poll.
  const token = session.token
  useFocusEffect(
    useCallback(() => {
      if (token) void queryClient.refetchQueries({ queryKey: ['alerts', token], stale: true }, { cancelRefetch: false })
    }, [queryClient, token]),
  )

  const data = alerts.data
  // The API turned the session away: the client already dropped it, so Me shows "Not signed in" too.
  const endedSession = useStore($endedSession)
  const expired =
    (alerts.error instanceof ApiError && alerts.error.isUnauthorized) ||
    (endedSession !== '' && endedSession === session.address && !session.isSignedIn)

  function apply(next: AlertsResponse) {
    queryClient.setQueryData(['alerts', session.token], next)
  }

  async function signIn() {
    setBusy('signin')
    try {
      // Sign In With Solana authorizes and signs in one wallet prompt, connected or not.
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
    if (!session.token || flipping[rule.id] !== undefined) return
    const enabled = !rule.enabled
    haptic.tap()
    // The switch moves at once; if the save fails it goes back to where the API says the rule is.
    setFlipping((current) => ({ ...current, [rule.id]: enabled }))
    try {
      apply(await api.updateAlert(session.token, rule.id, { enabled }))
    } catch (error) {
      notify.failure(error, enabled ? 'Could not turn the watchdog on' : 'Could not pause the watchdog')
    } finally {
      setFlipping((current) => {
        const next = { ...current }
        delete next[rule.id]
        return next
      })
    }
  }

  function confirmRemove(rule: AlertRule) {
    if (!session.token) return
    haptic.medium()
    Alert.alert(
      `Delete the ${rule.symbol} (${shortAddress(rule.mint, 4)}) watchdog?`,
      `${describeRule(rule)}. MintLens stops checking it, and it cannot be undone.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: () => void remove(rule) },
      ],
      { cancelable: true },
    )
  }

  async function remove(rule: AlertRule) {
    if (!session.token) return
    try {
      apply(await api.deleteAlert(session.token, rule.id))
    } catch (error) {
      // Already gone (a resent delete whose first answer was lost): show the list as it is now.
      if (error instanceof ApiError && error.isNotFound) void alerts.refetch()
      else notify.failure(error, 'Could not delete the watchdog')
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
      const test = sent.events[0]
      if (!test) {
        notify.warning('Test alert not confirmed', 'The MintLens API did not return the test event. Try again.')
        return
      }
      // Deliver it through the same path real alerts take.
      let delivered = await pollAlerts({ evaluate: false })
      if (!delivered.some((event) => event.id === test.id)) delivered = await pollAlerts({ evaluate: false })
      // Not picked up (not readable yet, or a phone clock ahead of the server's): raise it here.
      if (!delivered.some((event) => event.id === test.id)) await notifyEvent(test)
      void alerts.refetch()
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
  const walletHoldings = (audit.data?.holdings ?? [])
    .filter((holding) => !holding.isNative && !SKIP_WALLET_SUGGESTIONS.has(holding.mint) && !watched.has(holding.mint))
    .sort((a, b) => {
      const aRisky = a.flags.some((flag) => flag !== 'ok' && flag !== 'unpriced') ? 1 : 0
      const bRisky = b.flags.some((flag) => flag !== 'ok' && flag !== 'unpriced') ? 1 : 0
      return bRisky - aRisky || (b.valueUsd ?? -1) - (a.valueUsd ?? -1)
    })
    .slice(0, 6)
  const walletSuggestedMints = new Set(walletHoldings.map((holding) => holding.mint))
  const suggestions = history
    .filter((scan) => !watched.has(scan.mint) && !walletSuggestedMints.has(scan.mint))
    .slice(0, 6)
  const perk = data ? data.limit > 5 : false
  // A rule that fired waits for its condition to clear before it can fire again: on, but not armed.
  const live = (data?.alerts ?? []).filter((rule) => rule.enabled)
  const fired = live.filter((rule) => rule.armed === false).length
  const pendingBaselineCount = live.filter((rule) => pendingBaselineOf(rule) !== null).length
  const activeArmedCount = Math.max(0, live.length - fired - pendingBaselineCount)
  const ineffectiveRules = (data?.alerts ?? []).filter((rule) => ineffectiveReasonOf(rule) !== null)
  const deepScanMints = new Set(live.filter((rule) => DEEP_SCAN_TYPES.has(rule.type)).map((rule) => rule.mint)).size
  const schedule = data?.schedule ?? {
    marketCheckMinutes: 5,
    deepScanMinutes: 15,
    deepScansPerRound: 2,
    queuedDeepScanMints: deepScanMints,
    estimatedDeepScanMinutes: deepScanMints === 0 ? 0 : Math.ceil(deepScanMints / 2) * 15,
    sharedDeepScanBudget: true,
    lastSuccessfulCheckAt: null,
  }
  const latestCheckedMs = live.reduce<number | null>((latest, rule) => {
    const t = rule.lastCheckedAt ? Date.parse(rule.lastCheckedAt) : Number.NaN
    if (!Number.isFinite(t)) return latest
    return latest === null || t > latest ? t : latest
  }, null)
  const serverLastCheckMs = schedule.lastSuccessfulCheckAt ? Date.parse(schedule.lastSuccessfulCheckAt) : Number.NaN
  const lastSuccessfulCheckMs = Number.isFinite(serverLastCheckMs) ? serverLastCheckMs : latestCheckedMs
  const delayedCount = live.filter((rule) => isRuleDelayed(rule, now, schedule.estimatedDeepScanMinutes)).length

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

            {ineffectiveRules.length > 0 ? (
              <Notice
                icon="warning"
                message={`${ineffectiveRules.length} watchdog ${ineffectiveRules.length === 1 ? 'rule' : 'rules'} cannot trigger because the token is already High risk. Tap Reset rule below to switch to liquidity or price monitoring.`}
                tone={colors.danger}
              />
            ) : null}

            <Card>
              <SectionHeader
                hint={
                  data
                    ? `${activeArmedCount} active${pendingBaselineCount > 0 ? ` · ${pendingBaselineCount} waiting for baseline` : ''}${fired > 0 ? ` · ${fired} triggered` : ''}${lastSuccessfulCheckMs !== null ? ` · last checked ${timeAgo(lastSuccessfulCheckMs, now)}` : live.length > 0 ? ' · awaiting first check' : ''}`
                    : undefined
                }
                right={
                  <Tag
                    color={canNotify ? colors.safe : colors.caution}
                    icon={canNotify ? 'notifications' : 'notifications-off'}
                    label={canNotify ? 'Alerts on' : 'Alerts off'}
                  />
                }
                title="Your watchdogs"
              />
              {data ? (
                <View style={styles.cadenceBox}>
                  <Txt variant="caption">
                    Market rules check ~every {schedule.marketCheckMinutes}m. Deep X-Ray rules share a server budget of{' '}
                    {schedule.deepScansPerRound} tokens every {schedule.deepScanMinutes}m across active wallets
                    {schedule.queuedDeepScanMints > 0
                      ? ` (min. ${formatDurationMinutes(schedule.estimatedDeepScanMinutes)} rotation for ${schedule.queuedDeepScanMints} queued here; longer under load)`
                      : ''}
                    , plus Android background delay (15m+). Local alerts re-check a 10m lookback window per wallet and
                    deduplicate by event ID (older events still list under Recent alerts).
                  </Txt>
                  <Txt style={{ marginTop: 4 }} variant="caption">
                    Last successful server check:{' '}
                    {lastSuccessfulCheckMs !== null ? timeAgo(lastSuccessfulCheckMs, now) : 'none recorded yet'}
                  </Txt>
                  {delayedCount > 0 ? (
                    <Txt color={colors.caution} style={{ marginTop: 4 }} variant="caption">
                      {delayedCount} active {delayedCount === 1 ? 'rule has' : 'rules have'} not updated on schedule —
                      tap Check now to refresh.
                    </Txt>
                  ) : null}
                </View>
              ) : null}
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
                data.alerts.map((rule, index) => {
                  const on = flipping[rule.id] ?? rule.enabled
                  const waiting = rule.enabled && rule.armed === false
                  const invalid = ineffectiveReasonOf(rule)
                  const pendingBaseline = pendingBaselineOf(rule)
                  const delayed = isRuleDelayed(rule, now, schedule.estimatedDeepScanMinutes)
                  const shortMint = shortAddress(rule.mint, 4)
                  return (
                    <View key={rule.id}>
                      {index > 0 ? <Divider /> : null}
                      <Pressable
                        onLongPress={() => confirmRemove(rule)}
                        onPress={() => openToken(rule.mint)}
                        style={({ pressed }) => [styles.rule, pressed && { opacity: 0.7 }]}
                      >
                        <View>
                          <TokenAvatar size={40} symbol={rule.symbol} uri={rule.imageUrl} />
                          <View style={styles.ruleBadge}>
                            <Ionicons
                              color={
                                invalid ? colors.danger : pendingBaseline || waiting ? colors.caution : colors.mint
                              }
                              name={RULE_ICON[rule.type]}
                              size={11}
                            />
                          </View>
                        </View>
                        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                          <View style={styles.ruleTitle}>
                            <Txt numberOfLines={1} style={{ flexShrink: 1 }} variant="bodyStrong">
                              {rule.symbol}
                            </Txt>
                            <Txt color={colors.textMuted} variant="mono">
                              {shortMint}
                            </Txt>
                            {invalid ? <Tag color={colors.danger} icon="warning" label="Needs reset" /> : null}
                            {!invalid && pendingBaseline ? (
                              <Tag color={colors.caution} icon="hourglass-outline" label="Waiting for baseline" />
                            ) : null}
                            {!invalid && !pendingBaseline && waiting ? (
                              <Tag color={colors.caution} icon="notifications" label="Triggered" />
                            ) : null}
                            {!invalid && delayed ? <Tag color={colors.caution} icon="time" label="Delayed" /> : null}
                          </View>
                          <Txt numberOfLines={2} variant="small">
                            {describeRule(rule)}
                          </Txt>
                          {invalid ? (
                            <View style={styles.invalidRow}>
                              <Txt color={colors.danger} style={{ flex: 1 }} variant="caption">
                                {invalid}
                              </Txt>
                              <Pressable
                                accessibilityLabel={`Reset watchdog rule for ${rule.symbol} ${shortMint}`}
                                accessibilityRole="button"
                                hitSlop={8}
                                onPress={() => {
                                  haptic.tap()
                                  openToken(rule.mint, 'watch')
                                }}
                              >
                                <Txt color={colors.mint} variant="smallStrong">
                                  Reset rule
                                </Txt>
                              </Pressable>
                            </View>
                          ) : pendingBaseline ? (
                            <View style={styles.invalidRow}>
                              <Txt color={colors.caution} style={{ flex: 1 }} variant="caption">
                                {pendingBaseline}
                              </Txt>
                              <Pressable
                                accessibilityLabel={`Add price alert for ${rule.symbol} ${shortMint}`}
                                accessibilityRole="button"
                                hitSlop={8}
                                onPress={() => {
                                  haptic.tap()
                                  openToken(rule.mint, 'watch')
                                }}
                              >
                                <Txt color={colors.mint} variant="smallStrong">
                                  Price alert
                                </Txt>
                              </Pressable>
                            </View>
                          ) : null}
                          <Txt numberOfLines={waiting ? 2 : 1} variant="caption">
                            {[
                              describeValue(rule),
                              waiting
                                ? `${rule.lastTriggeredAt ? `fired ${timeAgo(rule.lastTriggeredAt, now)}` : 'fired'} · re-arms when the condition clears`
                                : rule.lastTriggeredAt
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
                          accessibilityLabel={`${rule.symbol} ${shortMint} watchdog ${on ? 'on' : 'paused'}`}
                          onValueChange={() => toggle(rule)}
                          thumbColor={on ? colors.mint : colors.textMuted}
                          trackColor={{ false: colors.cardAlt, true: alpha(colors.mint, 0.35) }}
                          value={on}
                        />
                      </Pressable>
                    </View>
                  )
                })
              ) : (
                <Txt variant="small">
                  {suggestions.length > 0
                    ? 'No watchdogs yet. Open any token and tap Watch, or pick one of your recent scans below.'
                    : 'No watchdogs yet. Open any token and tap Watch to get a notification when it changes.'}
                </Txt>
              )}
              {data && data.alerts.length > 0 ? (
                <Txt style={{ marginTop: space.sm }} variant="caption">
                  Tap to open the X-Ray · hold to delete
                </Txt>
              ) : null}
            </Card>

            {walletHoldings.length > 0 ? (
              <View>
                <Txt style={{ marginBottom: space.sm }} variant="label">
                  Watch tokens in your wallet
                </Txt>
                <View style={styles.wrap}>
                  {walletHoldings.map((holding) => {
                    const risky = holding.flags.some((flag) => flag !== 'ok' && flag !== 'unpriced')
                    const shortMint = shortAddress(holding.mint, 4)
                    return (
                      <Chip
                        accessibilityLabel={`Watch ${holding.symbol} ending in ${holding.mint.slice(-4)}`}
                        icon={risky ? 'warning-outline' : 'add'}
                        key={holding.mint}
                        label={`${holding.symbol} · ${shortMint}`}
                        onPress={() => openToken(holding.mint, 'watch')}
                        tone={risky ? colors.danger : colors.cyan}
                      />
                    )
                  })}
                </View>
              </View>
            ) : null}

            {suggestions.length > 0 ? (
              <View>
                <Txt style={{ marginBottom: space.sm }} variant="label">
                  Watch a token you scanned
                </Txt>
                <View style={styles.wrap}>
                  {suggestions.map((scan) => {
                    const shortMint = shortAddress(scan.mint, 4)
                    return (
                      <Chip
                        accessibilityLabel={`Watch ${scan.symbol} (${shortMint}), ${verdictLabel(scan.verdict)}`}
                        icon={scan.verdict === 'DANGER' ? 'warning-outline' : 'add'}
                        key={scan.mint}
                        label={`${scan.symbol} · ${shortMint}`}
                        onPress={() => openToken(scan.mint, 'watch')}
                        tone={verdictColor(scan.verdict)}
                      />
                    )
                  })}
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
                  <Txt variant="bodyStrong">{perk ? 'Seeker / SKR perk active' : 'Seeker / SKR perk'}</Txt>
                  <Txt variant="small">
                    {perk
                      ? genesis.data === true
                        ? `Seeker Genesis verified — this wallet can arm up to ${data?.limit} watchdogs.`
                        : `Unlocked by a Seeker Genesis Token or 100+ SKR — this wallet can arm up to ${data?.limit} watchdogs.`
                      : 'Hold a Seeker Genesis Token or 100+ SKR in this wallet to raise the limit from 5 to 25 watchdogs.'}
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
                          {event.title} · {shortAddress(event.mint, 4)}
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
  ruleTitle: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  cadenceBox: {
    marginBottom: space.sm,
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: 10,
    backgroundColor: colors.cardAlt,
    borderWidth: 1,
    borderColor: colors.border,
  },
  invalidRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 2 },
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
