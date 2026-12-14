import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import {
  BENCHMARK_CASE_STUDIES,
  BENCHMARK_PROTOCOL,
  BENCHMARK_V1_PROTOCOL_SHA256,
  BENCHMARK_V1_PUBLIC_RELEASE_AT,
  benchmarkProtocolSha256,
  canonicalBenchmarkProtocol,
  evaluateBenchmarkSamples,
  lowerIsRiskierAuc,
} from '../src/benchmark.ts'
import { EXPECTED_PROTOCOL_SHA256 } from '../scripts/verify-benchmark.mjs'
import { methodSha256 } from '../src/trackrecord.ts'
import { handleRequest } from '../src/worker.ts'
import { TEST_KEY, mockFetch, resetAll } from './helpers.mjs'

const DEMO = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'demo', SESSION_SECRET: 'test-secret' }
const call = (env, fetchFn, method, path) => handleRequest(new Request(`https://mintlens.test${path}`, { method }), env, fetchFn)

const FROZEN_METHOD_V1_SHA256 = 'f4676f0ba79c33744bc4e915f150f9fd210d323443d65003e483bf4b3f963351'

function mkSample(overrides) {
  return {
    mint: 'Mint1111111111111111111111111111111111111111',
    t0: '2026-12-13T12:00:00.000Z',
    baseLiquidityUsd: 20_000,
    ageHours: 5,
    verdict: 'DANGER',
    score: 25,
    quickRisk: 'warn',
    outcome24: 'collapsed',
    outcome72: 'collapsed',
    ...overrides,
  }
}

test('benchmark-v1 preserves frozen Method v1 hash and publishes a deterministic protocol SHA-256', async () => {
  resetAll()
  assert.equal(await methodSha256(), FROZEN_METHOD_V1_SHA256, 'Method v1 commitment hash must remain untouched')

  const canonical = canonicalBenchmarkProtocol()
  const expected = createHash('sha256').update(canonical, 'utf8').digest('hex')
  const actual = await benchmarkProtocolSha256()
  assert.equal(actual, expected)
  assert.equal(actual, BENCHMARK_V1_PROTOCOL_SHA256, 'benchmark-v1 protocol SHA-256 must stay pinned')
  assert.equal(EXPECTED_PROTOCOL_SHA256, BENCHMARK_V1_PROTOCOL_SHA256, 'verify-benchmark.mjs pins the exact frozen hash')

  const res = await call(DEMO, mockFetch(), 'GET', '/v1/track-record/benchmark/protocol')
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('x-content-sha256'), expected)
  assert.equal(await res.text(), canonical)
})

test('benchmark-v1 separates Exploratory vs Prospective Holdout and computes equal-budget pool-age & quick-check metrics', async () => {
  const cutoff = BENCHMARK_PROTOCOL.frozenAt
  const before = new Date(Date.parse(cutoff) - 60_000).toISOString()
  const after = new Date(Date.parse(cutoff) + 60_000).toISOString()

  const samples = [
    // Exploratory (< cutoff), $5K+, age < 24h
    mkSample({ mint: 'E1', t0: before, ageHours: 1, verdict: 'DANGER', score: 10, quickRisk: 'high', outcome24: 'collapsed', outcome72: 'collapsed' }),
    mkSample({ mint: 'E2', t0: before, ageHours: 10, verdict: 'DANGER', score: 20, quickRisk: 'warn', outcome24: 'collapsed', outcome72: 'collapsed' }),
    mkSample({ mint: 'E3', t0: before, ageHours: 2, verdict: 'CAUTION', score: 60, quickRisk: 'warn', outcome24: 'survived', outcome72: 'collapsed' }),
    mkSample({ mint: 'E4', t0: before, ageHours: 15, verdict: 'SAFE', score: 85, quickRisk: 'low', outcome24: 'survived', outcome72: 'survived' }),
    // Exploratory (< cutoff), $5K+, age >= 24h (excluded from floor_new_24h, included in floor_all)
    mkSample({ mint: 'E5', t0: before, ageHours: 200, verdict: 'SAFE', score: 90, quickRisk: 'low', outcome24: 'survived', outcome72: 'survived' }),
    // Exploratory (< cutoff), <$5K (excluded from both $5K+ cohorts)
    mkSample({ mint: 'E6', t0: before, baseLiquidityUsd: 1000, ageHours: 0.5, verdict: 'DANGER', score: 5, quickRisk: 'high', outcome24: 'survived', outcome72: 'survived' }),
    // Prospective holdout (>= cutoff), $5K+, age < 24h
    mkSample({ mint: 'P1', t0: after, ageHours: 8, verdict: 'DANGER', score: 15, quickRisk: 'warn', outcome24: 'collapsed', outcome72: 'pending' }),
    mkSample({ mint: 'P2', t0: after, ageHours: 1, verdict: 'CAUTION', score: 65, quickRisk: 'warn', outcome24: 'survived', outcome72: 'pending' }),
  ]

  const report = evaluateBenchmarkSamples(samples, { protocolSha256: await benchmarkProtocolSha256(), totalDays: 2, includedDays: 2 })

  // Exploratory floor_new_24h at 24h: 4 tokens (E1..E4), 2 events (E1, E2).
  // X-Ray flags budget=2 (E1, E2) -> catches 2/2, AUC 1.0.
  // Pool-age equal-budget=2 flags youngest 2 (E1 age=1, E3 age=2) -> catches 1/2 (E1), X-Ray only=1 (E2), Age only=0.
  const expNew24 = report.exploratory.cohorts.find((c) => c.key === 'floor_new_24h').h24
  assert.equal(expNew24.measured, 4)
  assert.equal(expNew24.events, 2)
  assert.equal(expNew24.budget, 2)
  assert.equal(expNew24.xray.eventsCaught, 2)
  assert.equal(expNew24.xray.missedInCaution.collapsed, 0)
  assert.equal(expNew24.xray.auc, 1)
  assert.equal(expNew24.poolAgeEqualBudget.flagged, 2)
  assert.equal(expNew24.poolAgeEqualBudget.eventsCaught, 1)
  assert.equal(expNew24.poolAgeEqualBudget.xrayOnlyEvents, 1)
  assert.equal(expNew24.poolAgeEqualBudget.ageOnlyEvents, 0)
  assert.equal(expNew24.poolAgeEqualBudget.netEventGain, 1)
  assert.equal(expNew24.quickCheckTradeoff.quickFlagged, 1)
  assert.equal(expNew24.quickCheckTradeoff.xrayAddedTotal, 1)
  assert.equal(expNew24.quickCheckTradeoff.xrayAddedEvents, 1)
  assert.equal(expNew24.quickCheckTradeoff.xrayAddedNonEvents, 0)

  // Exploratory floor_new_24h at 72h: E3 (Caution) also collapsed -> missedInCaution = 1/1.
  const expNew72 = report.exploratory.cohorts.find((c) => c.key === 'floor_new_24h').h72
  assert.equal(expNew72.events, 3)
  assert.equal(expNew72.xray.missedInCaution.collapsed, 1)
  assert.equal(expNew72.xray.missedInCaution.measured, 1)
  assert.equal(expNew72.xray.missedInLowRisk.collapsed, 0)

  // Exploratory floor_all includes E5 (old pool) -> measured=5
  const expAll24 = report.exploratory.cohorts.find((c) => c.key === 'floor_all').h24
  assert.equal(expAll24.measured, 5)

  // Prospective holdout has strictly P1 & P2 at 24h, and 0 measured at 72h (pending)
  const prospNew24 = report.prospective.cohorts.find((c) => c.key === 'floor_new_24h').h24
  assert.equal(prospNew24.measured, 2)
  assert.equal(prospNew24.xray.eventsCaught, 1)
  assert.equal(prospNew24.poolAgeEqualBudget.eventsCaught, 0)
  assert.equal(prospNew24.poolAgeEqualBudget.netEventGain, 1)
  assert.equal(report.prospective.cohorts.find((c) => c.key === 'floor_new_24h').h72.measured, 0)

  // Case studies include both 1 missed collapse and 1 High-risk non-event.
  assert.equal(BENCHMARK_CASE_STUDIES.some((c) => c.kind === 'missed_collapse'), true)
  assert.equal(BENCHMARK_CASE_STUDIES.some((c) => c.kind === 'high_risk_non_event'), true)
  assert.equal(lowerIsRiskierAuc([{ collapsed: true, value: 10 }, { collapsed: false, value: 10 }]), 0.5)
})

test('HTTP routes /v1/track-record/benchmark and /track-record render benchmark-v1 and case studies cleanly', async () => {
  const fetchFn = mockFetch()
  const apiRes = await call(DEMO, fetchFn, 'GET', '/v1/track-record/benchmark')
  assert.equal(apiRes.status, 200)
  const body = await apiRes.json()
  assert.equal(body.protocol.version, 'benchmark-v1')
  assert.equal(body.caseStudies.length, 2)

  const htmlRes = await call(DEMO, fetchFn, 'GET', '/track-record')
  assert.equal(htmlRes.status, 200)
  const html = await htmlRes.text()
  assert.match(html, /Pre-registered pool-age benchmark/)
  assert.match(html, /benchmark-v1/)
  assert.match(html, /AU79/)
  assert.match(html, /DOG/)
})

test('benchmark-v1 compares epoch milliseconds at cutoff boundary, reports post-release subset, and shares snapshot metadata across endpoints', async () => {
  resetAll()
  const sha = await benchmarkProtocolSha256()
  // Sub-second timestamps during the cutoff second (05:00:00.000Z–05:00:00.999Z) must classify as prospective (not exploratory).
  const samples = [
    mkSample({ mint: 'B1', t0: '2026-12-14T04:59:59.999Z', outcome24: 'pending', outcome72: 'pending' }),
    mkSample({ mint: 'B2', t0: '2026-12-14T05:00:00.000Z', outcome24: 'pending', outcome72: 'pending' }),
    mkSample({ mint: 'B3', t0: '2026-12-14T05:00:00.999Z', outcome24: 'pending', outcome72: 'pending' }),
    mkSample({ mint: 'B4', t0: '2026-12-14T05:15:00.000Z', outcome24: 'pending', outcome72: 'pending' }),
    mkSample({ mint: 'B5', t0: BENCHMARK_V1_PUBLIC_RELEASE_AT, outcome24: 'pending', outcome72: 'pending' }),
    mkSample({ mint: 'B6', t0: '2026-12-14T05:30:00.000Z', outcome24: 'pending', outcome72: 'pending' }),
  ]
  const report = evaluateBenchmarkSamples(samples, { protocolSha256: sha, totalDays: 1, includedDays: 1 })
  assert.equal(report.exploratory.totalSamples, 1, 'only 04:59:59.999Z is before 05:00:00Z')
  assert.equal(report.prospective.totalSamples, 5, '05:00:00.000Z through 05:30:00.000Z are prospective')
  assert.equal(report.postRelease.totalSamples, 2, 'only t0 >= v1.1.1 public release (05:24:42Z) are post-release')
  assert.equal(report.postRelease.cohorts[0].h24.status, 'awaiting_outcomes')
  assert.equal(report.postRelease.cohorts[0].h24.sampled, 2)
  assert.equal(report.postRelease.cohorts[0].h24.pending, 2)
  assert.equal(report.postRelease.cohorts[0].h24.earliestDueAt, '2026-12-15T05:24:42.000Z')
  assert.equal(report.postRelease.cohorts[0].h72.earliestDueAt, '2026-12-17T05:24:42.000Z')

  // Summary, card, samples index, and benchmark endpoints share the exact same snapshotId & observedUntil.
  const fetchFn = mockFetch()
  const [repRes, cardRes, idxRes, bmRes] = await Promise.all([
    call(DEMO, fetchFn, 'GET', '/v1/track-record'),
    call(DEMO, fetchFn, 'GET', '/v1/track-record/card'),
    call(DEMO, fetchFn, 'GET', '/v1/track-record/samples'),
    call(DEMO, fetchFn, 'GET', '/v1/track-record/benchmark'),
  ])
  const [rep, card, idx, bm] = await Promise.all([repRes.json(), cardRes.json(), idxRes.json(), bmRes.json()])
  assert.ok(rep.snapshot.snapshotId.startsWith('snap-'))
  assert.equal(card.snapshot.snapshotId, rep.snapshot.snapshotId)
  assert.equal(idx.snapshot.snapshotId, rep.snapshot.snapshotId)
  assert.equal(bm.snapshot.snapshotId, rep.snapshot.snapshotId)
  assert.equal(bm.snapshot.observedUntil, rep.snapshot.observedUntil)
})
