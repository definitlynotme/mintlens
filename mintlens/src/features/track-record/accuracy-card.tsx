import Ionicons from '@expo/vector-icons/Ionicons'
import { useQuery } from '@tanstack/react-query'
import * as Linking from 'expo-linking'
import { useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'

import { Card, Segmented, Txt } from '@/components/ui'
import { ApiError, api } from '@/lib/api/client'
import type { TrackCard, TrackProportion } from '@/lib/api/contract'
import { apiBase } from '@/lib/config'
import { fmtCount } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { alpha, colors, radius, space } from '@/lib/theme'

/**
 * The public track record in one card: how many tokens MintLens has sampled and how often each verdict's tokens
 * collapsed afterwards, with 95% intervals. Every number on it is one the API returned; the only thing worked out
 * here is when the first 24 h outcomes are due, from the time collection started.
 */

const HOUR = 3_600_000
type Horizon = 'h24' | 'h72'
const WINDOWS = [
  { value: 'h24', label: '24 hours' },
  { value: 'h72', label: '72 hours' },
] as const

// Match method v1: prefer the liquidity floor, then all tokens. A single early 72 h outcome
// must not switch the display away from a mature 24 h comparison.
function defaultHorizon(card: TrackCard): Horizon {
  for (const row of card.headlineRows) {
    for (const window of ['h72', 'h24'] as const) {
      const rates = row[window]
      if (rates.highRisk.n >= 30 && rates.others.n >= 30) return window
    }
  }
  return 'h24'
}

export function useTrackCard() {
  return useQuery({
    queryKey: ['track-card'],
    queryFn: ({ signal }) => api.trackCard(signal),
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
    retry: (count, error) => error instanceof ApiError && error.status >= 500 && count < 1,
  })
}

/** Tokens of an hour are read 24 h after the hour ends: the first hour's outcomes are due then. */
export function firstOutcomesDue(collectionStartedAt: string | null): number | null {
  const started = collectionStartedAt ? Date.parse(collectionStartedAt) : NaN
  if (!Number.isFinite(started)) return null
  return Math.floor(started / HOUR) * HOUR + HOUR + 24 * HOUR
}

function dueText(due: number, now: number): string {
  const d = new Date(due)
  const when = `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}, ${String(d.getUTCHours()).padStart(2, '0')}:00 UTC`
  const hours = Math.round((due - now) / HOUR)
  return hours > 1 ? `${when} (in about ${hours} h)` : hours >= 0 ? `${when} (within the hour)` : when
}

function RateRow({ color, label, rate }: { color: string; label: string; rate: TrackProportion }) {
  const pct = rate.pct ?? 0
  const [lo, hi] = rate.ci95 ?? [pct, pct]
  return (
    <View style={{ gap: 4 }}>
      <View style={styles.rateHead}>
        <View style={[styles.dot, { backgroundColor: color }]} />
        <Txt numberOfLines={1} style={{ flex: 1 }} variant="smallStrong">
          {label}
        </Txt>
        <Txt variant="number">{rate.pct === null ? '—' : `${rate.pct}%`}</Txt>
      </View>
      {rate.pct !== null ? (
        <View style={styles.track}>
          <View
            style={[
              styles.band,
              { left: `${lo}%`, width: `${Math.max(1, hi - lo)}%`, backgroundColor: alpha(color, 0.25) },
            ]}
          />
          <View style={[styles.mark, { left: `${Math.min(99, pct)}%`, backgroundColor: color }]} />
        </View>
      ) : null}
      <Txt variant="caption">
        {rate.n ? `${rate.k} of ${rate.n} collapsed` : 'No measured outcomes'}
        {rate.ci95 ? ` · 95% CI ${rate.ci95[0]}–${rate.ci95[1]}%` : ''}
      </Txt>
    </View>
  )
}

function Body({ card, now }: { card: TrackCard; now: number }) {
  const { counts } = card
  const [choice, setChoice] = useState<Horizon | null>(null)
  const horizon = choice ?? defaultHorizon(card)
  const hours = horizon === 'h72' ? 72 : 24
  const floorRow = card.headlineRows.find((r) => r.key === 'floor') ?? card.headlineRows[0]
  const allRow = card.headlineRows.find((r) => r.key === 'all')
  const floorRates = floorRow ? floorRow[horizon] : null
  const allRates = allRow ? allRow[horizon] : null
  const hasSplit = Boolean(floorRates?.caution && floorRates?.lowRisk)
  const allHasSplit = Boolean(allRates?.caution && allRates?.lowRisk)
  const small = floorRates ? floorRates.highRisk.n < 30 || floorRates.others.n < 30 : false
  const due = firstOutcomesDue(card.collectionStartedAt)
  const method = card.method
  return (
    <View style={{ gap: space.md }}>
      <Segmented<Horizon> options={WINDOWS} value={horizon} onChange={setChoice} />
      <View style={styles.stats}>
        <View style={styles.stat}>
          <Txt variant="number">{fmtCount(counts.sampled)}</Txt>
          <Txt variant="caption">Sampled</Txt>
        </View>
        <View style={styles.stat}>
          <Txt variant="number">{fmtCount(counts.measured[horizon])}</Txt>
          <Txt variant="caption">Measured</Txt>
        </View>
        <View style={styles.stat}>
          <Txt variant="number">{fmtCount(counts.pending[horizon])}</Txt>
          <Txt variant="caption">Pending</Txt>
        </View>
      </View>
      {counts.unknown[horizon] > 0 ? (
        <Txt variant="caption">{fmtCount(counts.unknown[horizon])} outcomes unavailable and excluded from rates.</Txt>
      ) : null}
      {counts.measured[horizon] && floorRates ? (
        <>
          <Txt variant="small">
            Collapse at {hours} h means price or liquidity fell at least 90%, or CoinGecko no longer returned the token
            or its price.
          </Txt>
          <View style={styles.comparison}>
            <Txt variant="bodyStrong">Future ≥90% drop · $5K+ pools at verdict</Txt>
            <RateRow color={colors.danger} label="High risk" rate={floorRates.highRisk} />
            {hasSplit && floorRates.caution && floorRates.lowRisk ? (
              <>
                <RateRow color={colors.caution} label="Caution" rate={floorRates.caution} />
                <RateRow color={colors.safe} label="Low risk" rate={floorRates.lowRisk} />
              </>
            ) : (
              <RateRow color={colors.cyan} label="Caution or Low risk" rate={floorRates.others} />
            )}
            <Txt variant="caption">
              {floorRates.all.n
                ? `Overall ($5K+) · ${floorRates.all.k} of ${floorRates.all.n} collapsed (${floorRates.all.pct}%)`
                : 'No measured outcomes in this group'}
              {floorRates.lowRisk?.ci95
                ? ` · Low risk (${floorRates.lowRisk.k}/${floorRates.lowRisk.n}) still has a ${floorRates.lowRisk.ci95[1]}% 95% upper bound and never guarantees safety.`
                : ''}
            </Txt>
          </View>
          {allRates ? (
            <View style={styles.comparison}>
              <Txt variant="bodyStrong">All measured tokens (includes &lt;$5K &amp; unknown pools)</Txt>
              <Txt variant="caption">
                Two separate risks: pools under $5K or missing liquidity are flagged High risk because exiting now is
                hard, even though inactive pools rarely drop another 90% and count as survived below.
              </Txt>
              <RateRow color={colors.danger} label="High risk" rate={allRates.highRisk} />
              {allHasSplit && allRates.caution && allRates.lowRisk ? (
                <>
                  <RateRow color={colors.caution} label="Caution" rate={allRates.caution} />
                  <RateRow color={colors.safe} label="Low risk" rate={allRates.lowRisk} />
                </>
              ) : (
                <RateRow color={colors.cyan} label="Caution or Low risk" rate={allRates.others} />
              )}
              <Txt variant="caption">
                {allRates.all.n
                  ? `Overall (all) · ${allRates.all.k} of ${allRates.all.n} collapsed (${allRates.all.pct}%)`
                  : 'No measured outcomes in this group'}
              </Txt>
            </View>
          ) : null}
          {small ? (
            <Txt variant="caption">Some groups have fewer than 30 outcomes. Their estimates can change sharply.</Txt>
          ) : null}
        </>
      ) : (
        <Txt variant="small">
          {due === null
            ? 'Collection has not started yet.'
            : `First ${hours} h outcomes due ${dueText(due + (hours - 24) * HOUR, now)}.`}
        </Txt>
      )}

      <Pressable
        accessibilityLabel="Open the method's devnet transaction"
        accessibilityRole="link"
        disabled={!method.explorerUrl}
        hitSlop={6}
        onPress={() => {
          if (!method.explorerUrl) return
          haptic.tap()
          void Linking.openURL(method.explorerUrl)
        }}
        style={({ pressed }) => [styles.method, pressed && { opacity: 0.7 }]}
      >
        <Ionicons color={colors.violet} name="lock-closed" size={14} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Txt numberOfLines={1} variant="smallStrong">
            Method {method.version} frozen{method.sha256 ? ` · sha256 ${method.sha256.slice(0, 8)}…` : ''}
          </Txt>
          <Txt numberOfLines={1} variant="caption">
            {method.explorerUrl ? `Devnet transaction · ${method.status}` : `Devnet commitment · ${method.status}`}
          </Txt>
        </View>
        {method.explorerUrl ? <Ionicons color={colors.textMuted} name="open-outline" size={14} /> : null}
      </Pressable>
      <Txt variant="caption">
        {card.commitments.enabled
          ? `${card.commitments.confirmed} of ${card.commitments.hours} hourly records confirmed on devnet · `
          : ''}
        Updated {card.generatedAt.slice(0, 16).replace('T', ' ')} UTC · Data provided by CoinGecko · On-chain data
        provided by GeckoTerminal
      </Txt>
    </View>
  )
}

export function AccuracyCard({ now }: { now: number }) {
  const query = useTrackCard()
  const card = query.data
  // An API without the track record answers 404: nothing to show, so no card.
  if (query.error instanceof ApiError && query.error.isNotFound) return null
  if (!card && !query.isPending && !query.isError) return null
  const open = () => {
    haptic.light()
    void Linking.openURL(`${apiBase()}${card?.links.page ?? '/track-record'}`)
  }
  return (
    <Card onPress={card ? open : undefined}>
      <View style={styles.head}>
        <View style={{ flex: 1 }}>
          <Txt variant="h3">Does the verdict hold up?</Txt>
          <Txt style={{ marginTop: 2 }} variant="caption">
            Random samples from Trending and Just launched
          </Txt>
        </View>
        {card ? <Ionicons color={colors.textMuted} name="chevron-forward" size={18} /> : null}
      </View>
      {card ? (
        <Body card={card} now={now} />
      ) : query.isError ? (
        <Txt variant="small">The track record did not load. It will try again shortly.</Txt>
      ) : (
        <Txt variant="small">Loading the track record…</Txt>
      )}
    </Card>
  )
}

const styles = StyleSheet.create({
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: space.sm, marginBottom: space.md },
  stats: { flexDirection: 'row', gap: space.sm },
  stat: {
    flex: 1,
    gap: 2,
    paddingVertical: 10,
    paddingHorizontal: space.sm,
    borderRadius: radius.sm,
    backgroundColor: colors.cardAlt,
  },
  comparison: {
    gap: space.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    paddingTop: space.md,
  },
  rateHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  track: { height: 8, borderRadius: 4, backgroundColor: colors.border, overflow: 'hidden' },
  band: { position: 'absolute', top: 0, bottom: 0, borderRadius: 4 },
  mark: { position: 'absolute', top: 0, bottom: 0, width: 3, borderRadius: 2 },
  method: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 10,
    paddingHorizontal: space.md,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: alpha(colors.violet, 0.35),
    backgroundColor: alpha(colors.violet, 0.08),
  },
})
