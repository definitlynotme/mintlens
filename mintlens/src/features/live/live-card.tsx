import Ionicons from '@expo/vector-icons/Ionicons'
import * as Linking from 'expo-linking'
import { useEffect, useState } from 'react'
import { Animated, Pressable, StyleSheet, View } from 'react-native'

import { ShareBar } from '@/components/charts'
import { Button, Card, Chip, Notice, StatTile, Tag, Txt, type IconName } from '@/components/ui'
import { COINGECKO_API_URL } from '@/lib/config'
import { fmtCount, fmtPct, fmtPrice, fmtUsd } from '@/lib/format'
import { alpha, changeColor, colors, radius, space } from '@/lib/theme'

import {
  useLive,
  type LiveAlarm,
  type LiveAlarmReason,
  type LiveConnection,
  type LiveFlow,
  type LiveInsiders,
  type LiveTrade,
} from './use-live'

/*
 * Live view of a token's main pool: price and liquidity against the moment you started watching,
 * buy/sell pressure, a tape of the latest trades with the deployer and top holders tagged, and
 * alarms (liquidity pulled, sell flood, insider selling) that buzz the phone.
 *
 *   <LiveCard mint={xray.mint} dev={xray.security.developerAddress} holders={xray.holders.topHolders.map((h) => h.address)} />
 */

const CONNECTION: Record<LiveConnection, { label: string; tone: string }> = {
  idle: { label: 'Starting', tone: colors.textMuted },
  connecting: { label: 'Connecting…', tone: colors.info },
  live: { label: 'Live', tone: colors.mint },
  reconnecting: { label: 'Reconnecting…', tone: colors.caution },
  paused: { label: 'Paused', tone: colors.textMuted },
  ended: { label: 'Stopped', tone: colors.textMuted },
  offline: { label: 'Offline', tone: colors.danger },
}

const ALARM: Record<LiveAlarmReason, { title: string; icon: IconName }> = {
  liquidity_drop: { title: 'Liquidity is being pulled', icon: 'water' },
  sell_flood: { title: 'Sell flood', icon: 'trending-down' },
  insider_sell: { title: 'Insider selling', icon: 'person-remove' },
}

const TAPE_PREVIEW = 8

function pctChange(now: number | null | undefined, start: number | null | undefined): number | null {
  if (now === null || now === undefined || !start) return null
  return ((now - start) / start) * 100
}

function fmtSince(t: number, now: number): string {
  const s = Math.max(0, Math.round((now - t) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.round(s / 60)}m`
  return `${Math.round(s / 3600)}h`
}

/** Re-renders every `ms` while `on`, so "12s ago" keeps counting. */
function useNow(on: boolean, ms = 5000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    const timer = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(timer)
  }, [on, ms])
  return now
}

function LiveDot({ tone, pulsing }: { tone: string; pulsing: boolean }) {
  const [pulse] = useState(() => new Animated.Value(0))
  useEffect(() => {
    if (!pulsing) {
      pulse.setValue(0)
      return
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 900, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0, duration: 900, useNativeDriver: true }),
      ]),
    )
    loop.start()
    return () => loop.stop()
  }, [pulse, pulsing])
  return (
    <View style={styles.dotWrap}>
      <Animated.View
        style={[
          styles.dotHalo,
          { backgroundColor: alpha(tone, 0.35), opacity: pulse, transform: [{ scale: Animated.add(1, pulse) }] },
        ]}
      />
      <View style={[styles.dot, { backgroundColor: tone }]} />
    </View>
  )
}

function AlarmBanner({ alarm, now, onDismiss }: { alarm: LiveAlarm; now: number; onDismiss: () => void }) {
  const meta = ALARM[alarm.reason]
  return (
    <View
      accessibilityLiveRegion="assertive"
      accessibilityRole="alert"
      style={[styles.alarm, { backgroundColor: alpha(colors.danger, 0.12), borderColor: alpha(colors.danger, 0.5) }]}
    >
      <Ionicons color={colors.danger} name={meta.icon} size={20} style={{ marginTop: 1 }} />
      <View style={{ flex: 1, gap: 2 }}>
        <View style={styles.rowBetween}>
          <Txt color={colors.danger} variant="smallStrong">
            {meta.title}
          </Txt>
          <Txt variant="caption">{fmtSince(alarm.t, now)} ago</Txt>
        </View>
        <Txt color={colors.text} variant="small">
          {alarm.text}
        </Txt>
      </View>
      <Pressable
        accessibilityLabel="Dismiss alarm"
        accessibilityRole="button"
        hitSlop={{ top: 14, bottom: 14, left: 10, right: 10 }}
        onPress={onDismiss}
      >
        <Ionicons color={colors.textMuted} name="close" size={18} />
      </Pressable>
    </View>
  )
}

function Pressure({ flow, label }: { flow: LiveFlow | null; label: string }) {
  if (!flow) {
    return (
      <View style={styles.pressure}>
        <Txt variant="label">{label}</Txt>
        <ShareBar height={10} parts={[]} />
        <Txt variant="caption">Waiting for pool stats…</Txt>
      </View>
    )
  }
  const sellShare = flow.bv + flow.sv > 0 ? (flow.sv / (flow.bv + flow.sv)) * 100 : null
  return (
    <View style={styles.pressure}>
      <View style={styles.rowBetween}>
        <Txt variant="label">{label}</Txt>
        <Txt variant="caption">{fmtCount(flow.traders)} traders</Txt>
      </View>
      <ShareBar
        height={10}
        parts={[
          { color: colors.safe, value: flow.bv },
          { color: colors.danger, value: flow.sv },
        ]}
      />
      <View style={styles.rowBetween}>
        <Txt color={colors.safe} variant="caption">
          {fmtUsd(flow.bv)} · {fmtCount(flow.b)} buys
        </Txt>
        <Txt color={sellShare !== null && sellShare >= 75 ? colors.danger : colors.textMuted} variant="caption">
          {fmtCount(flow.s)} sells · {fmtUsd(flow.sv)}
        </Txt>
      </View>
    </View>
  )
}

function TapeRow({ now, trade }: { now: number; trade: LiveTrade }) {
  const tone = trade.side === 'buy' ? colors.safe : colors.danger
  const insider = trade.tags.length > 0
  return (
    <View style={[styles.tapeRow, insider && { backgroundColor: alpha(colors.caution, 0.07) }]}>
      <View style={[styles.sidePill, { backgroundColor: alpha(tone, 0.13) }]}>
        <Txt color={tone} style={styles.sideText} variant="number">
          {trade.side === 'buy' ? 'BUY' : 'SELL'}
        </Txt>
      </View>
      <Txt numberOfLines={1} style={styles.tapeUsd} variant="number">
        {fmtUsd(trade.usd)}
      </Txt>
      <View style={styles.tapeWho}>
        <Txt numberOfLines={1} style={{ flexShrink: 1 }} variant="mono">
          {trade.from ?? '—'}
        </Txt>
        {trade.tags.includes('dev') ? <Tag color={colors.danger} label="dev" /> : null}
        {trade.tags.includes('top') ? (
          <Tag color={colors.caution} label={`top holder${trade.rank ? ` #${trade.rank}` : ''}`} />
        ) : null}
      </View>
      <Txt style={styles.tapeAge} variant="caption">
        {fmtSince(trade.t, now)}
      </Txt>
    </View>
  )
}

export function LiveCard({
  dev,
  enabled = true,
  holders,
  mint,
}: {
  mint: string
  /** The X-Ray's `security.developerAddress`. */
  dev?: string | null
  /** The X-Ray's top holder addresses, largest first. */
  holders?: string[]
  enabled?: boolean
}) {
  const insiders: LiveInsiders = { dev, holders }
  const live = useLive(mint, insiders, enabled)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [showAll, setShowAll] = useState(false)
  const streaming = live.connection === 'live'
  const now = useNow(streaming || live.tape.length > 0)
  const meta = CONNECTION[live.connection]
  const tick = live.tick
  const priceChange = pctChange(tick?.price, tick?.price0)
  const liqChange = pctChange(tick?.liq, tick?.liq0)
  const alarm = live.alarms[0] && live.alarms[0].id !== dismissed ? live.alarms[0] : null
  const tape = showAll ? live.tape : live.tape.slice(0, TAPE_PREVIEW)
  const stopped = live.connection === 'ended' || live.connection === 'offline'

  return (
    <Card tone={alarm ? colors.danger : undefined}>
      <View style={styles.header}>
        <LiveDot pulsing={streaming} tone={meta.tone} />
        <View style={{ flex: 1 }}>
          <Txt variant="h3">Live pool</Txt>
          <Txt variant="caption">Streaming since you opened this screen</Txt>
        </View>
        <Tag color={meta.tone} label={meta.label} />
      </View>

      <View style={{ gap: space.md }}>
        {alarm ? <AlarmBanner alarm={alarm} now={now} onDismiss={() => setDismissed(alarm.id)} /> : null}

        <View style={styles.tiles}>
          <StatTile
            label="Price"
            loading={!tick && !stopped}
            sub={priceChange === null ? 'since start' : `${fmtPct(priceChange)} since start`}
            tone={priceChange === null ? undefined : changeColor(priceChange)}
            value={fmtPrice(tick?.price)}
          />
          <StatTile
            label="Liquidity"
            loading={!tick && !stopped}
            sub={liqChange === null ? 'main pool' : `${fmtPct(liqChange)} since start`}
            tone={liqChange !== null && liqChange <= -10 ? colors.danger : undefined}
            value={fmtUsd(tick?.liq)}
          />
        </View>

        <Pressure flow={tick?.m5 ?? null} label="Last 5 min" />
        <Pressure flow={tick?.h1 ?? null} label="Last hour" />

        {live.trades !== 'on' && !stopped ? (
          <Notice
            icon="pause-circle"
            message={
              live.trades === 'paused'
                ? 'This pool is trading too fast to stream every trade. The tape is paused for a few minutes; price, liquidity and pressure stay live.'
                : 'The trade tape is off for today. Price, liquidity and pressure stay live.'
            }
          />
        ) : null}

        <View>
          <View style={[styles.rowBetween, { marginBottom: space.xs }]}>
            <Txt variant="label">Latest trades</Txt>
            {tick?.skipped ? <Txt variant="caption">+{fmtCount(tick.skipped)} small trades not shown</Txt> : null}
          </View>
          {live.tape.length === 0 ? (
            <Txt variant="caption">{stopped ? 'No trades seen.' : 'Waiting for the next trade…'}</Txt>
          ) : (
            tape.map((trade) => <TapeRow key={trade.id} now={now} trade={trade} />)
          )}
          {live.tape.length > TAPE_PREVIEW ? (
            <View style={{ alignItems: 'flex-start', marginTop: space.sm }}>
              <Chip
                icon={showAll ? 'chevron-up' : 'chevron-down'}
                label={showAll ? 'Show fewer' : `Show all ${live.tape.length}`}
                onPress={() => setShowAll((v) => !v)}
              />
            </View>
          ) : null}
        </View>

        {stopped ? (
          <View style={{ gap: space.sm }}>
            <Notice
              icon={live.connection === 'offline' ? 'cloud-offline' : 'stop-circle'}
              message={
                live.endMessage ?? (live.connection === 'offline' ? 'Lost the live stream.' : 'Live view stopped.')
              }
              tone={live.connection === 'offline' ? colors.danger : colors.info}
            />
            <Button icon="play" label="Resume live view" onPress={live.resume} size="sm" variant="secondary" />
          </View>
        ) : null}

        <Pressable
          accessibilityRole="link"
          hitSlop={6}
          onPress={() => Linking.openURL(COINGECKO_API_URL).catch(() => undefined)}
          style={styles.attribution}
        >
          <Ionicons color={colors.mint} name="analytics" size={12} />
          <Txt color={colors.textMuted} variant="caption">
            Live data from CoinGecko
          </Txt>
        </Pressable>
      </View>
    </Card>
  )
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: space.md, marginBottom: space.md },
  dotWrap: { width: 14, height: 14, alignItems: 'center', justifyContent: 'center' },
  dotHalo: { position: 'absolute', width: 14, height: 14, borderRadius: 7 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  alarm: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    padding: 12,
    borderRadius: radius.md,
    borderWidth: 1,
  },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm },
  tiles: { flexDirection: 'row', gap: space.sm },
  pressure: { gap: 6 },
  tapeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingVertical: 6,
    paddingHorizontal: 4,
    borderRadius: radius.xs,
  },
  sidePill: { width: 46, alignItems: 'center', paddingVertical: 2, borderRadius: radius.xs },
  sideText: { fontSize: 11.5, lineHeight: 15 },
  tapeUsd: { width: 74, fontSize: 13.5, lineHeight: 18 },
  tapeWho: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 4 },
  tapeAge: { width: 30, textAlign: 'right' },
  attribution: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, paddingTop: space.xs },
})
