import { ATTRIBUTION, type Attribution, type QuickRiskLevel, type RiskVerdict, type TrackSnapshotMeta } from './contract.ts'
import { memo, type Ctx } from './ctx.ts'
import { getStore } from './store.ts'
import { trackSamplesIndex, trackSamplesJson, type ExportedSample, type Horizon, type OutcomeClass } from './trackrecord.ts'
import { round } from './util.ts'

/** Pinned SHA-256 of canonical `BENCHMARK_PROTOCOL` (`benchmark-v1`). Never changes without a new protocol version. */
export const BENCHMARK_V1_PROTOCOL_SHA256 = '7d6130221bce7aafaf14cc82b638b0ac3c793225b81e2c60f269c0b21d629061'
/** Public GitHub Release v1.1.1 publication timestamp (UTC) for strictly post-release holdout sub-reporting. */
export const BENCHMARK_V1_PUBLIC_RELEASE_TAG = 'v1.1.1'
export const BENCHMARK_V1_PUBLIC_RELEASE_AT = '2026-12-14T05:24:42Z'

/**
 * Pre-registered prospective evaluation protocol (`benchmark-v1`).
 *
 * Kept strictly separate from frozen Method v1 (`trackrecord.ts`) so the devnet-committed
 * Method v1 SHA-256 and all historical hourly commitments remain bit-for-bit untouched.
 *
 * Why this exists:
 * - On mixed old + new $5K+ pools, simple pool age alone already achieves high AUC because
 *   established pools rarely collapse 90% in 24–72 h.
 * - Exploratory analysis of the R3 snapshot (through 2026-12-14 02:27 UTC) indicated that
 *   inside young pools (age < 24 h, $5K+ liquidity), pool age degrades toward random ordering
 *   while X-Ray retains ranking separation.
 * - Because that subgroup was observed post-hoc, this protocol freezes the subgroup definition
 *   (`ageHours < 24` and `baseLiquidityUsd >= 5000`), equal-budget comparator, both horizons
 *   (24 h and 72 h), and tie-breaking rule BEFORE the prospective cutoff (`2026-12-14T05:00:00Z`).
 *   Samples with `t0 < frozenAt` are labeled Exploratory (in-sample); samples with `t0 >= frozenAt`
 *   are strictly Prospective Holdout (out-of-sample).
 */

export const BENCHMARK_PROTOCOL = {
  name: 'mintlens-benchmark',
  version: 'benchmark-v1',
  frozenAt: '2026-12-14T05:00:00Z',
  exploratoryCutoffNote:
    'Samples with t0 < frozenAt belong to the exploratory window (where the <24 h subgroup was observed). Samples with t0 >= frozenAt are strictly out-of-sample prospective holdout evaluations.',
  cohorts: [
    {
      key: 'floor_all',
      label: 'All pool ages ($5K+ initial liquidity)',
      rule: 'base.liquidityUsd >= 5000',
    },
    {
      key: 'floor_new_24h',
      label: 'New pools (<24 h age, $5K+ initial liquidity)',
      rule: 'base.liquidityUsd >= 5000 AND radar.ageHours !== null AND radar.ageHours < 24',
    },
  ],
  horizonsHours: [24, 72] as const,
  outcomeDefinition:
    'Uses Method v1 severe-loss criterion unchanged: >=90% drop in price or liquidity from t0, or CoinGecko no longer returns the token or its price.',
  comparators: {
    xray: 'Flags every measured token in the cohort with X-Ray verdict === DANGER (budget K). Ranked by -scan.score for AUC.',
    poolAgeEqualBudget:
      'Flags the youngest min(K, ageKnown) measured tokens in the cohort by radar.ageHours ascending (deterministic tie-break: mint ascending). Ranked by -radar.ageHours for AUC.',
    radarQuickCheck:
      'Reports Radar quick-risk high-flag hits and explicitly breaks down X-Ray extra flags beyond quick-check into (severe-loss events caught / non-events) and dropped flags.',
  },
  reportingCommitments: [
    'Always report both 24 h and 72 h horizons side-by-side (never pick only the stronger horizon).',
    'Always publish missed severe-loss events in Caution and Low risk alongside High-risk hits.',
    'Always publish extra non-event flags added over Radar quick-check.',
    'Keep Exploratory (t0 < frozenAt) strictly separated from Prospective Holdout (t0 >= frozenAt).',
  ],
} as const

export interface BenchmarkCaseStudy {
  kind: 'missed_collapse' | 'high_risk_non_event'
  label: string
  mint: string
  symbol: string
  hour: string
  day: string
  t0: string
  verdict: RiskVerdict
  score: number
  initialLiquidityUsd: number
  ageHours: number
  h24Outcome: OutcomeClass
  h24PriceChangePct: number
  h72Outcome: OutcomeClass
  h72PriceChangePct: number
  h72LiquidityUsd: number
  summary: string
  limitation: string
}

/**
 * Two real, verifiable 72 h $5K+ samples from the frozen devnet-committed archive:
 * one missed collapse (rated Caution) and one High-risk token that did not collapse.
 */
export const BENCHMARK_CASE_STUDIES: readonly BenchmarkCaseStudy[] = [
  {
    kind: 'missed_collapse',
    label: 'Missed severe loss (Caution -> collapsed at 72 h)',
    mint: 'CQAQvPVQVYJ5sP2bQSCRemkMMi9JzFvuw19MiexEpump',
    symbol: 'AU79',
    hour: '2026-12-10T00',
    day: '2026-12-10',
    t0: '2026-12-10T00:40:37.675Z',
    verdict: 'CAUTION',
    score: 71,
    initialLiquidityUsd: 750_314,
    ageHours: 23.364,
    h24Outcome: 'survived',
    h24PriceChangePct: -89.93,
    h72Outcome: 'collapsed',
    h72PriceChangePct: -100,
    h72LiquidityUsd: 1_006.15,
    summary:
      'Unlisted PumpSwap token ($750K liquidity, 23.4 h old, 0.55% top-10 concentration, revoked authorities, GT score 88.6, FDV/liquidity 685x) was rated Caution (71/100) rather than High risk, fell -89.93% by 24 h, and collapsed -100% (liquidity to $1,006) by 72 h.',
    limitation:
      'Single-snapshot rules can miss coordinated hype tokens whose holders appear dispersed and whose FDV/liquidity sits below the 1,000x critical threshold. Caution is never "safe", and post-entry Watchdogs are still needed.',
  },
  {
    kind: 'high_risk_non_event',
    label: 'High-risk non-event (High risk -> survived at 72 h)',
    mint: 'dog1viwbb2vWDpER5FrJ4YFG6gq6XuyFohUe9TXN65u',
    symbol: 'DOG',
    hour: '2026-12-09T22',
    day: '2026-12-09',
    t0: '2026-12-09T22:50:37.532Z',
    verdict: 'DANGER',
    score: 41,
    initialLiquidityUsd: 54_466.5,
    ageHours: 15_798.44,
    h24Outcome: 'survived',
    h24PriceChangePct: -3.35,
    h72Outcome: 'survived',
    h72PriceChangePct: -5.07,
    h72LiquidityUsd: 46_944.5,
    summary:
      'CoinGecko-listed bridged token (658 days old, $54.5K Solana liquidity) fell below Method v1\'s $100K "established" threshold, so 97.7% top-10 Solana holder concentration (custody/bridge wallets) triggered High risk (41/100). At 72 h price was -5.07% with $46.9K liquidity.',
    limitation:
      'Static top-10 holder cutoffs can over-flag older bridged or custody-heavy tokens whose Solana-side pool is under $100K. High risk flags structural risk factors, not guaranteed collapse.',
  },
] as const

export interface BenchmarkSample {
  mint: string
  t0: string
  baseLiquidityUsd: number | null
  ageHours: number | null
  verdict: RiskVerdict | null
  score: number | null
  quickRisk: QuickRiskLevel
  outcome24: OutcomeClass
  outcome72: OutcomeClass
}

export interface BenchmarkRate {
  k: number
  n: number
  pct: number | null
  ci95: [number, number] | null
}

export interface BenchmarkHorizonComparison {
  horizonHours: Horizon
  status: 'awaiting_outcomes' | 'measured'
  sampled: number
  measured: number
  pending: number
  unknown: number
  earliestDueAt: string | null
  events: number
  baseRatePct: number | null
  budget: number
  xray: {
    flagged: number
    eventsCaught: number
    nonEvents: number
    precision: BenchmarkRate
    recall: BenchmarkRate
    missedInCaution: { collapsed: number; measured: number }
    missedInLowRisk: { collapsed: number; measured: number }
    auc: number | null
  }
  poolAgeEqualBudget: {
    ageKnown: number
    flagged: number
    cutoffAgeHours: number | null
    eventsCaught: number
    nonEvents: number
    precision: BenchmarkRate
    recall: BenchmarkRate
    xrayOnlyEvents: number
    ageOnlyEvents: number
    netEventGain: number
    auc: number | null
    aucDelta: number | null
  }
  quickCheckTradeoff: {
    quickFlagged: number
    quickEventsCaught: number
    quickPrecision: BenchmarkRate
    quickRecall: BenchmarkRate
    xrayAddedTotal: number
    xrayAddedEvents: number
    xrayAddedNonEvents: number
    xrayDroppedTotal: number
    xrayDroppedEvents: number
    xrayDroppedNonEvents: number
  }
}

export interface BenchmarkCohortComparison {
  key: 'floor_all' | 'floor_new_24h'
  label: string
  sampled: number
  h24: BenchmarkHorizonComparison
  h72: BenchmarkHorizonComparison
}

export interface BenchmarkPeriodReport {
  key: 'exploratory' | 'prospective' | 'postRelease' | 'combined'
  label: string
  totalSamples: number
  cohorts: BenchmarkCohortComparison[]
}

export interface BenchmarkReport {
  service: 'mintlens-api'
  generatedAt: string
  collectionStartedAt: string | null
  snapshot: TrackSnapshotMeta | null
  protocol: typeof BENCHMARK_PROTOCOL & { sha256: string; canonical: string }
  commitmentScopeNote: string
  coverage: {
    totalDays: number
    includedDays: number
    pendingCacheDays: string[]
    complete: boolean
  }
  exploratory: BenchmarkPeriodReport
  prospective: BenchmarkPeriodReport
  postRelease: BenchmarkPeriodReport & { releaseTag: string; releasedAt: string }
  combined: BenchmarkPeriodReport
  caseStudies: readonly BenchmarkCaseStudy[]
  attribution: Attribution
}

interface StoredDayBenchmark {
  v: 1
  day: string
  count: number
  cachedAt?: number
  dayUpdatedAt?: string | null
  samples: BenchmarkSample[]
}

const DAY_CACHE_PREFIX = 'track:bm:v1:'
const MINUTE = 60_000
const HOUR = 3_600_000
const MAX_WARM_HOURS_PER_REQUEST = 40

function isoMs(value: string): number {
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : Number.NaN
}

function toHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0')
  return out
}

export function canonicalBenchmarkProtocol(): string {
  return JSON.stringify({
    commitment: `${BENCHMARK_PROTOCOL.name} ${BENCHMARK_PROTOCOL.version}`,
    protocol: BENCHMARK_PROTOCOL,
  })
}

let cachedProtocolHash: Promise<string> | null = null
export function benchmarkProtocolSha256(): Promise<string> {
  cachedProtocolHash ??= crypto.subtle
    .digest('SHA-256', new TextEncoder().encode(canonicalBenchmarkProtocol()))
    .then((buf) => toHex(new Uint8Array(buf)))
  return cachedProtocolHash
}

function wilson(k: number, n: number): [number, number] | null {
  if (n <= 0) return null
  const z = 1.959963984540054
  const z2 = z * z
  const p = k / n
  const denom = 1 + z2 / n
  const center = (p + z2 / (2 * n)) / denom
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom
  return [round(Math.max(0, center - half) * 100, 1), round(Math.min(1, center + half) * 100, 1)]
}

function rateOf(k: number, n: number): BenchmarkRate {
  return { k, n, pct: n > 0 ? round((k / n) * 100, 1) : null, ci95: wilson(k, n) }
}

/** Mann-Whitney AUC where LOWER values of `value` indicate higher risk; ties count as 0.5. */
export function lowerIsRiskierAuc(items: Array<{ collapsed: boolean; value: number | null }>): number | null {
  const pos: number[] = []
  const neg: number[] = []
  for (const item of items) {
    if (item.value === null || !Number.isFinite(item.value)) continue
    if (item.collapsed) pos.push(item.value)
    else neg.push(item.value)
  }
  if (pos.length === 0 || neg.length === 0) return null
  let wins = 0
  for (const p of pos) {
    for (const n of neg) {
      if (p < n) wins += 1
      else if (p === n) wins += 0.5
    }
  }
  return round(wins / (pos.length * neg.length), 4)
}

export function compactSample(sample: ExportedSample): BenchmarkSample {
  return {
    mint: sample.mint,
    t0: sample.t0,
    baseLiquidityUsd: sample.base.liquidityUsd,
    ageHours: sample.radar.ageHours,
    verdict: sample.scan?.verdict ?? null,
    score: sample.scan?.score ?? null,
    quickRisk: sample.radar.quickRisk,
    outcome24: sample.outcome24,
    outcome72: sample.outcome72,
  }
}

function evaluateHorizon(cohortSamples: BenchmarkSample[], horizonHours: Horizon): BenchmarkHorizonComparison {
  const outcomeOf = (s: BenchmarkSample): OutcomeClass => (horizonHours === 24 ? s.outcome24 : s.outcome72)
  const measured = cohortSamples.filter((s) => {
    const o = outcomeOf(s)
    return o === 'collapsed' || o === 'survived'
  })
  const pendingSamples = cohortSamples.filter((s) => outcomeOf(s) === 'pending')
  const unknown = cohortSamples.filter((s) => outcomeOf(s) === 'unknown').length
  let earliestPendingMs = Number.POSITIVE_INFINITY
  for (const s of pendingSamples) {
    const ms = isoMs(s.t0)
    if (Number.isFinite(ms) && ms < earliestPendingMs) earliestPendingMs = ms
  }
  const earliestDueAt = Number.isFinite(earliestPendingMs)
    ? new Date(earliestPendingMs + horizonHours * HOUR).toISOString()
    : null
  const isEvent = (s: BenchmarkSample) => outcomeOf(s) === 'collapsed'
  const events = measured.filter(isEvent).length

  const xrayFlagged = measured.filter((s) => s.verdict === 'DANGER')
  const budget = xrayFlagged.length
  const xrayEvents = xrayFlagged.filter(isEvent).length
  const xraySet = new Set(xrayFlagged.map((s) => s.mint))

  const caution = measured.filter((s) => s.verdict === 'CAUTION')
  const lowRisk = measured.filter((s) => s.verdict === 'SAFE')

  const xrayAuc = lowerIsRiskierAuc(
    measured.map((s) => ({
      collapsed: isEvent(s),
      value: s.verdict && s.verdict !== 'UNKNOWN' && typeof s.score === 'number' ? s.score : null,
    })),
  )

  // Equal-budget pool-age baseline: deterministic ascending sort by (ageHours, mint).
  const ageEligible = measured
    .filter((s) => typeof s.ageHours === 'number' && Number.isFinite(s.ageHours))
    .sort((a, b) => {
      const diff = (a.ageHours as number) - (b.ageHours as number)
      if (diff !== 0) return diff
      return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0
    })
  const ageBudget = Math.min(budget, ageEligible.length)
  const ageFlagged = ageEligible.slice(0, ageBudget)
  const ageSet = new Set(ageFlagged.map((s) => s.mint))
  const ageEvents = ageFlagged.filter(isEvent).length
  const cutoffAgeHours = ageFlagged.length > 0 ? round(ageFlagged[ageFlagged.length - 1].ageHours as number, 3) : null

  let xrayOnlyEvents = 0
  let ageOnlyEvents = 0
  for (const s of measured) {
    if (!isEvent(s)) continue
    const inXray = xraySet.has(s.mint)
    const inAge = ageSet.has(s.mint)
    if (inXray && !inAge) xrayOnlyEvents++
    if (!inXray && inAge) ageOnlyEvents++
  }

  const ageAuc = lowerIsRiskierAuc(
    measured.map((s) => ({
      collapsed: isEvent(s),
      value: typeof s.ageHours === 'number' && Number.isFinite(s.ageHours) ? s.ageHours : null,
    })),
  )

  const quickFlagged = measured.filter((s) => s.quickRisk === 'high')
  const quickEvents = quickFlagged.filter(isEvent).length
  const added = measured.filter((s) => s.verdict === 'DANGER' && s.quickRisk !== 'high')
  const addedEvents = added.filter(isEvent).length
  const dropped = measured.filter((s) => s.verdict !== 'DANGER' && s.quickRisk === 'high')
  const droppedEvents = dropped.filter(isEvent).length

  return {
    horizonHours,
    status: measured.length > 0 ? 'measured' : 'awaiting_outcomes',
    sampled: cohortSamples.length,
    measured: measured.length,
    pending: pendingSamples.length,
    unknown,
    earliestDueAt,
    events,
    baseRatePct: measured.length > 0 ? round((events / measured.length) * 100, 1) : null,
    budget,
    xray: {
      flagged: budget,
      eventsCaught: xrayEvents,
      nonEvents: budget - xrayEvents,
      precision: rateOf(xrayEvents, budget),
      recall: rateOf(xrayEvents, events),
      missedInCaution: { collapsed: caution.filter(isEvent).length, measured: caution.length },
      missedInLowRisk: { collapsed: lowRisk.filter(isEvent).length, measured: lowRisk.length },
      auc: xrayAuc,
    },
    poolAgeEqualBudget: {
      ageKnown: ageEligible.length,
      flagged: ageBudget,
      cutoffAgeHours,
      eventsCaught: ageEvents,
      nonEvents: ageBudget - ageEvents,
      precision: rateOf(ageEvents, ageBudget),
      recall: rateOf(ageEvents, events),
      xrayOnlyEvents,
      ageOnlyEvents,
      netEventGain: xrayOnlyEvents - ageOnlyEvents,
      auc: ageAuc,
      aucDelta: xrayAuc !== null && ageAuc !== null ? round(xrayAuc - ageAuc, 4) : null,
    },
    quickCheckTradeoff: {
      quickFlagged: quickFlagged.length,
      quickEventsCaught: quickEvents,
      quickPrecision: rateOf(quickEvents, quickFlagged.length),
      quickRecall: rateOf(quickEvents, events),
      xrayAddedTotal: added.length,
      xrayAddedEvents: addedEvents,
      xrayAddedNonEvents: added.length - addedEvents,
      xrayDroppedTotal: dropped.length,
      xrayDroppedEvents: droppedEvents,
      xrayDroppedNonEvents: dropped.length - droppedEvents,
    },
  }
}

function buildPeriod(
  key: BenchmarkPeriodReport['key'],
  label: string,
  samples: BenchmarkSample[],
): BenchmarkPeriodReport {
  const floorAll = samples.filter((s) => s.baseLiquidityUsd !== null && s.baseLiquidityUsd >= 5_000)
  const floorNew = floorAll.filter((s) => s.ageHours !== null && Number.isFinite(s.ageHours) && s.ageHours < 24)
  return {
    key,
    label,
    totalSamples: samples.length,
    cohorts: [
      {
        key: 'floor_all',
        label: BENCHMARK_PROTOCOL.cohorts[0].label,
        sampled: floorAll.length,
        h24: evaluateHorizon(floorAll, 24),
        h72: evaluateHorizon(floorAll, 72),
      },
      {
        key: 'floor_new_24h',
        label: BENCHMARK_PROTOCOL.cohorts[1].label,
        sampled: floorNew.length,
        h24: evaluateHorizon(floorNew, 24),
        h72: evaluateHorizon(floorNew, 72),
      },
    ],
  }
}

/** Pure synchronous computation of the full Exploratory / Prospective / Post-Release / Combined benchmark report. */
export function evaluateBenchmarkSamples(
  samples: BenchmarkSample[],
  options: {
    collectionStartedAt?: string | null
    generatedAt?: string
    includedDays?: number
    pendingCacheDays?: string[]
    protocolSha256: string
    snapshot?: TrackSnapshotMeta | null
    totalDays?: number
  },
): BenchmarkReport {
  const cutoff = BENCHMARK_PROTOCOL.frozenAt
  const cutoffMs = Date.parse(cutoff)
  const releaseCutoff = BENCHMARK_V1_PUBLIC_RELEASE_AT
  const releaseCutoffMs = Date.parse(releaseCutoff)
  // Compare epoch milliseconds (not lexicographical ISO strings) so sub-second timestamps at the cutoff
  // boundary (e.g. 05:00:00.000Z–.999Z) classify accurately into Prospective Holdout.
  const exploratory = samples.filter((s) => isoMs(s.t0) < cutoffMs)
  const prospective = samples.filter((s) => isoMs(s.t0) >= cutoffMs)
  const postRelease = samples.filter((s) => isoMs(s.t0) >= releaseCutoffMs)
  const pendingCacheDays = options.pendingCacheDays ?? []
  return {
    service: 'mintlens-api',
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    collectionStartedAt: options.collectionStartedAt ?? null,
    snapshot: options.snapshot ?? null,
    protocol: {
      ...BENCHMARK_PROTOCOL,
      sha256: options.protocolSha256,
      canonical: '/v1/track-record/benchmark/protocol',
    },
    commitmentScopeNote:
      'Method v1 devnet commitments seal first-sight COMMIT_FIELDS only. Pool age (radar.ageHours) and the benchmark-v1 protocol hash are published separately in raw exports and /v1/track-record/benchmark/protocol, leaving frozen Method v1 commitments bit-for-bit untouched.',
    coverage: {
      totalDays: options.totalDays ?? 0,
      includedDays: options.includedDays ?? 0,
      pendingCacheDays,
      complete: pendingCacheDays.length === 0,
    },
    exploratory: buildPeriod('exploratory', `Exploratory window (t0 < ${cutoff.slice(0, 16).replace('T', ' ')} UTC)`, exploratory),
    prospective: buildPeriod('prospective', `Prospective holdout (t0 >= ${cutoff.slice(0, 16).replace('T', ' ')} UTC)`, prospective),
    postRelease: {
      ...buildPeriod(
        'postRelease',
        `Post-release holdout (${BENCHMARK_V1_PUBLIC_RELEASE_TAG} published, t0 >= ${releaseCutoff.slice(0, 19).replace('T', ' ')} UTC)`,
        postRelease,
      ),
      releaseTag: BENCHMARK_V1_PUBLIC_RELEASE_TAG,
      releasedAt: releaseCutoff,
    },
    combined: buildPeriod('combined', 'Combined (all measured samples)', samples),
    caseStudies: BENCHMARK_CASE_STUDIES,
    attribution: ATTRIBUTION,
  }
}

function parseCachedDay(raw: string | null): StoredDayBenchmark | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<StoredDayBenchmark>
    if (parsed?.v === 1 && typeof parsed.day === 'string' && Array.isArray(parsed.samples)) {
      return parsed as StoredDayBenchmark
    }
    return null
  } catch {
    return null
  }
}

function dayAllMeasured(samples: BenchmarkSample[]): boolean {
  return samples.length > 0 && samples.every((s) => s.outcome24 !== 'pending' && s.outcome72 !== 'pending')
}

/**
 * Reads compact per-day benchmark projections from KV (1 read per cached day) and warms stale/uncached days
 * keyed to the current snapshot's `dayUpdatedAt` so `/v1/track-record`, `/v1/track-record/benchmark`, and
 * `/v1/track-record/samples` stay aligned on the exact same observation snapshot.
 */
export async function buildBenchmarkReport(ctx: Ctx, options: { maxWarmDays?: number } = {}): Promise<BenchmarkReport> {
  const maxWarmDays = options.maxWarmDays ?? 4
  const [index, protocolSha256] = await Promise.all([trackSamplesIndex(ctx), benchmarkProtocolSha256()])
  return memo(
    `track-record:benchmark:${index.snapshot.snapshotId}:${maxWarmDays}`,
    3 * MINUTE,
    async () => {
      const store = getStore(ctx.env)
      const days = index.days.map((d) => d.day).sort()
      const cachedRaw = await Promise.all(days.map((day) => store.get(`${DAY_CACHE_PREFIX}${day}`).catch(() => null)))
      const samples: BenchmarkSample[] = []
      const pendingCacheDays: string[] = []
      let warmedHours = 0
      let warmedDays = 0

      for (let i = 0; i < days.length; i++) {
        const day = days[i]
        const expectedCount = index.days.find((d) => d.day === day)?.samples ?? 0
        const expectedDayUpdatedAt = index.snapshot.dayUpdatedAt[day] ?? null
        const cached = parseCachedDay(cachedRaw[i])
        const finalized = cached !== null && cached.count === expectedCount && dayAllMeasured(cached.samples)
        const matchesSnapshot =
          cached !== null &&
          cached.count === expectedCount &&
          expectedDayUpdatedAt !== null &&
          cached.dayUpdatedAt === expectedDayUpdatedAt
        if (finalized || matchesSnapshot) {
          samples.push(...cached.samples)
          continue
        }

        // Live day or uncached day: warm within the per-request subrequest budget.
        if (warmedDays < maxWarmDays && warmedHours < MAX_WARM_HOURS_PER_REQUEST) {
          try {
            const dayJson = await trackSamplesJson(ctx, day)
            const compact = dayJson.samples.map(compactSample)
            samples.push(...compact)
            warmedDays++
            warmedHours += Math.min(24, Math.max(1, new Set(dayJson.samples.map((s) => s.hour)).size))
            if (dayJson.unreadableHours.length === 0) {
              const payload: StoredDayBenchmark = {
                v: 1,
                day,
                count: compact.length,
                cachedAt: Date.now(),
                dayUpdatedAt: expectedDayUpdatedAt,
                samples: compact,
              }
              await store.put(`${DAY_CACHE_PREFIX}${day}`, JSON.stringify(payload)).catch(() => undefined)
            }
            continue
          } catch {
            // Fall back to existing stale cache if available rather than failing the endpoint.
          }
        }

        if (cached) {
          samples.push(...cached.samples)
          pendingCacheDays.push(day)
        } else {
          pendingCacheDays.push(day)
        }
      }

      return evaluateBenchmarkSamples(samples, {
        collectionStartedAt: index.collectionStartedAt,
        snapshot: index.snapshot,
        totalDays: days.length,
        includedDays: days.length - pendingCacheDays.length,
        pendingCacheDays,
        protocolSha256,
      })
    },
    (report) => report.coverage.complete,
  )
}

/** Background cron helper: warms 1 stale/uncached benchmark day when subrequest budget allows. */
export async function warmBenchmarkCache(ctx: Ctx, spent: () => number): Promise<void> {
  if (spent() > 16) return
  await buildBenchmarkReport(ctx, { maxWarmDays: 1 }).catch(() => undefined)
}

export async function benchmarkProtocolCanonical(): Promise<{ body: string; sha256: string }> {
  const body = canonicalBenchmarkProtocol()
  const sha256 = await benchmarkProtocolSha256()
  return { body, sha256 }
}
