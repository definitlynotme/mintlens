import Ionicons from '@expo/vector-icons/Ionicons'
import { useQueryClient } from '@tanstack/react-query'
import { LinearGradient } from 'expo-linear-gradient'
import * as Linking from 'expo-linking'
import { useRouter } from 'expo-router'
import * as Sharing from 'expo-sharing'
import { useRef, useState, type ComponentRef } from 'react'
import { Pressable, Share, StyleSheet, View } from 'react-native'
import { captureRef } from 'react-native-view-shot'

import { Sheet } from '@/components/sheet'
import { TokenAvatar } from '@/components/token-avatar'
import { Button, Chip, Notice, Tag, Txt, type IconName } from '@/components/ui'
import { VerdictGauge } from '@/components/verdict'
import { useAppCluster } from '@/features/cluster/data-access/cluster-provider'
import { $seekerConnectFailure } from '@/features/wallet/data-access/seeker-connect'
import { useWalletSession } from '@/features/wallet/data-access/use-wallet-session'
import {
  executeStamp,
  InsufficientSolError,
  memoPreview,
  StampSponsorshipError,
  type StampCluster,
} from '@/features/wallet/util/execute-stamp'
import { api, ApiError } from '@/lib/api/client'
import { ATTRIBUTION, type AlertType, type LookalikeToken, type XRayResponse } from '@/lib/api/contract'
import { useHealth } from '@/lib/api/hooks'
import { apiBase } from '@/lib/config'
import { describeError, isUserCancel, type Problem } from '@/lib/errors'
import { fmtCount, fmtPrice, fmtShare, fmtUsd, shortAddress } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { requestNotifications } from '@/lib/notifications'
import { APP_SETTINGS_LABEL, openAppSettings, useNotify } from '@/lib/notify'
import type { StampRecord } from '@/lib/storage'
import { alpha, colors, font, radius, severityColor, space, verdictColor, verdictLabel } from '@/lib/theme'

/* ------------------------------------------------------------- watchdog */

interface RuleOption {
  type: AlertType
  icon: IconName
  title: string
  hint: string
  disabled?: boolean
  presets: { label: string; value: number }[]
}

function ruleOptions(xray: XRayResponse): RuleOption[] {
  const price = xray.market.priceUsd
  const liquidity = xray.market.liquidityUsd
  const hasPositiveLiquidity = liquidity !== null && liquidity > 0
  const top10 = xray.holders.top10Pct
  const alreadyHigh = xray.risk.verdict === 'DANGER'
  const options: RuleOption[] = [
    {
      type: 'LIQUIDITY_DROP_PCT',
      icon: 'water',
      title: 'Liquidity is pulled',
      hint: hasPositiveLiquidity
        ? 'Liquidity falls by this much from now (checked ~every 5 min)'
        : 'No positive liquidity reported yet — waits for first valid reading before protecting',
      presets: [
        { label: '−10%', value: 10 },
        { label: '−25%', value: 25 },
        { label: '−50%', value: 50 },
      ],
    },
    {
      type: 'VERDICT_WORSENS',
      icon: 'shield-half',
      title: 'Verdict gets worse',
      hint: alreadyHigh
        ? 'Unavailable — already rated High risk. Monitor liquidity or price instead.'
        : 'When a scheduled X-Ray scan drops a verdict level',
      disabled: alreadyHigh,
      presets: [],
    },
  ]
  if (price && price > 0) {
    options.push(
      {
        type: 'PRICE_BELOW',
        icon: 'trending-down',
        title: 'Price falls below',
        hint: `Now ${fmtPrice(price)}`,
        presets: [0.9, 0.75, 0.5].map((factor) => ({
          label: `${fmtPrice(price * factor)} (−${Math.round((1 - factor) * 100)}%)`,
          value: price * factor,
        })),
      },
      {
        type: 'PRICE_ABOVE',
        icon: 'trending-up',
        title: 'Price rises above',
        hint: `Now ${fmtPrice(price)}`,
        presets: [1.25, 1.5, 2].map((factor) => ({
          label: `${fmtPrice(price * factor)} (+${Math.round((factor - 1) * 100)}%)`,
          value: price * factor,
        })),
      },
    )
  }
  options.push(
    {
      type: 'SELL_PRESSURE_ABOVE_PCT',
      icon: 'swap-vertical',
      title: 'Sell pressure spikes',
      hint: 'Share of trades that are sells',
      presets: [
        { label: '60%', value: 60 },
        { label: '70%', value: 70 },
        { label: '80%', value: 80 },
      ],
    },
    {
      type: 'TOP10_ABOVE_PCT',
      icon: 'people',
      title: 'Whales accumulate',
      hint: top10 !== null ? `Top 10 hold ${fmtShare(top10, 0)} now` : 'Top-10 holder share of supply',
      presets: [50, 70, 90]
        .filter((value) => top10 === null || value > top10)
        .map((value) => ({ label: `${value}%`, value })),
    },
  )
  return options.filter((option) => option.type === 'VERDICT_WORSENS' || option.presets.length > 0)
}

export function WatchSheet({ onClose, visible, xray }: { onClose: () => void; visible: boolean; xray: XRayResponse }) {
  const router = useRouter()
  const session = useWalletSession()
  const notify = useNotify()
  const queryClient = useQueryClient()
  const options = ruleOptions(xray)
  const hasPositiveLiquidity = xray.market.liquidityUsd !== null && xray.market.liquidityUsd > 0
  const hasPositivePrice = xray.market.priceUsd !== null && xray.market.priceUsd > 0
  // Default to liquidity-pull monitoring when a positive baseline exists; otherwise prefer price drop for immediate coverage.
  const defaultType: AlertType = hasPositiveLiquidity
    ? 'LIQUIDITY_DROP_PCT'
    : hasPositivePrice
      ? 'PRICE_BELOW'
      : 'LIQUIDITY_DROP_PCT'
  const [type, setType] = useState<AlertType>(defaultType)
  const [presetIndex, setPresetIndex] = useState(1)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Problem | null>(null)
  // The API's answer when this exact watchdog exists, or the line is already crossed (with today's value).
  const [answer, setAnswer] = useState<{ message: string; exists: boolean } | null>(null)

  const enabledOptions = options.filter((option) => !option.disabled)
  const selected = enabledOptions.find((option) => option.type === type) ?? enabledOptions[0] ?? options[0]
  const waitingForLiquidityBaseline = selected.type === 'LIQUIDITY_DROP_PCT' && !hasPositiveLiquidity
  const preset = selected.presets[Math.min(presetIndex, Math.max(0, selected.presets.length - 1))]
  const shortMint = shortAddress(xray.mint, 4)

  async function create() {
    if (selected.disabled) return
    setBusy(true)
    setError(null)
    setAnswer(null)
    try {
      const token = await session.ensureToken()
      try {
        await api.createAlert(token, { mint: xray.mint, type: selected.type, threshold: preset?.value ?? 0 })
      } catch (failure) {
        // Not failures: the watchdog already exists (perhaps armed by a resent request whose first answer was
        // lost), or the condition holds already. Said here, in the API's words, so another line can be picked.
        if (
          failure instanceof ApiError &&
          (failure.code === 'duplicate_alert' || failure.code === 'condition_already_met')
        ) {
          haptic.warning()
          const exists = failure.code === 'duplicate_alert'
          setAnswer({ message: failure.message, exists })
          if (exists) void queryClient.invalidateQueries({ queryKey: ['alerts'] })
          return
        }
        throw failure
      }
      const allowed = await requestNotifications()
      await queryClient.invalidateQueries({ queryKey: ['alerts'] })
      onClose()
      if (!allowed)
        notify.warning(
          'Watchdog saved, notifications off',
          `Allow notifications for MintLens to be alerted about ${xray.token.symbol} (${shortMint}).`,
        )
      else if (waitingForLiquidityBaseline)
        notify.info(
          'Waiting for first liquidity reading',
          `${xray.token.symbol} (${shortMint}) will start protecting once positive liquidity is reported.`,
        )
      else notify.success('Watchdog armed', `${xray.token.symbol} (${shortMint}): ${selected.title.toLowerCase()}`)
    } catch (failure) {
      if (!session.isConnected && failure != null && $seekerConnectFailure.get() === failure) {
        onClose()
        router.push('/me')
        return
      }
      if (!isUserCancel(failure)) haptic.error()
      setError(describeError(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet
      onClose={onClose}
      subtitle={`${shortMint} · ${xray.token.verified ? 'CoinGecko listed' : 'Unlisted'} · ${verdictLabel(xray.risk.verdict)} ${xray.risk.score}/100`}
      title={`Set a watchdog · ${xray.token.symbol}`}
      visible={visible}
    >
      <View style={{ gap: 8 }}>
        {options.map((option) => {
          const disabled = option.disabled === true
          const active = !disabled && option.type === selected.type
          return (
            <Pressable
              accessibilityState={{ disabled, selected: active }}
              disabled={disabled}
              key={option.type}
              onPress={() => {
                haptic.tap()
                setType(option.type)
                setPresetIndex(1)
                setAnswer(null)
              }}
              style={[styles.rule, active && styles.ruleActive, disabled && styles.ruleDisabled]}
            >
              <View style={[styles.ruleIcon, active && { backgroundColor: alpha(colors.mint, 0.16) }]}>
                <Ionicons
                  color={disabled ? colors.textFaint : active ? colors.mint : colors.textSecondary}
                  name={option.icon}
                  size={18}
                />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Txt color={disabled ? colors.textMuted : undefined} variant="bodyStrong">
                  {option.title}
                </Txt>
                <Txt variant="caption">{option.hint}</Txt>
              </View>
              <Ionicons
                color={disabled ? colors.textFaint : active ? colors.mint : colors.textFaint}
                name={disabled ? 'ban-outline' : active ? 'radio-button-on' : 'radio-button-off'}
                size={20}
              />
            </Pressable>
          )
        })}
      </View>

      {selected.presets.length > 0 ? (
        <View style={styles.wrap}>
          {selected.presets.map((option, index) => (
            <Chip
              key={option.label}
              label={option.label}
              onPress={() => {
                setPresetIndex(index)
                setAnswer(null)
              }}
              selected={preset === option}
            />
          ))}
        </View>
      ) : null}

      {waitingForLiquidityBaseline ? (
        <Notice
          icon="hourglass-outline"
          message={
            hasPositivePrice
              ? 'No positive liquidity is reported yet, so this rule waits for the first positive reading before protecting. Choose Price falls below for immediate coverage.'
              : 'No positive liquidity is reported yet, so this rule waits for the first positive reading before protecting.'
          }
          tone={colors.caution}
        />
      ) : null}
      {answer ? (
        <Notice
          icon={answer.exists ? 'checkmark-circle' : 'information-circle'}
          message={answer.message}
          tone={answer.exists ? colors.mint : colors.caution}
        />
      ) : null}
      {error ? (
        <Notice
          actionLabel={error.batterySettings ? APP_SETTINGS_LABEL : undefined}
          icon="alert-circle"
          message={error.message}
          onAction={openAppSettings}
          tone={colors.danger}
        />
      ) : null}

      <Button
        disabled={selected.disabled}
        full
        icon="notifications"
        label={
          session.isSignedIn
            ? 'Arm watchdog'
            : session.isConnected
              ? 'Sign in & arm watchdog'
              : 'Connect wallet & arm watchdog'
        }
        loading={busy}
        onPress={create}
        size="lg"
      />
      <Txt style={{ textAlign: 'center' }} variant="caption">
        Price &amp; liquidity check ~every 5 min; full X-Ray rules share a 2 tokens/15 min server rotation across active
        wallets (min. 15 min), plus Android background delay. No account, nothing to pay.
      </Txt>
    </Sheet>
  )
}

/* ---------------------------------------------------------------- stamp */

export function StampSheet({ onClose, visible, xray }: { onClose: () => void; visible: boolean; xray: XRayResponse }) {
  const router = useRouter()
  const session = useWalletSession()
  const { client, cluster, setCluster } = useAppCluster()
  const health = useHealth()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Problem | null>(null)
  const [needsSol, setNeedsSol] = useState(false)
  // The relayer turned this wallet down when the stamp was prepared (daily quota, unfunded relayer).
  const [relayerDeclined, setRelayerDeclined] = useState(false)
  const [done, setDone] = useState<StampRecord | null>(null)
  const stampCluster: StampCluster = cluster.id === 'solana:mainnet' ? 'mainnet' : 'devnet'
  const sponsorCluster: StampCluster = health.data?.features.stampCluster ?? 'devnet'
  // Missing health data must never make a free stamp a paid one.
  const sponsored = health.data?.features.sponsoredStamps !== false && !relayerDeclined
  const landsOn: StampCluster = sponsored ? sponsorCluster : stampCluster
  const switchRequired = landsOn !== stampCluster

  function switchNetwork(target: StampCluster) {
    haptic.tap()
    setError(null)
    setNeedsSol(false)
    setRelayerDeclined(false)
    setCluster(target === 'devnet' ? 'solana:devnet' : 'solana:mainnet')
  }
  const tone = verdictColor(xray.risk.verdict)

  async function stamp() {
    if (busy || switchRequired) return
    setBusy(true)
    setError(null)
    setNeedsSol(false)
    try {
      const walletAddress = session.address ?? (await session.connect()).address
      const record = await executeStamp({
        client,
        cluster: stampCluster,
        getWallet: session.freshWallet,
        sponsorCluster,
        selfPay: !sponsored,
        walletAddress,
        xray,
      })
      haptic.success()
      setDone(record)
    } catch (failure) {
      if (!session.isConnected && failure != null && $seekerConnectFailure.get() === failure) {
        close()
        router.push('/me')
        return
      }
      if (failure instanceof InsufficientSolError) setNeedsSol(true)
      if (failure instanceof StampSponsorshipError) setRelayerDeclined(true)
      if (!isUserCancel(failure)) haptic.error()
      setError(describeError(failure))
    } finally {
      setBusy(false)
    }
  }

  function close() {
    setRelayerDeclined(false)
    setDone(null)
    setError(null)
    setNeedsSol(false)
    onClose()
  }

  return (
    <Sheet
      onClose={close}
      subtitle="A permanent, timestamped receipt that you checked before you traded."
      title="Stamp this verdict on-chain"
      visible={visible}
    >
      {done ? (
        <>
          <View style={[styles.receipt, { borderColor: alpha(colors.mint, 0.45) }]}>
            <Ionicons color={colors.mint} name="checkmark-circle" size={40} />
            <Txt variant="h2">Stamped on Solana {done.cluster}</Txt>
            <Txt style={{ textAlign: 'center' }} variant="small">
              {xray.token.symbol} · {verdictLabel(done.verdict)} {done.score}/100
              {done.sponsored ? ' · fee paid by the MintLens relayer' : ''}
            </Txt>
            <Txt variant="mono">{shortAddress(done.signature, 10)}</Txt>
            {done.memo ? (
              <Txt color={colors.textSecondary} style={{ textAlign: 'center' }} variant="caption">
                {done.memo}
              </Txt>
            ) : null}
          </View>
          <Button
            full
            icon="open-outline"
            label="View on Solana Explorer"
            onPress={() => Linking.openURL(done.explorerUrl).catch(() => undefined)}
            variant="secondary"
          />
          <Button full label="Done" onPress={close} />
        </>
      ) : (
        <>
          <View style={styles.memo}>
            <Txt variant="label">Memo preview</Txt>
            <Txt style={{ marginTop: 6 }} variant="mono">
              {memoPreview(xray)}
            </Txt>
            <Txt style={{ marginTop: 6 }} variant="caption">
              MintLens writes the final memo from its latest scan when you sign, so the verdict and time can be newer.
              The receipt shows exactly what was written.
            </Txt>
          </View>
          <View style={styles.wrap}>
            <Tag color={tone} icon="shield-half" label={`${verdictLabel(xray.risk.verdict)} · ${xray.risk.score}`} />
            <Tag color={colors.cyan} icon="git-branch" label={landsOn === 'mainnet' ? 'Mainnet' : 'Devnet'} />
            <Tag
              color={sponsored ? colors.mint : colors.textSecondary}
              icon="flash"
              label={sponsored ? 'Fee sponsored' : 'Fee ≈ 0.000005 SOL'}
            />
          </View>
          <Txt variant="small">
            {sponsored
              ? 'MintLens pays the fee and sends the Memo. Your wallet only signs.'
              : 'Your wallet signs and sends the Memo and pays the network fee.'}
          </Txt>
          {landsOn === 'devnet' ? (
            <Txt variant="small">
              In Phantom, open Settings → Developer Settings, turn on Testnet Mode and select Solana Devnet. Turn it off
              when returning to mainnet.
            </Txt>
          ) : null}
          {switchRequired ? (
            <Notice
              icon="git-branch"
              message={'Switch MintLens to ' + landsOn + ' and reconnect your wallet on the same network.'}
              tone={colors.info}
            />
          ) : null}
          {error ? (
            <Notice
              actionLabel={error.batterySettings ? APP_SETTINGS_LABEL : undefined}
              icon="alert-circle"
              message={error.message}
              onAction={openAppSettings}
              tone={colors.danger}
            />
          ) : null}
          {needsSol && stampCluster === 'mainnet' ? (
            <Button
              full
              icon="git-branch"
              label="Switch to devnet"
              onPress={() => switchNetwork('devnet')}
              variant="secondary"
            />
          ) : null}
          {needsSol && stampCluster === 'devnet' ? (
            <Button
              full
              icon="water"
              label="Get devnet SOL from the faucet"
              onPress={() => Linking.openURL('https://faucet.solana.com').catch(() => undefined)}
              variant="secondary"
            />
          ) : null}
          <Button
            full
            icon={switchRequired ? 'git-branch' : 'finger-print'}
            label={
              switchRequired
                ? 'Switch to ' + landsOn
                : !sponsored
                  ? 'Pay fee on ' + stampCluster
                  : session.isConnected
                    ? 'Sign with wallet'
                    : 'Connect wallet & sign'
            }
            loading={busy}
            onPress={switchRequired ? () => switchNetwork(landsOn) : stamp}
            size="lg"
          />
        </>
      )}
    </Sheet>
  )
}

/* ---------------------------------------------------------------- share */

function topFindings(xray: XRayResponse): { label: string; tone: string }[] {
  if (xray.risk.criticalFlags.length > 0)
    return xray.risk.criticalFlags.slice(0, 3).map((label) => ({ label, tone: colors.danger }))
  const order = { fail: 0, warn: 1, info: 2, pass: 3 } as const
  return [...xray.risk.checks]
    .sort((a, b) => order[a.severity] - order[b.severity] || a.impact - b.impact)
    .slice(0, 3)
    .map((check) => ({ label: check.label, tone: severityColor(check.severity) }))
}

/** The image that gets shared: a verdict someone can read in a group chat without opening anything. */
function VerdictCard({ xray }: { xray: XRayResponse }) {
  const tone = verdictColor(xray.risk.verdict)
  return (
    <LinearGradient
      colors={['#0F1A30', '#070B14']}
      end={{ x: 1, y: 1 }}
      start={{ x: 0, y: 0 }}
      style={[styles.shareCard, { borderColor: alpha(tone, 0.5) }]}
    >
      <View style={styles.inline}>
        <Ionicons color={colors.mint} name="scan-circle" size={20} />
        <Txt color={colors.text} style={{ fontFamily: font.bold, fontSize: 14, letterSpacing: 0.4, flex: 1 }}>
          MintLens X-Ray
        </Txt>
        <Txt variant="caption">{xray.fetchedAt.slice(0, 10)}</Txt>
      </View>

      <View style={[styles.inline, { marginTop: space.md }]}>
        <TokenAvatar size={40} symbol={xray.token.symbol} uri={xray.token.imageUrl} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Txt numberOfLines={1} variant="h2">
            {xray.token.symbol}
          </Txt>
          <Txt numberOfLines={1} variant="caption">
            {xray.token.name} · {shortAddress(xray.mint, 4)} · {xray.token.verified ? 'CoinGecko listed' : 'Unlisted'}
          </Txt>
        </View>
        <Txt variant="number">{fmtPrice(xray.market.priceUsd)}</Txt>
      </View>

      <View style={{ alignItems: 'center', marginTop: space.md }}>
        <VerdictGauge animate={false} score={xray.risk.score} size={156} verdict={xray.risk.verdict} />
      </View>
      <Txt style={{ textAlign: 'center', marginTop: 6 }} variant="h3">
        {xray.risk.headline}
      </Txt>

      <View style={{ gap: 6, marginTop: space.md }}>
        {topFindings(xray).map((finding) => (
          <View key={finding.label} style={styles.finding}>
            <View style={[styles.findingDot, { backgroundColor: finding.tone }]} />
            <Txt color={colors.text} numberOfLines={2} style={{ flex: 1 }} variant="small">
              {finding.label}
            </Txt>
          </View>
        ))}
      </View>

      <View style={styles.shareStats}>
        <View style={styles.shareStat}>
          <Txt variant="label">Liquidity</Txt>
          <Txt variant="number">{fmtUsd(xray.market.liquidityUsd)}</Txt>
        </View>
        <View style={styles.shareStat}>
          <Txt variant="label">Holders</Txt>
          <Txt variant="number">{fmtCount(xray.holders.count)}</Txt>
        </View>
        <View style={styles.shareStat}>
          <Txt variant="label">Top 10</Txt>
          <Txt variant="number">{fmtShare(xray.holders.top10Pct, 0)}</Txt>
        </View>
      </View>

      {/* Credit on the image itself, readable after a chat app compresses it. */}
      <Txt color={colors.textSecondary} style={styles.shareCredit} variant="small">
        Data provided by CoinGecko · On-chain data provided by GeckoTerminal
      </Txt>
      <Txt color={colors.textMuted} style={{ textAlign: 'center' }} variant="caption">
        Not financial advice. A risk screen, not a guarantee.
      </Txt>
    </LinearGradient>
  )
}

export function ShareSheet({ onClose, visible, xray }: { onClose: () => void; visible: boolean; xray: XRayResponse }) {
  const cardRef = useRef<ComponentRef<typeof View>>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const base = apiBase()
  const summary = [
    `${xray.token.symbol} (${shortAddress(xray.mint, 4)}, ${xray.token.verified ? 'CoinGecko listed' : 'Unlisted'}) — ${verdictLabel(xray.risk.verdict)} ${xray.risk.score}/100 on MintLens X-Ray.`,
    `${xray.risk.headline}: ${xray.risk.summary}`,
    base ? `${base}/token/${xray.mint}` : xray.mint,
    `${ATTRIBUTION.coingecko.label}: ${ATTRIBUTION.coingecko.url}`,
    `${ATTRIBUTION.geckoterminal.label}: ${ATTRIBUTION.geckoterminal.url}`,
  ].join('\n')

  async function shareImage() {
    setBusy(true)
    setError(null)
    try {
      const uri = await captureRef(cardRef, { format: 'png', quality: 1, result: 'tmpfile' })
      if (await Sharing.isAvailableAsync())
        await Sharing.shareAsync(uri, { mimeType: 'image/png', dialogTitle: `Share ${xray.token.symbol} verdict` })
      else await Share.share({ message: summary })
    } catch (failure) {
      setError(describeError(failure).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet
      onClose={onClose}
      subtitle="Warn the group chat before someone apes in."
      title="Share the verdict"
      visible={visible}
    >
      <View collapsable={false} ref={cardRef} style={styles.capture}>
        <VerdictCard xray={xray} />
      </View>
      {error ? <Notice icon="alert-circle" message={error} tone={colors.danger} /> : null}
      <Button full icon="image" label="Share as image" loading={busy} onPress={shareImage} size="lg" />
      <Button
        full
        icon="chatbox-ellipses"
        label="Share as text"
        onPress={() => void Share.share({ message: summary }).catch(() => undefined)}
        variant="secondary"
      />
    </Sheet>
  )
}

/* ------------------------------------------------------------ action bar */

function BarButton({
  accessibilityLabel,
  active = false,
  badge,
  icon,
  label,
  onPress,
}: {
  accessibilityLabel?: string
  /** Lit up in mint: the action is already in effect for this token. */
  active?: boolean
  badge?: number
  icon: IconName
  label: string
  onPress: () => void
}) {
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityRole="button"
      onPress={() => {
        haptic.tap()
        onPress()
      }}
      style={({ pressed }) => [styles.barButton, pressed && { opacity: 0.65 }]}
    >
      <View>
        <Ionicons color={active ? colors.mint : colors.text} name={icon} size={20} />
        {badge !== undefined ? (
          <View style={styles.badge}>
            <Txt color={colors.bg} style={styles.badgeLabel}>
              {badge}
            </Txt>
          </View>
        ) : null}
      </View>
      <Txt
        color={active ? colors.mint : colors.textSecondary}
        style={{ fontSize: 10.5, lineHeight: 13 }}
        variant="caption"
      >
        {label}
      </Txt>
    </Pressable>
  )
}

export function ActionBar({
  bottomInset,
  extraChecking = false,
  extraUnverified = false,
  lookalikeLeader = null,
  onOpenListed,
  onShare,
  onStamp,
  onSwap,
  onWatch,
  unsellable = false,
  watching,
  xray,
}: {
  bottomInset: number
  extraChecking?: boolean
  extraUnverified?: boolean
  lookalikeLeader?: LookalikeToken | null
  onOpenListed?: (mint: string) => void
  onShare: () => void
  onStamp: () => void
  onSwap: () => void
  onWatch: () => void
  unsellable?: boolean
  /** Armed watchdogs the signed-in wallet already has on this token. */
  watching: number
  xray: XRayResponse
}) {
  const risky = xray.risk.verdict === 'DANGER'
  const shortMint = shortAddress(xray.mint, 4)
  const strip = lookalikeLeader
    ? {
        tone: colors.danger,
        text: `Unlisted · Listed: ${shortAddress(lookalikeLeader.mint, 4)}`,
        actionLabel: onOpenListed ? 'View listed' : undefined,
        onAction: onOpenListed ? () => onOpenListed(lookalikeLeader.mint) : undefined,
      }
    : unsellable
      ? {
          tone: colors.danger,
          text: `No Jupiter exit route for ${shortMint} — buys paused`,
        }
      : extraChecking && !xray.token.verified
        ? {
            tone: colors.caution,
            text: `Checking same-ticker tokens & exit route for ${shortMint}…`,
          }
        : extraUnverified && !xray.token.verified
          ? {
              tone: colors.caution,
              text: `Lookalike check unverified · verify ${shortMint} before swapping`,
            }
          : null

  return (
    <View style={[styles.barWrap, { paddingBottom: Math.max(bottomInset, 10) }]}>
      {strip ? (
        <View style={[styles.barStrip, { borderBottomColor: alpha(strip.tone, 0.25) }]}>
          <Ionicons color={strip.tone} name="alert-circle" size={14} />
          <Txt color={strip.tone} numberOfLines={1} style={{ flex: 1 }} variant="caption">
            {strip.text}
          </Txt>
          {strip.actionLabel && strip.onAction ? (
            <Pressable
              accessibilityRole="button"
              hitSlop={8}
              onPress={() => {
                haptic.tap()
                strip.onAction?.()
              }}
            >
              <Txt color={colors.mint} variant="smallStrong">
                {strip.actionLabel}
              </Txt>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <View style={styles.bar}>
        {/* Armed: a filled bell in mint, with the count once there is more than one. Tapping still adds a rule. */}
        <BarButton
          accessibilityLabel={
            watching > 0
              ? `Watching with ${watching} watchdog${watching === 1 ? '' : 's'}. Add another.`
              : 'Watch this token'
          }
          active={watching > 0}
          badge={watching > 1 ? watching : undefined}
          icon={watching > 0 ? 'notifications' : 'notifications-outline'}
          label={watching > 0 ? 'Watching' : 'Watch'}
          onPress={onWatch}
        />
        <BarButton icon="ribbon-outline" label="Stamp" onPress={onStamp} />
        <BarButton icon="share-social-outline" label="Share" onPress={onShare} />
        <Button
          icon="swap-horizontal"
          label={lookalikeLeader ? `Swap ${shortMint}` : risky ? `Swap ${shortMint}` : 'Guarded swap'}
          onPress={onSwap}
          style={{ flex: 1 }}
          variant={risky || lookalikeLeader ? 'danger' : xray.risk.verdict === 'SAFE' ? 'primary' : 'secondary'}
        />
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  inline: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  rule: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 12,
    borderRadius: radius.md,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
  },
  ruleActive: { borderColor: alpha(colors.mint, 0.55), backgroundColor: alpha(colors.mint, 0.06) },
  ruleDisabled: { opacity: 0.48 },
  ruleIcon: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.cardAlt,
    alignItems: 'center',
    justifyContent: 'center',
  },
  memo: {
    padding: 12,
    borderRadius: radius.md,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
  },
  receipt: {
    alignItems: 'center',
    gap: 8,
    padding: space.xl,
    borderRadius: radius.lg,
    borderWidth: 1,
    backgroundColor: alpha(colors.mint, 0.06),
  },
  capture: { backgroundColor: colors.bgElevated },
  shareCard: { borderRadius: radius.lg, borderWidth: 1, padding: space.lg },
  finding: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  findingDot: { width: 6, height: 6, borderRadius: 3, marginTop: 6 },
  shareStats: { flexDirection: 'row', gap: 8, marginTop: space.md },
  shareStat: { flex: 1, gap: 3, padding: 10, borderRadius: radius.sm, backgroundColor: alpha(colors.white, 0.04) },
  shareCredit: { textAlign: 'center', marginTop: space.md, fontSize: 12.5, lineHeight: 17 },
  barWrap: {
    backgroundColor: colors.bgElevated,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  barStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: space.md,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingTop: 10,
    paddingHorizontal: space.md,
  },
  barButton: { width: 54, height: 46, alignItems: 'center', justifyContent: 'center', gap: 3 },
  badge: {
    position: 'absolute',
    top: -5,
    right: -9,
    minWidth: 15,
    height: 15,
    paddingHorizontal: 3,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.mint,
  },
  badgeLabel: { fontFamily: font.bold, fontSize: 9.5, lineHeight: 12 },
})
