import Ionicons from '@expo/vector-icons/Ionicons'
import * as Clipboard from 'expo-clipboard'
import * as Linking from 'expo-linking'
import { useRouter } from 'expo-router'
import { useEffect, useState, type ReactNode } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native'

import { canDraw, PriceChart, ShareBar, Sparkline } from '@/components/charts'
import { TokenAvatar } from '@/components/token-avatar'
import {
  Card,
  Chip,
  Divider,
  Notice,
  SectionHeader,
  Segmented,
  StatTile,
  Tag,
  Txt,
  type IconName,
} from '@/components/ui'
import { VerdictGauge } from '@/components/verdict'
import { useOhlcv } from '@/lib/api/hooks'
import type {
  ChartRange,
  FlowWindow,
  RiskCheck,
  RiskSeverity,
  SourceState,
  SourceStatus,
  XRayResponse,
} from '@/lib/api/contract'
import {
  fmtAge,
  fmtBps,
  fmtCount,
  fmtMultiple,
  fmtPct,
  fmtPrice,
  fmtShare,
  fmtUsd,
  shortAddress,
  timeAgo,
} from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { useTicker } from '@/lib/hooks'
import { useNotify } from '@/lib/notify'
import { alpha, changeColor, colors, radius, severityColor, space, verdictColor } from '@/lib/theme'

/* ---------------------------------------------------------------- shared */

function stateOf(xray: XRayResponse, id: SourceStatus['id']): SourceState | null {
  return xray.sources.find((source) => source.id === id)?.state ?? null
}

/** Explains honestly why a section is empty: plan limit, rate limit, or simply no data. */
function Gap({ state, what }: { state: SourceState | null; what: string }) {
  if (state === 'plan_restricted') {
    return (
      <Notice
        icon="lock-closed"
        message={`${what}: available when the MintLens API runs on the CoinGecko Analyst plan.`}
        tone={colors.violet}
      />
    )
  }
  if (state === 'rate_limited' || state === 'unavailable') {
    return (
      <Notice
        icon="cloud-offline"
        message={
          state === 'rate_limited'
            ? `${what}: the CoinGecko rate limit was reached. Pull down to rescan in a minute.`
            : `${what}: CoinGecko is slow to answer right now. MintLens asks again in a few seconds; pull down to rescan if this stays empty.`
        }
        tone={colors.caution}
      />
    )
  }
  return (
    <Txt color={colors.textMuted} variant="small">
      {what}: nothing reported for this token yet.
    </Txt>
  )
}

function SectionCard({
  children,
  hint,
  right,
  title,
}: {
  children: ReactNode
  hint?: string
  right?: ReactNode
  title: string
}) {
  return (
    <Card>
      <SectionHeader hint={hint} right={right} title={title} />
      {children}
    </Card>
  )
}

function KeyValue({ label, tone, value }: { label: string; tone?: string; value: string }) {
  return (
    <View style={styles.keyValue}>
      <Txt variant="small">{label}</Txt>
      <Txt color={tone} numberOfLines={1} style={{ flexShrink: 1, textAlign: 'right' }} variant="smallStrong">
        {value}
      </Txt>
    </View>
  )
}

function AddressRow({
  address,
  children,
  label,
  onPress,
}: {
  address: string
  children?: ReactNode
  label?: string | null
  onPress?: () => void
}) {
  return (
    <Pressable
      disabled={!onPress}
      onPress={onPress}
      style={({ pressed }) => [styles.addressRow, pressed && { opacity: 0.7 }]}
    >
      <View style={{ flex: 1, minWidth: 0 }}>
        <Txt numberOfLines={1} variant="smallStrong">
          {label || shortAddress(address, 5)}
        </Txt>
        {label ? (
          <Txt numberOfLines={1} variant="caption">
            {shortAddress(address, 5)}
          </Txt>
        ) : null}
      </View>
      {children}
    </Pressable>
  )
}

/* ------------------------------------------------------------------ hero */

const SCAN_STEPS = [
  'Reading liquidity pools…',
  'Checking mint and freeze authority on-chain…',
  'Counting holders and concentration…',
  'Measuring buy and sell pressure…',
  'Scoring the risk…',
]

export function XRayLoading({ mint }: { mint: string }) {
  const [step, setStep] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setStep((current) => (current + 1) % SCAN_STEPS.length), 1100)
    return () => clearInterval(timer)
  }, [])
  return (
    <Card style={styles.heroCard}>
      <View style={styles.loadingRing}>
        <ActivityIndicator color={colors.mint} size="large" />
      </View>
      <Txt style={{ textAlign: 'center' }} variant="h2">
        X-Raying {shortAddress(mint, 4)}
      </Txt>
      <Txt style={{ textAlign: 'center' }} variant="small">
        {SCAN_STEPS[step]}
      </Txt>
    </Card>
  )
}

export function Hero({ xray }: { xray: XRayResponse }) {
  const { market, risk, token } = xray
  const tone = verdictColor(risk.verdict)
  const onchain = xray.security.onchainVerified
  // A pool with nothing left in it still reports a price: the last trade against an empty reserve.
  // Nobody can sell at it, so a green "+13,000% 24h" next to it would be the most misleading line on the screen.
  const noMarket = market.liquidityUsd !== null && market.liquidityUsd < 1
  // The issuer powers still live, by the same security data the checks read. Unknown is not claimed.
  const mintPower = xray.security.mintAuthority === true
  const freezePower = xray.security.freezeAuthority === true
  const powers =
    mintPower && freezePower
      ? ' Its mint and freeze authorities are read as normal issuer powers.'
      : mintPower
        ? ' Its mint authority is read as a normal issuer power.'
        : freezePower
          ? ' Its freeze authority is read as a normal issuer power.'
          : ''
  return (
    <Card style={[styles.heroCard, { borderColor: alpha(tone, 0.4) }]}>
      <View style={styles.heroTop}>
        <TokenAvatar size={46} symbol={token.symbol} uri={token.imageUrl} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={styles.inline}>
            <Txt numberOfLines={1} style={{ flexShrink: 1 }} variant="h2">
              {token.symbol}
            </Txt>
            {token.verified ? <Ionicons color={colors.cyan} name="checkmark-circle" size={17} /> : null}
          </View>
          <Txt numberOfLines={1} variant="caption">
            {token.name}
          </Txt>
        </View>
        <View style={{ alignItems: 'flex-end' }}>
          <Txt
            color={noMarket ? colors.textSecondary : undefined}
            style={{ fontSize: 18, lineHeight: 23 }}
            variant="number"
          >
            {fmtPrice(market.priceUsd)}
          </Txt>
          {noMarket ? (
            <Txt color={colors.danger} variant="smallStrong">
              last trade · no liquidity
            </Txt>
          ) : (
            <Txt color={changeColor(market.change.h24)} variant="smallStrong">
              {fmtPct(market.change.h24)} 24h
            </Txt>
          )}
        </View>
      </View>

      <View style={{ alignItems: 'center', marginTop: space.sm }}>
        <VerdictGauge score={risk.score} size={148} verdict={risk.verdict} />
      </View>

      <Txt style={{ textAlign: 'center', marginTop: space.xs }} variant="h2">
        {risk.headline}
      </Txt>
      <Txt style={{ textAlign: 'center', marginTop: 4 }} variant="body">
        {risk.summary}
      </Txt>
      <Txt color={colors.textMuted} style={{ textAlign: 'center', marginTop: 4 }} variant="caption">
        Score 0–100: 75+ Low risk · 45–74 Caution · &lt;45 or deal-breaker High risk.
      </Txt>
      {risk.trusted === true ? (
        // The rule that applied, not praise. The second sentence names the issuer powers it still has, if any: why a
        // token with them can still score well.
        <View style={styles.trustedNote}>
          <Ionicons color={colors.textSecondary} name="information-circle-outline" size={15} style={{ marginTop: 1 }} />
          <Txt color={colors.textSecondary} style={{ flex: 1 }} variant="caption">
            {`Established project: listed on CoinGecko, trading for 30+ days, with at least $100K of liquidity.${powers}`}
          </Txt>
        </View>
      ) : null}

      <View style={styles.heroTags}>
        <Tag
          color={colors.textSecondary}
          icon="layers"
          label={`${risk.coverage.available}/${risk.coverage.total} signals`}
        />
        {/* A fact about where the data came from, not a seal of approval: neutral, whatever the verdict. */}
        {onchain === true ? (
          <Tag color={colors.textSecondary} icon="cube-outline" label="Authorities read on-chain" />
        ) : null}
        {onchain === false ? <Tag color={colors.caution} icon="alert" label="RPC disagrees with API" /> : null}
        {token.verified ? <Tag color={colors.cyan} icon="ribbon" label="Listed on CoinGecko" /> : null}
        {/* About the project's listing details, never about safety: neutral, like the on-chain tag. */}
        {token.gtVerified === true ? (
          <Tag
            color={colors.textSecondary}
            icon="document-text-outline"
            label="Project info verified on GeckoTerminal"
          />
        ) : null}
      </View>

      {xray.stale ? (
        <View style={{ marginTop: space.md }}>
          <Notice
            icon="time"
            message="CoinGecko is busy right now, so some of this is cached from the last 15 minutes."
            tone={colors.caution}
          />
        </View>
      ) : null}
    </Card>
  )
}

export function CriticalFlags({ flags }: { flags: string[] }) {
  if (flags.length === 0) return null
  return (
    <Card tone={colors.danger}>
      <View style={[styles.inline, { marginBottom: space.sm }]}>
        <Ionicons color={colors.danger} name="warning" size={18} />
        <Txt color={colors.danger} variant="h3">
          {flags.length === 1 ? 'Deal-breaker' : `${flags.length} deal-breakers`}
        </Txt>
      </View>
      <View style={{ gap: 8 }}>
        {flags.map((flag) => (
          <View key={flag} style={styles.flagRow}>
            <View style={styles.flagDot} />
            <Txt color={colors.text} style={{ flex: 1 }} variant="small">
              {flag}
            </Txt>
          </View>
        ))}
      </View>
    </Card>
  )
}

/* ----------------------------------------------------------------- chart */

const RANGES: readonly { label: string; value: ChartRange }[] = [
  { label: '1H', value: '1H' },
  { label: '6H', value: '6H' },
  { label: '1D', value: '1D' },
  { label: '1W', value: '1W' },
  { label: '1M', value: '1M' },
]

export function ChartSection({ xray }: { xray: XRayResponse }) {
  const [range, setRange] = useState<ChartRange>('1D')
  // Until settled, a default range without a chart gives way once: to the first hour when that has one (a token
  // that just launched), else to the month (one that stopped trading). Settled for good once decided or picked.
  const [settled, setSettled] = useState(false)
  // No range has enough trades for a chart: the card shrinks to one line.
  const [bare, setBare] = useState(false)
  const pool = xray.pools[0]?.address ?? null
  const nowSeconds = useTicker(60_000) / 1000
  const ohlcv = useOhlcv(xray.mint, range, pool)
  const current = ohlcv.data?.range === range ? ohlcv.data : undefined
  const loading = ohlcv.isPending || (ohlcv.isFetching && ohlcv.data?.range !== range)

  const fallback = !settled && range === '1D' && current !== undefined && !canDraw(current.candles, '1D', nowSeconds)
  const hour = useOhlcv(fallback && current?.pool ? xray.mint : null, '1H', pool)
  const hourCandles = hour.data?.range === '1H' ? hour.data.candles : undefined
  const hourEmpty = hourCandles !== undefined && !canDraw(hourCandles, '1H', nowSeconds)
  const month = useOhlcv(fallback && hourEmpty ? xray.mint : null, '1M', pool)
  const monthCandles = month.data?.range === '1M' ? month.data.candles : undefined

  if (!settled && current !== undefined) {
    if (!fallback || hour.isError || month.isError) setSettled(true)
    else if (current.pool === null) {
      // No pool trades it at all: nothing to look for in other ranges.
      setBare(true)
      setSettled(true)
    } else if (hourCandles !== undefined && !hourEmpty) {
      setRange('1H')
      setSettled(true)
    } else if (monthCandles !== undefined) {
      if (canDraw(monthCandles, '1M', nowSeconds)) setRange('1M')
      else setBare(true)
      setSettled(true)
    }
  }

  if (bare)
    return (
      <Card>
        <View style={styles.chartBare}>
          <Ionicons color={colors.textMuted} name="pulse" size={20} />
          <Txt variant="small">No price chart yet: too few trades.</Txt>
        </View>
      </Card>
    )
  return (
    <Card>
      <PriceChart
        candles={current?.candles}
        failed={ohlcv.isError}
        liveChange24h={xray.market.change.h24}
        livePrice={xray.market.priceUsd}
        // While other ranges are being looked at, a placeholder rather than a flash of "no history".
        loading={loading || fallback}
        onRetry={() => void ohlcv.refetch()}
        range={range}
      />
      <View style={{ marginTop: space.md }}>
        <Segmented
          onChange={(next) => {
            setSettled(true)
            setRange(next)
          }}
          options={RANGES}
          value={range}
        />
      </View>
      <Txt style={{ marginTop: 8 }} variant="caption">
        {pool ? `OHLCV from ${xray.pools[0].dex} · ${xray.pools[0].name}` : 'OHLCV from the deepest pool'} · hold and
        drag to inspect
      </Txt>
    </Card>
  )
}

export function StatsGrid({ xray }: { xray: XRayResponse }) {
  const { holders, market, security } = xray
  const liquidity = market.liquidityUsd
  // A drained pool reports a reserve of a fraction of a cent: ratios against it are meaningless. Unknown liquidity
  // (null) says nothing either way: no ratio, no turnover and no "nothing behind it".
  const backed = liquidity !== null && liquidity >= 1
  const drained = liquidity !== null && liquidity < 1
  const ratio = backed && market.fdvUsd ? market.fdvUsd / liquidity : null
  const turnover = backed && market.volume24hUsd ? market.volume24hUsd / liquidity : null
  // No liquidity for the token itself: its pools' combined reserves (both sides) cap it, shown as a cap and never as
  // the liquidity. Every other reader of the liquidity (watchdog baselines, swap, pools) keeps `liquidityUsd`.
  const ceiling = liquidity === null && typeof market.poolReserveUsd === 'number' ? market.poolReserveUsd : null
  return (
    <View style={{ gap: 8 }}>
      <View style={styles.statRow}>
        <StatTile
          label="Liquidity"
          sub={`${market.poolCount} pool${market.poolCount === 1 ? '' : 's'}`}
          value={ceiling !== null ? `≤ ${fmtUsd(ceiling)}` : fmtUsd(liquidity)}
        />
        <StatTile
          label="FDV"
          sub={ratio ? `${fmtMultiple(ratio)} liquidity` : market.fdvUsd && drained ? 'nothing behind it' : undefined}
          value={fmtUsd(market.fdvUsd)}
        />
        <StatTile
          label="24h volume"
          sub={turnover ? `${fmtMultiple(turnover)} turnover` : undefined}
          value={fmtUsd(market.volume24hUsd)}
        />
      </View>
      <View style={styles.statRow}>
        <StatTile
          label="Holders"
          sub={
            holders.trendChangePct !== null
              ? `${fmtPct(holders.trendChangePct)} 7d`
              : holders.top10Pct !== null
                ? `Top 10: ${fmtShare(holders.top10Pct, 0)}`
                : undefined
          }
          value={fmtCount(holders.count)}
        />
        {/* With a full page of pools listed, the oldest one shown need not be the first one ever. */}
        <StatTile
          label="Pool age"
          sub={market.oldestPoolAgeIsLowerBound === true ? 'or older' : 'since launch'}
          value={
            market.oldestPoolAgeIsLowerBound === true && market.oldestPoolAgeHours !== null
              ? `${fmtAge(market.oldestPoolAgeHours)}+`
              : fmtAge(market.oldestPoolAgeHours)
          }
        />
        <StatTile
          label="GT score"
          sub="GeckoTerminal"
          tone={
            security.gtScore === null
              ? undefined
              : security.gtScore >= 70
                ? colors.safe
                : security.gtScore >= 40
                  ? colors.caution
                  : colors.danger
          }
          value={security.gtScore === null ? '—' : `${Math.round(security.gtScore)}`}
        />
      </View>
    </View>
  )
}

/* ------------------------------------------------------------- checklist */

const SEVERITY_ORDER: Record<RiskSeverity, number> = { fail: 0, warn: 1, info: 2, pass: 3 }
const SEVERITY_ICON: Record<RiskSeverity, IconName> = {
  fail: 'close-circle',
  warn: 'alert-circle',
  info: 'information-circle',
  pass: 'checkmark-circle',
}
const SOURCE_LABEL: Record<RiskCheck['source'], string> = {
  coingecko: 'CoinGecko',
  geckoterminal: 'GeckoTerminal',
  'solana-rpc': 'Solana RPC',
  derived: 'Derived',
}

function CheckRow({ check }: { check: RiskCheck }) {
  const color = severityColor(check.severity)
  return (
    <View style={styles.checkRow}>
      <Ionicons color={color} name={SEVERITY_ICON[check.severity]} size={20} style={{ marginTop: 1 }} />
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <View style={styles.inline}>
          <Txt style={{ flex: 1 }} variant="bodyStrong">
            {check.label}
          </Txt>
          {check.impact !== 0 ? (
            <Txt color={check.impact < 0 ? color : colors.safe} variant="number">
              {check.impact > 0 ? `+${check.impact}` : `−${Math.abs(check.impact)}`}
            </Txt>
          ) : null}
        </View>
        <Txt variant="small">{check.detail}</Txt>
        <Txt variant="caption">Source: {SOURCE_LABEL[check.source]}</Txt>
      </View>
    </View>
  )
}

export function Checklist({ xray }: { xray: XRayResponse }) {
  const [showPassed, setShowPassed] = useState(false)
  const sorted = [...xray.risk.checks].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.impact - b.impact,
  )
  const issues = sorted.filter((check) => check.severity !== 'pass')
  const passed = sorted.filter((check) => check.severity === 'pass')
  const visible = showPassed ? sorted : issues
  return (
    <SectionCard hint="Every point of the score, and where the signal came from" title="Why this verdict">
      <View style={{ gap: space.md }}>
        {visible.length === 0 ? <Txt variant="small">No issues found in the signals that were available.</Txt> : null}
        {visible.map((check, index) => (
          <View key={check.id} style={{ gap: space.md }}>
            {index > 0 ? <Divider /> : null}
            <CheckRow check={check} />
          </View>
        ))}
      </View>
      {passed.length > 0 ? (
        <Pressable
          onPress={() => {
            haptic.tap()
            setShowPassed((value) => !value)
          }}
          style={styles.togglePassed}
        >
          <Ionicons color={colors.safe} name="checkmark-done" size={16} />
          <Txt color={colors.textSecondary} style={{ flex: 1 }} variant="smallStrong">
            {showPassed ? 'Hide passed checks' : `${passed.length} check${passed.length === 1 ? '' : 's'} passed`}
          </Txt>
          <Ionicons color={colors.textMuted} name={showPassed ? 'chevron-up' : 'chevron-down'} size={16} />
        </Pressable>
      ) : null}
    </SectionCard>
  )
}

/* --------------------------------------------------------------- holders */

const DISTRIBUTION = [
  { key: 'top10', label: 'Top 10', color: colors.violet },
  { key: 'r11to20', label: '11–20', color: colors.cyan },
  { key: 'r21to40', label: '21–40', color: colors.mint },
  { key: 'rest', label: 'Everyone else', color: colors.borderStrong },
] as const

export function HoldersSection({ xray }: { xray: XRayResponse }) {
  const router = useRouter()
  const [expanded, setExpanded] = useState(false)
  const { holders } = xray
  const rows = expanded ? holders.topHolders : holders.topHolders.slice(0, 5)
  const trend = holders.trend.map((point) => point.count)
  return (
    <SectionCard
      hint={
        holders.top10Pct !== null
          ? `Top 10 wallets hold ${fmtShare(holders.top10Pct)} of supply`
          : 'Who owns the supply'
      }
      right={<Txt variant="number">{fmtCount(holders.count)}</Txt>}
      title="Holders"
    >
      <View style={{ gap: space.md }}>
        {holders.distribution ? (
          <View style={{ gap: 10 }}>
            <ShareBar
              parts={DISTRIBUTION.map((part) => ({ color: part.color, value: holders.distribution?.[part.key] ?? 0 }))}
            />
            <View style={styles.legend}>
              {DISTRIBUTION.map((part) => (
                <View key={part.key} style={styles.legendItem}>
                  <View style={[styles.legendDot, { backgroundColor: part.color }]} />
                  <Txt variant="caption">
                    {part.label} {fmtShare(holders.distribution?.[part.key], 0)}
                  </Txt>
                </View>
              ))}
            </View>
          </View>
        ) : null}

        {trend.length >= 2 ? (
          <View style={styles.trendRow}>
            <View style={{ flex: 1 }}>
              <Txt variant="label">Holder count trend</Txt>
              <Txt color={changeColor(holders.trendChangePct)} style={{ marginTop: 2 }} variant="number">
                {fmtPct(holders.trendChangePct)}
              </Txt>
            </View>
            <Sparkline data={trend} height={40} width={130} />
          </View>
        ) : (
          <Gap state={stateOf(xray, 'holders_chart')} what="Holder growth chart" />
        )}

        <Divider />

        {rows.length > 0 ? (
          <View>
            <View style={[styles.inline, { marginBottom: 6 }]}>
              <Txt style={{ flex: 1 }} variant="label">
                Largest wallets
              </Txt>
              <Txt variant="caption">{holders.topHoldersSource === 'solana-rpc' ? 'Solana RPC' : 'CoinGecko'}</Txt>
            </View>
            {rows.map((holder) => (
              <AddressRow
                address={holder.address}
                key={holder.address}
                label={holder.label}
                onPress={() => router.push({ pathname: '/wallet/[address]', params: { address: holder.address } })}
              >
                <View style={{ alignItems: 'flex-end' }}>
                  <Txt color={holder.percentage >= 10 ? colors.caution : colors.text} variant="number">
                    {fmtShare(holder.percentage, holder.percentage >= 10 ? 1 : 2)}
                  </Txt>
                  {holder.valueUsd !== null ? <Txt variant="caption">{fmtUsd(holder.valueUsd)}</Txt> : null}
                </View>
                <Ionicons color={colors.textFaint} name="chevron-forward" size={15} />
              </AddressRow>
            ))}
            {holders.topHolders.length > 5 ? (
              <Pressable onPress={() => setExpanded((value) => !value)} style={styles.more}>
                <Txt color={colors.mint} variant="smallStrong">
                  {expanded ? 'Show fewer' : `Show all ${holders.topHolders.length}`}
                </Txt>
              </Pressable>
            ) : null}
          </View>
        ) : (
          <Gap state={stateOf(xray, 'top_holders')} what="Largest holders and their profit and loss" />
        )}
      </View>
    </SectionCard>
  )
}

/* ------------------------------------------------------------------ flow */

type FlowKey = 'm5' | 'h1' | 'h6' | 'h24'
const FLOW_OPTIONS: readonly { label: string; value: FlowKey }[] = [
  { label: '5m', value: 'm5' },
  { label: '1h', value: 'h1' },
  { label: '6h', value: 'h6' },
  { label: '24h', value: 'h24' },
]

function FlowBars({ flow }: { flow: FlowWindow }) {
  const total = flow.buys + flow.sells
  const sellShare = total > 0 ? (flow.sells / total) * 100 : null
  return (
    <View style={{ gap: 10 }}>
      <ShareBar
        height={12}
        parts={[
          { color: colors.safe, value: flow.buys },
          { color: colors.danger, value: flow.sells },
        ]}
      />
      <View style={styles.flowNumbers}>
        <View>
          <Txt color={colors.safe} variant="number">
            {fmtCount(flow.buys)} buys
          </Txt>
          <Txt variant="caption">{fmtCount(flow.buyers)} buyers</Txt>
        </View>
        <View style={{ alignItems: 'center' }}>
          <Txt variant="number">{fmtUsd(flow.volumeUsd)}</Txt>
          <Txt variant="caption">volume</Txt>
        </View>
        <View style={{ alignItems: 'flex-end' }}>
          <Txt color={colors.danger} variant="number">
            {fmtCount(flow.sells)} sells
          </Txt>
          <Txt variant="caption">{fmtCount(flow.sellers)} sellers</Txt>
        </View>
      </View>
      <Txt variant="caption">
        {sellShare === null
          ? 'No trades in this window.'
          : `${fmtShare(sellShare, 0)} of trades in this window were sells.`}
      </Txt>
    </View>
  )
}

export function FlowSection({ xray }: { xray: XRayResponse }) {
  const [window, setWindow] = useState<FlowKey>('h1')
  const flow = xray.flow[window]
  return (
    <SectionCard hint="Buys vs sells across this token's pools" title="Order flow">
      <View style={{ gap: space.md }}>
        <Segmented onChange={setWindow} options={FLOW_OPTIONS} value={window} />
        {flow ? <FlowBars flow={flow} /> : <Gap state={stateOf(xray, 'pools')} what="Order flow" />}
      </View>
    </SectionCard>
  )
}

/* ------------------------------------------------------------- liquidity */

/**
 * The stretch of time the LP figures cover: a full day, or less when CoinGecko's latest page of events all
 * fall inside it.
 */
function windowOf(hours: number | undefined): string {
  return hours === undefined || !Number.isFinite(hours) || hours >= 23.5 ? '24h' : fmtAge(hours)
}

export function LiquiditySection({ xray }: { xray: XRayResponse }) {
  const [showAll, setShowAll] = useState(false)
  const pools = showAll ? xray.pools : xray.pools.slice(0, 3)
  const liquidity = xray.liquidity
  return (
    <SectionCard
      hint="Where it trades, and whether liquidity is being pulled"
      right={<Txt variant="number">{fmtUsd(xray.market.liquidityUsd)}</Txt>}
      title="Liquidity"
    >
      <View style={{ gap: space.md }}>
        {pools.length === 0 ? <Gap state={stateOf(xray, 'pools')} what="Liquidity pools" /> : null}
        {pools.map((pool) => (
          <View key={pool.address} style={styles.poolRow}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Txt numberOfLines={1} variant="smallStrong">
                {pool.name}
              </Txt>
              <Txt numberOfLines={1} variant="caption">
                {pool.dex} · {fmtAge(pool.ageHours)} old · vol {fmtUsd(pool.volume24hUsd)}
              </Txt>
            </View>
            <Txt variant="number">{fmtUsd(pool.liquidityUsd)}</Txt>
          </View>
        ))}
        {xray.pools.length > 3 ? (
          <Pressable onPress={() => setShowAll((value) => !value)} style={styles.more}>
            <Txt color={colors.mint} variant="smallStrong">
              {showAll ? 'Show fewer pools' : `Show all ${xray.pools.length} pools`}
            </Txt>
          </Pressable>
        ) : null}

        <Divider />

        {liquidity ? (
          <View style={{ gap: 10 }}>
            <View style={styles.inline}>
              <Txt style={{ flex: 1 }} variant="label">
                LP adds and removes · last {windowOf(liquidity.windowHours)}
              </Txt>
              {liquidity.drainPct !== null && liquidity.drainPct > 0 ? (
                <Tag
                  color={liquidity.drainPct >= 20 ? colors.danger : colors.caution}
                  icon="trending-down"
                  label={`${fmtShare(liquidity.drainPct, 0)} pulled`}
                />
              ) : null}
            </View>
            <ShareBar
              parts={[
                { color: colors.safe, value: liquidity.addedUsd },
                { color: colors.danger, value: liquidity.removedUsd },
              ]}
            />
            <View style={styles.flowNumbers}>
              <Txt color={colors.safe} variant="smallStrong">
                +{fmtUsd(liquidity.addedUsd)} added
              </Txt>
              <Txt color={colors.danger} variant="smallStrong">
                −{fmtUsd(liquidity.removedUsd)} removed
              </Txt>
            </View>
            {liquidity.events.slice(0, 5).map((event, index) => (
              // One transaction can add or remove in more than one pool: the position keeps keys unique.
              <View key={`${event.txHash}-${event.kind}-${index}`} style={styles.eventRow}>
                <Ionicons
                  color={event.kind === 'add' ? colors.safe : colors.danger}
                  name={event.kind === 'add' ? 'add-circle' : 'remove-circle'}
                  size={17}
                />
                <Txt style={{ flex: 1 }} variant="small">
                  {event.kind === 'add' ? 'Added' : 'Removed'} {fmtUsd(event.usd)} · {shortAddress(event.wallet)}
                </Txt>
                <Txt variant="caption">{timeAgo(event.at)}</Txt>
              </View>
            ))}
            {liquidity.events.length === 0 ? (
              <Txt variant="caption">
                No liquidity was added or removed in the last {windowOf(liquidity.windowHours)}.
              </Txt>
            ) : null}
          </View>
        ) : stateOf(xray, 'liquidity_events') === 'not_tracked' ? (
          <Txt color={colors.textMuted} variant="small">
            CoinGecko does not track LP adds and removes on {xray.pools[0]?.dex ?? 'this DEX'} yet. Depth, age and order
            flow still count toward the verdict.
          </Txt>
        ) : (
          <Gap state={stateOf(xray, 'liquidity_events')} what="The LP add / remove feed (rug-pull early warning)" />
        )}
      </View>
    </SectionCard>
  )
}

/* ---------------------------------------------------- whales, smart money */

export function WhaleTape({ xray }: { xray: XRayResponse }) {
  const router = useRouter()
  const trades = xray.whaleTrades.slice(0, 8)
  if (trades.length === 0 && stateOf(xray, 'trades') === 'ok') return null
  // The API's size floor scales with pool depth (as low as $100), so these are the biggest recent
  // trades, not necessarily whale-sized ones: the title stays neutral.
  return (
    <SectionCard hint="Biggest recent buys and sells in the deepest pool" title="Largest trades">
      {trades.length === 0 ? (
        <Gap state={stateOf(xray, 'trades')} what="Large trades" />
      ) : (
        <View>
          {trades.map((trade, index) => (
            <AddressRow
              address={trade.wallet}
              // A routed swap can cross the same pool twice in one transaction: the position keeps keys unique.
              key={`${trade.txHash}-${trade.kind}-${index}`}
              onPress={() => router.push({ pathname: '/wallet/[address]', params: { address: trade.wallet } })}
            >
              <Txt variant="caption">{timeAgo(trade.at)}</Txt>
              <View
                style={[
                  styles.tradePill,
                  { backgroundColor: alpha(trade.kind === 'buy' ? colors.safe : colors.danger, 0.13) },
                ]}
              >
                <Txt color={trade.kind === 'buy' ? colors.safe : colors.danger} variant="number">
                  {trade.kind === 'buy' ? 'BUY' : 'SELL'} {fmtUsd(trade.usd)}
                </Txt>
              </View>
            </AddressRow>
          ))}
        </View>
      )}
    </SectionCard>
  )
}

export function SmartMoney({ xray }: { xray: XRayResponse }) {
  const router = useRouter()
  const traders = xray.smartMoney
  return (
    <SectionCard hint="Most profitable wallets in this token — are they still in?" title="Smart money">
      {traders && traders.length > 0 ? (
        <View>
          {traders.slice(0, 6).map((trader) => {
            const exited = (trader.sellUsd ?? 0) > (trader.buyUsd ?? 0) * 0.9 && (trader.unrealizedPnlUsd ?? 0) <= 0
            return (
              <AddressRow
                address={trader.address}
                key={trader.address}
                label={trader.label}
                onPress={() => router.push({ pathname: '/wallet/[address]', params: { address: trader.address } })}
              >
                <View style={{ alignItems: 'flex-end' }}>
                  <Txt color={changeColor(trader.realizedPnlUsd)} variant="number">
                    {trader.realizedPnlUsd !== null && trader.realizedPnlUsd >= 0 ? '+' : ''}
                    {fmtUsd(trader.realizedPnlUsd)}
                  </Txt>
                  <Txt variant="caption">
                    {exited
                      ? 'sold out'
                      : trader.unrealizedPnlUsd === null
                        ? 'still holding'
                        : `still holding · ${trader.unrealizedPnlUsd >= 0 ? '+' : ''}${fmtUsd(trader.unrealizedPnlUsd)} unrealized`}
                  </Txt>
                </View>
              </AddressRow>
            )
          })}
        </View>
      ) : (
        <Gap state={stateOf(xray, 'top_traders')} what="Top traders and whether they are exiting" />
      )}
    </SectionCard>
  )
}

/* -------------------------------------------------------------- security */

function tri(value: boolean | null, good: string, bad: string): { tone: string; value: string } {
  if (value === null) return { value: 'Unknown', tone: colors.textMuted }
  return value ? { value: bad, tone: colors.danger } : { value: good, tone: colors.safe }
}

const GT_PARTS = [
  { key: 'pool', label: 'Pool' },
  { key: 'transaction', label: 'Transactions' },
  { key: 'creation', label: 'Creation' },
  { key: 'info', label: 'Info' },
  { key: 'holders', label: 'Holders' },
] as const

export function SecuritySection({ xray }: { xray: XRayResponse }) {
  const { security } = xray
  // The checklist already judged each authority in context (an active mint authority is normal for a
  // verified stablecoin, a deal-breaker for an anonymous launch). Keep this card in step with it.
  const expected = (id: string) => xray.risk.checks.find((check) => check.id === id)?.severity === 'info'
  const mint =
    security.mintAuthority === true && expected('mint_authority')
      ? { value: 'Active — issuer can mint', tone: colors.caution }
      : tri(security.mintAuthority, 'Revoked', 'Active — supply can be inflated')
  const freeze =
    security.freezeAuthority === true && expected('freeze_authority')
      ? { value: 'Active — issuer can freeze', tone: colors.caution }
      : tri(security.freezeAuthority, 'Revoked', 'Active — accounts can be frozen')
  const honeypot = tri(security.honeypot, 'Not detected', 'Detected')
  return (
    <SectionCard
      hint={
        security.onchainVerified ? 'Authorities read directly from the mint account' : 'Token program and authorities'
      }
      title="Contract safety"
    >
      <View style={{ gap: 2 }}>
        <KeyValue label="Mint authority" tone={mint.tone} value={mint.value} />
        <KeyValue label="Freeze authority" tone={freeze.tone} value={freeze.value} />
        <KeyValue label="Honeypot" tone={honeypot.tone} value={honeypot.value} />
        <KeyValue
          label="Token program"
          value={
            security.tokenProgram === 'token-2022'
              ? 'Token-2022'
              : security.tokenProgram === 'spl-token'
                ? 'SPL Token'
                : 'Unknown'
          }
        />
        {security.developerHoldingPct !== null ? (
          <KeyValue
            label="Developer holds"
            tone={security.developerHoldingPct >= 10 ? colors.caution : undefined}
            value={fmtShare(security.developerHoldingPct)}
          />
        ) : null}
        {security.launchpad ? (
          <KeyValue
            label="Launchpad"
            value={
              security.launchpad.graduated
                ? 'Graduated'
                : `Bonding curve ${security.launchpad.graduationPct !== null ? fmtShare(security.launchpad.graduationPct, 0) : ''}`.trim()
            }
          />
        ) : null}
        {security.communitySusReports !== null && security.communitySusReports > 0 ? (
          <KeyValue
            label="Community reports"
            tone={colors.caution}
            value={`${security.communitySusReports} suspicious`}
          />
        ) : null}
      </View>

      {security.extensions.length > 0 ? (
        <View style={{ marginTop: space.md, gap: 8 }}>
          <Txt variant="label">Token-2022 extensions</Txt>
          {security.extensions.map((extension) => {
            // A transfer fee is a number the buyer pays on every move: show it as one.
            const fee =
              extension.id === 'transfer_fee' && typeof extension.feeBps === 'number' && extension.feeBps >= 0
                ? extension.feeBps
                : null
            return (
              <View key={extension.id} style={styles.flagRow}>
                <Ionicons
                  color={severityColor(extension.severity)}
                  name={SEVERITY_ICON[extension.severity]}
                  size={16}
                  style={{ marginTop: 1 }}
                />
                <View style={{ flex: 1 }}>
                  <Txt variant="smallStrong">{fee !== null && fee > 0 ? 'Transfer fee' : extension.label}</Txt>
                  <Txt variant="caption">{extension.detail}</Txt>
                </View>
                {fee !== null ? (
                  <Txt color={severityColor(extension.severity)} variant="number">
                    {fee > 0 ? fmtBps(fee) : '0% now'}
                  </Txt>
                ) : null}
              </View>
            )
          })}
        </View>
      ) : null}

      {security.gtScoreDetails ? (
        <View style={{ marginTop: space.md, gap: 8 }}>
          <Txt variant="label">GeckoTerminal score breakdown</Txt>
          {GT_PARTS.map((part) => {
            const value = security.gtScoreDetails?.[part.key] ?? null
            if (value === null) return null
            const tone = value >= 70 ? colors.safe : value >= 40 ? colors.caution : colors.danger
            return (
              <View key={part.key} style={styles.scoreRow}>
                <Txt style={{ width: 96 }} variant="caption">
                  {part.label}
                </Txt>
                <View style={styles.scoreTrack}>
                  <View
                    style={{ width: `${Math.min(100, Math.max(2, value))}%`, backgroundColor: tone, borderRadius: 999 }}
                  />
                </View>
                <Txt style={{ width: 30, textAlign: 'right' }} variant="number">
                  {Math.round(value)}
                </Txt>
              </View>
            )
          })}
        </View>
      ) : null}
    </SectionCard>
  )
}

/* ----------------------------------------------------------------- about */

function open(url: string) {
  Linking.openURL(url).catch(() => undefined)
}

export function AboutSection({ xray }: { xray: XRayResponse }) {
  const notify = useNotify()
  const [expanded, setExpanded] = useState(false)
  const { token } = xray
  const website = token.websites[0]

  async function copyAddress() {
    await Clipboard.setStringAsync(token.address)
    notify.success('Address copied', shortAddress(token.address, 6))
  }

  return (
    <SectionCard title={`About ${token.symbol}`}>
      <View style={{ gap: space.md }}>
        {token.description ? (
          <Pressable onPress={() => setExpanded((value) => !value)}>
            <Txt numberOfLines={expanded ? undefined : 4} variant="small">
              {token.description}
            </Txt>
          </Pressable>
        ) : (
          <Txt color={colors.textMuted} variant="small">
            The team has not published a description on CoinGecko.
          </Txt>
        )}

        {token.categories.length > 0 ? (
          <View style={styles.wrap}>
            {token.categories.slice(0, 6).map((category) => (
              <Tag color={colors.textSecondary} key={category} label={category} />
            ))}
          </View>
        ) : null}

        <View style={styles.wrap}>
          {website ? <Chip icon="globe-outline" label="Website" onPress={() => open(website)} /> : null}
          {token.twitter ? (
            <Chip
              icon="logo-twitter"
              label={`@${token.twitter}`}
              onPress={() => open(`https://x.com/${token.twitter}`)}
            />
          ) : null}
          {token.telegram ? (
            <Chip icon="paper-plane-outline" label="Telegram" onPress={() => open(`https://t.me/${token.telegram}`)} />
          ) : null}
          {token.discord ? (
            <Chip icon="logo-discord" label="Discord" onPress={() => open(token.discord as string)} />
          ) : null}
          {token.coingeckoCoinId ? (
            <Chip
              icon="analytics-outline"
              label="CoinGecko"
              onPress={() => open(`https://www.coingecko.com/en/coins/${token.coingeckoCoinId}`)}
            />
          ) : null}
          <Chip
            icon="git-network-outline"
            label="GeckoTerminal"
            onPress={() => open(`https://www.geckoterminal.com/solana/tokens/${token.address}`)}
          />
          <Chip
            icon="cube-outline"
            label="Explorer"
            onPress={() => open(`https://explorer.solana.com/address/${token.address}`)}
          />
        </View>

        <Pressable onPress={copyAddress} style={styles.addressBox}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Txt variant="label">Token address</Txt>
            <Txt numberOfLines={1} style={{ marginTop: 3 }} variant="mono">
              {token.address}
            </Txt>
          </View>
          <Ionicons color={colors.mint} name="copy-outline" size={18} />
        </Pressable>
      </View>
    </SectionCard>
  )
}

/* -------------------------------------------------------------- coverage */

const STATE_VIEW: Record<SourceState, { color: string; label: string }> = {
  ok: { label: 'Live', color: colors.safe },
  plan_restricted: { label: 'Analyst plan', color: colors.violet },
  rate_limited: { label: 'Rate limited', color: colors.caution },
  not_found: { label: 'No data', color: colors.textMuted },
  not_tracked: { label: 'Not on this DEX', color: colors.textMuted },
  unavailable: { label: 'Unavailable', color: colors.caution },
  skipped: { label: 'Not needed', color: colors.textMuted },
}

export function CoverageSection({ xray }: { xray: XRayResponse }) {
  const [open_, setOpen] = useState(false)
  const { available, total } = xray.risk.coverage
  return (
    <Card>
      <Pressable
        onPress={() => {
          haptic.tap()
          setOpen((value) => !value)
        }}
        style={styles.inline}
      >
        <View style={{ flex: 1 }}>
          <Txt variant="h3">Data coverage</Txt>
          <Txt style={{ marginTop: 2 }} variant="caption">
            {available} of {total} sources answered · scanned {timeAgo(xray.fetchedAt)}
          </Txt>
        </View>
        <Ionicons color={colors.textMuted} name={open_ ? 'chevron-up' : 'chevron-down'} size={18} />
      </Pressable>
      {open_ ? (
        <View style={{ marginTop: space.md, gap: 10 }}>
          {xray.sources.map((source) => {
            const view = STATE_VIEW[source.state]
            return (
              <View key={source.id} style={styles.inline}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Txt numberOfLines={1} variant="smallStrong">
                    {source.label}
                  </Txt>
                  <Txt variant="caption">
                    {source.provider === 'coingecko' ? 'CoinGecko API' : 'Solana RPC'}
                    {source.analystOnly ? ' · Analyst endpoint' : ''}
                  </Txt>
                </View>
                <Tag color={view.color} label={view.label} />
              </View>
            )
          })}
        </View>
      ) : null}
    </Card>
  )
}

const styles = StyleSheet.create({
  inline: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  heroCard: { paddingVertical: space.xl, gap: 4 },
  heroTop: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  heroTags: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 8, marginTop: space.md },
  trustedNote: { flexDirection: 'row', alignItems: 'flex-start', gap: 6, marginTop: space.sm },
  loadingRing: {
    alignSelf: 'center',
    width: 150,
    height: 150,
    borderRadius: 75,
    borderWidth: 10,
    borderColor: colors.cardAlt,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: space.md,
  },
  flagRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  flagDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: colors.danger, marginTop: 7 },
  statRow: { flexDirection: 'row', gap: 8 },
  chartBare: { minHeight: 72, alignItems: 'center', justifyContent: 'center', gap: 6 },
  checkRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  togglePassed: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: space.md,
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: radius.sm,
    backgroundColor: colors.bgElevated,
    borderWidth: 1,
    borderColor: colors.border,
  },
  keyValue: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.md,
    paddingVertical: 7,
  },
  addressRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 9 },
  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  legendDot: { width: 8, height: 8, borderRadius: 4 },
  trendRow: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  more: { alignSelf: 'center', paddingVertical: 8, paddingHorizontal: 12 },
  flowNumbers: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  poolRow: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  eventRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  tradePill: { paddingHorizontal: 9, paddingVertical: 4, borderRadius: radius.sm },
  scoreRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  scoreTrack: {
    flex: 1,
    height: 6,
    borderRadius: 999,
    backgroundColor: colors.cardAlt,
    flexDirection: 'row',
    overflow: 'hidden',
  },
  addressBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    padding: 12,
    borderRadius: radius.md,
    backgroundColor: colors.bgElevated,
    borderWidth: 1,
    borderColor: colors.border,
  },
})
