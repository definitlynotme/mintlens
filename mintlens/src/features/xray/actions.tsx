import Ionicons from '@expo/vector-icons/Ionicons'
import { useQueryClient } from '@tanstack/react-query'
import { LinearGradient } from 'expo-linear-gradient'
import * as Linking from 'expo-linking'
import * as Sharing from 'expo-sharing'
import { useRef, useState, type ComponentRef } from 'react'
import { Pressable, Share, StyleSheet, View } from 'react-native'
import { captureRef } from 'react-native-view-shot'

import { Sheet } from '@/components/sheet'
import { TokenAvatar } from '@/components/token-avatar'
import { Button, Chip, Notice, Tag, Txt, type IconName } from '@/components/ui'
import { VerdictGauge } from '@/components/verdict'
import { useAppCluster } from '@/features/cluster/data-access/cluster-provider'
import { useWalletSession } from '@/features/wallet/data-access/use-wallet-session'
import { executeStamp, InsufficientSolError, type StampCluster } from '@/features/wallet/util/execute-stamp'
import { api } from '@/lib/api/client'
import type { AlertType, XRayResponse } from '@/lib/api/contract'
import { useHealth } from '@/lib/api/hooks'
import { describeError, isUserCancel } from '@/lib/errors'
import { fmtCount, fmtPrice, fmtShare, fmtUsd, shortAddress } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { requestNotifications } from '@/lib/notifications'
import { useNotify } from '@/lib/notify'
import type { StampRecord } from '@/lib/storage'
import { alpha, colors, font, radius, severityColor, space, verdictColor, verdictLabel } from '@/lib/theme'

/* ------------------------------------------------------------- watchdog */

interface RuleOption {
  type: AlertType
  icon: IconName
  title: string
  hint: string
  presets: { label: string; value: number }[]
}

function ruleOptions(xray: XRayResponse): RuleOption[] {
  const price = xray.market.priceUsd
  const top10 = xray.holders.top10Pct
  const options: RuleOption[] = [
    {
      type: 'VERDICT_WORSENS',
      icon: 'shield-half',
      title: 'Verdict gets worse',
      hint: 'The moment the X-Ray drops a level',
      presets: [],
    },
    {
      type: 'LIQUIDITY_DROP_PCT',
      icon: 'water',
      title: 'Liquidity is pulled',
      hint: 'Liquidity falls by this much from now',
      presets: [
        { label: '−10%', value: 10 },
        { label: '−25%', value: 25 },
        { label: '−50%', value: 50 },
      ],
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
  const session = useWalletSession()
  const notify = useNotify()
  const queryClient = useQueryClient()
  const options = ruleOptions(xray)
  const [type, setType] = useState<AlertType>('VERDICT_WORSENS')
  const [presetIndex, setPresetIndex] = useState(1)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const selected = options.find((option) => option.type === type) ?? options[0]
  const preset = selected.presets[Math.min(presetIndex, selected.presets.length - 1)]

  async function create() {
    setBusy(true)
    setError(null)
    try {
      const token = await session.ensureToken()
      await api.createAlert(token, { mint: xray.mint, type: selected.type, threshold: preset?.value ?? 0 })
      const allowed = await requestNotifications()
      await queryClient.invalidateQueries({ queryKey: ['alerts'] })
      onClose()
      if (allowed) notify.success('Watchdog armed', `${xray.token.symbol}: ${selected.title.toLowerCase()}`)
      else notify.warning('Watchdog armed, notifications off', 'Allow notifications for MintLens to be alerted.')
    } catch (failure) {
      if (!isUserCancel(failure)) haptic.error()
      setError(describeError(failure).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet
      onClose={onClose}
      subtitle={`Get a notification the moment ${xray.token.symbol} changes.`}
      title="Set a watchdog"
      visible={visible}
    >
      <View style={{ gap: 8 }}>
        {options.map((option) => {
          const active = option.type === selected.type
          return (
            <Pressable
              key={option.type}
              onPress={() => {
                haptic.tap()
                setType(option.type)
                setPresetIndex(1)
              }}
              style={[styles.rule, active && styles.ruleActive]}
            >
              <View style={[styles.ruleIcon, active && { backgroundColor: alpha(colors.mint, 0.16) }]}>
                <Ionicons color={active ? colors.mint : colors.textSecondary} name={option.icon} size={18} />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Txt variant="bodyStrong">{option.title}</Txt>
                <Txt variant="caption">{option.hint}</Txt>
              </View>
              <Ionicons
                color={active ? colors.mint : colors.textFaint}
                name={active ? 'radio-button-on' : 'radio-button-off'}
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
              onPress={() => setPresetIndex(index)}
              selected={preset === option}
            />
          ))}
        </View>
      ) : null}

      {error ? <Notice icon="alert-circle" message={error} tone={colors.danger} /> : null}

      <Button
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
        Watchdogs belong to your wallet through Sign In With Solana. No account, no email, nothing to pay.
      </Txt>
    </Sheet>
  )
}

/* ---------------------------------------------------------------- stamp */

export function StampSheet({ onClose, visible, xray }: { onClose: () => void; visible: boolean; xray: XRayResponse }) {
  const session = useWalletSession()
  const { client, cluster } = useAppCluster()
  const health = useHealth()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [needsSol, setNeedsSol] = useState(false)
  const [done, setDone] = useState<StampRecord | null>(null)

  const stampCluster: StampCluster = cluster.id === 'solana:mainnet' ? 'mainnet' : 'devnet'
  const sponsored = stampCluster === 'devnet' && health.data?.features.sponsoredStamps === true
  const tone = verdictColor(xray.risk.verdict)

  async function stamp() {
    setBusy(true)
    setError(null)
    setNeedsSol(false)
    try {
      const walletAddress = session.address ?? (await session.connect()).address
      const record = await executeStamp({ client, cluster: stampCluster, wallet: session.wallet, walletAddress, xray })
      haptic.success()
      setDone(record)
    } catch (failure) {
      if (failure instanceof InsufficientSolError) setNeedsSol(true)
      if (!isUserCancel(failure)) haptic.error()
      setError(describeError(failure).message)
    } finally {
      setBusy(false)
    }
  }

  function close() {
    setDone(null)
    setError(null)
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
            <Txt variant="label">Memo your wallet will sign</Txt>
            <Txt style={{ marginTop: 6 }} variant="mono">
              MintLens X-Ray | {xray.token.symbol} {shortAddress(xray.mint, 6)} | {verdictLabel(xray.risk.verdict)}{' '}
              {xray.risk.score}/100 | {xray.fetchedAt.slice(0, 16)}Z
            </Txt>
          </View>
          <View style={styles.wrap}>
            <Tag color={tone} icon="shield-half" label={`${verdictLabel(xray.risk.verdict)} · ${xray.risk.score}`} />
            <Tag color={colors.cyan} icon="git-branch" label={stampCluster === 'mainnet' ? 'Mainnet' : 'Devnet'} />
            <Tag
              color={sponsored ? colors.mint : colors.textSecondary}
              icon="flash"
              label={sponsored ? 'Fee sponsored' : 'Fee ≈ 0.000005 SOL'}
            />
          </View>
          <Txt variant="small">
            {sponsored
              ? 'Your wallet only signs. The MintLens relayer pays the fee and broadcasts, so this works with an empty wallet.'
              : `Your wallet signs and sends a Memo transaction on ${stampCluster}. Switch network in Me → Settings.`}
          </Txt>
          {error ? <Notice icon="alert-circle" message={error} tone={colors.danger} /> : null}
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
            icon="finger-print"
            label={session.isConnected ? 'Sign with wallet' : 'Connect wallet & sign'}
            loading={busy}
            onPress={stamp}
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
            {xray.token.name} · {shortAddress(xray.mint, 4)}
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

      <Txt color={colors.textMuted} style={{ textAlign: 'center', marginTop: space.md }} variant="caption">
        Data provided by CoinGecko · On-chain data provided by GeckoTerminal
      </Txt>
      <Txt color={colors.textFaint} style={{ textAlign: 'center' }} variant="caption">
        Not financial advice. A risk screen, not a guarantee.
      </Txt>
    </LinearGradient>
  )
}

export function ShareSheet({ onClose, visible, xray }: { onClose: () => void; visible: boolean; xray: XRayResponse }) {
  const cardRef = useRef<ComponentRef<typeof View>>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const summary = `${xray.token.symbol} — ${verdictLabel(xray.risk.verdict)} ${xray.risk.score}/100 on MintLens X-Ray.\n${xray.risk.headline}: ${xray.risk.summary}\n${xray.mint}\nData provided by CoinGecko · On-chain data provided by GeckoTerminal`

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

function BarButton({ icon, label, onPress }: { icon: IconName; label: string; onPress: () => void }) {
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      onPress={() => {
        haptic.tap()
        onPress()
      }}
      style={({ pressed }) => [styles.barButton, pressed && { opacity: 0.65 }]}
    >
      <Ionicons color={colors.text} name={icon} size={20} />
      <Txt color={colors.textSecondary} style={{ fontSize: 10.5, lineHeight: 13 }} variant="caption">
        {label}
      </Txt>
    </Pressable>
  )
}

export function ActionBar({
  bottomInset,
  onShare,
  onStamp,
  onSwap,
  onWatch,
  xray,
}: {
  bottomInset: number
  onShare: () => void
  onStamp: () => void
  onSwap: () => void
  onWatch: () => void
  xray: XRayResponse
}) {
  const risky = xray.risk.verdict === 'DANGER'
  return (
    <View style={[styles.bar, { paddingBottom: Math.max(bottomInset, 10) }]}>
      <BarButton icon="notifications-outline" label="Watch" onPress={onWatch} />
      <BarButton icon="ribbon-outline" label="Stamp" onPress={onStamp} />
      <BarButton icon="share-social-outline" label="Share" onPress={onShare} />
      <Button
        icon="swap-horizontal"
        label={risky ? 'Swap anyway' : 'Guarded swap'}
        onPress={onSwap}
        style={{ flex: 1 }}
        variant={risky ? 'danger' : xray.risk.verdict === 'SAFE' ? 'primary' : 'secondary'}
      />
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
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingTop: 10,
    paddingHorizontal: space.md,
    backgroundColor: colors.bgElevated,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  barButton: { width: 54, height: 46, alignItems: 'center', justifyContent: 'center', gap: 3 },
})
