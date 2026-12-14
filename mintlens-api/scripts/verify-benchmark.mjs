#!/usr/bin/env node
// Independently reproduces MintLens's pre-registered pool-age benchmark (`benchmark-v1`) from public raw exports.
//
//   node verify-benchmark.mjs [--api https://mintlens-api.mark-wexler.workers.dev]
//   node verify-benchmark.mjs --dir <folder-with-YYYY-MM-DD.json-exports>
//
// Zero runtime dependencies (Node 22+). Prints:
// 1. Frozen protocol SHA-256 check against /v1/track-record/benchmark/protocol (when online).
// 2. Exploratory (t0 < frozenAt) vs Prospective Holdout (t0 >= frozenAt) equal-budget comparison:
//    - Both fixed cohorts: "$5K+ all ages" and "$5K+ & pool age < 24h"
//    - Both fixed horizons: 24h and 72h unconditionally
//    - X-Ray High risk (K flags), equal-budget Pool Age (same K flags), unique hits, AUC delta,
//      missed events in Caution / Low risk, and Radar quick-check extra flags (events vs non-events).

import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const DEFAULT_API = 'https://mintlens-api.mark-wexler.workers.dev'
export const FROZEN_AT = '2026-12-14T05:00:00Z'
export const PUBLIC_RELEASE_TAG = 'v1.1.1'
export const PUBLIC_RELEASE_AT = '2026-12-14T05:24:42Z'
/** Pinned SHA-256 of canonical benchmark-v1 protocol JSON so verification never checks a response only against its own header. */
export const EXPECTED_PROTOCOL_SHA256 = '7d6130221bce7aafaf14cc82b638b0ac3c793225b81e2c60f269c0b21d629061'

const HOUR_MS = 3_600_000
const isoMs = (value) => {
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : Number.NaN
}

const round = (n, d = 1) => {
  const m = 10 ** d
  return Math.round(n * m) / m
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function lowerIsRiskierAuc(items) {
  const pos = []
  const neg = []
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

function evaluateHorizon(rows, h) {
  const outKey = h === 24 ? 'outcome24' : 'outcome72'
  const measured = rows.filter((r) => r[outKey] === 'collapsed' || r[outKey] === 'survived')
  const pendingRows = rows.filter((r) => r[outKey] === 'pending')
  const unknown = rows.filter((r) => r[outKey] === 'unknown').length
  let earliestPendingMs = Number.POSITIVE_INFINITY
  for (const r of pendingRows) {
    const ms = isoMs(r.t0)
    if (Number.isFinite(ms) && ms < earliestPendingMs) earliestPendingMs = ms
  }
  const earliestDueAt = Number.isFinite(earliestPendingMs) ? new Date(earliestPendingMs + h * HOUR_MS).toISOString() : null
  const isEvent = (r) => r[outKey] === 'collapsed'
  const events = measured.filter(isEvent).length

  const xrayFlagged = measured.filter((r) => r.scan?.verdict === 'DANGER')
  const budget = xrayFlagged.length
  const xrayEvents = xrayFlagged.filter(isEvent).length
  const xraySet = new Set(xrayFlagged.map((r) => r.mint))
  const caution = measured.filter((r) => r.scan?.verdict === 'CAUTION')
  const lowRisk = measured.filter((r) => r.scan?.verdict === 'SAFE')

  const xrayAuc = lowerIsRiskierAuc(
    measured.map((r) => ({
      collapsed: isEvent(r),
      value: r.scan && r.scan.verdict !== 'UNKNOWN' && typeof r.scan.score === 'number' ? r.scan.score : null,
    })),
  )

  const ageEligible = measured
    .filter((r) => typeof r.radar?.ageHours === 'number' && Number.isFinite(r.radar.ageHours))
    .sort((a, b) => a.radar.ageHours - b.radar.ageHours || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0))
  const ageBudget = Math.min(budget, ageEligible.length)
  const ageFlagged = ageEligible.slice(0, ageBudget)
  const ageSet = new Set(ageFlagged.map((r) => r.mint))
  const ageEvents = ageFlagged.filter(isEvent).length

  let xrayOnly = 0
  let ageOnly = 0
  for (const r of measured) {
    if (!isEvent(r)) continue
    if (xraySet.has(r.mint) && !ageSet.has(r.mint)) xrayOnly++
    if (!xraySet.has(r.mint) && ageSet.has(r.mint)) ageOnly++
  }

  const ageAuc = lowerIsRiskierAuc(
    measured.map((r) => ({
      collapsed: isEvent(r),
      value: typeof r.radar?.ageHours === 'number' && Number.isFinite(r.radar.ageHours) ? r.radar.ageHours : null,
    })),
  )

  const quick = measured.filter((r) => r.radar?.quickRisk === 'high')
  const quickEvents = quick.filter(isEvent).length
  const added = measured.filter((r) => r.scan?.verdict === 'DANGER' && r.radar?.quickRisk !== 'high')
  const addedEvents = added.filter(isEvent).length

  return {
    h,
    sampled: rows.length,
    measured: measured.length,
    pending: pendingRows.length,
    unknown,
    earliestDueAt,
    events,
    nonEventsTotal: measured.length - events,
    budget,
    xrayEvents,
    xrayNonEvents: budget - xrayEvents,
    cautionMissed: caution.filter(isEvent).length,
    cautionN: caution.length,
    lowMissed: lowRisk.filter(isEvent).length,
    lowN: lowRisk.length,
    xrayAuc,
    ageEvents,
    ageBudget,
    ageAuc,
    aucDelta: xrayAuc !== null && ageAuc !== null ? round(xrayAuc - ageAuc, 4) : null,
    xrayOnly,
    ageOnly,
    quickEvents,
    quickN: quick.length,
    addedN: added.length,
    addedEvents,
    addedNonEvents: added.length - addedEvents,
  }
}

function printPeriod(title, rows) {
  console.log(`\n=== ${title} (total samples: ${rows.length}) ===`)
  const floorAll = rows.filter((r) => (r.base?.liquidityUsd ?? 0) >= 5000)
  const floorNew = floorAll.filter((r) => typeof r.radar?.ageHours === 'number' && r.radar.ageHours < 24)
  for (const [label, cohort] of [
    ['$5K+ all ages', floorAll],
    ['$5K+ age<24h', floorNew],
  ]) {
    for (const h of [24, 72]) {
      const m = evaluateHorizon(cohort, h)
      if (m.measured === 0) {
        const due = m.earliestDueAt ? `, earliestDue=${m.earliestDueAt}` : ''
        console.log(`  [${label} | ${h}h] awaiting outcomes (sampled=${m.sampled}, pending=${m.pending}, unknown=${m.unknown}${due})`)
        continue
      }
      const delta = m.aucDelta === null ? 'n/a' : `${m.aucDelta >= 0 ? '+' : ''}${m.aucDelta}`
      console.log(
        `  [${label} | ${h}h] sampled=${m.sampled} measured=${m.measured} pending=${m.pending} unknown=${m.unknown} events=${m.events} nonEvents=${m.nonEventsTotal} | X-Ray ${m.xrayEvents}/${m.budget} (nonEv ${m.xrayNonEvents}, AUC ${m.xrayAuc}, missed Caution ${m.cautionMissed}/${m.cautionN}, Low ${m.lowMissed}/${m.lowN}) | PoolAge ${m.ageEvents}/${m.ageBudget} (AUC ${m.ageAuc}, ΔAUC ${delta}, uniq X=${m.xrayOnly} vs A=${m.ageOnly}) | Quick ${m.quickEvents}/${m.quickN} (+${m.addedN} flags: ${m.addedEvents} ev / ${m.addedNonEvents} non-ev)`,
      )
    }
  }
}

async function main() {
  const args = process.argv.slice(2)
  const opt = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null)
  const dir = opt('--dir')
  const api = (opt('--api') || DEFAULT_API).replace(/\/+$/, '')
  const expectedSha256 = (opt('--expected-sha256') || EXPECTED_PROTOCOL_SHA256).toLowerCase()

  let samples = []
  let cutoff = FROZEN_AT
  let releaseAt = PUBLIC_RELEASE_AT
  if (dir) {
    const files = readdirSync(dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .sort()
    for (const file of files) {
      const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8'))
      if (Array.isArray(parsed.samples)) samples.push(...parsed.samples)
    }
    console.log(`Loaded ${samples.length} samples from ${files.length} local day file(s) in ${dir}`)
  } else {
    const protoRes = await fetch(`${api}/v1/track-record/benchmark/protocol`)
    if (!protoRes.ok) {
      console.error(`Failed to fetch benchmark protocol: HTTP ${protoRes.status}`)
      process.exit(1)
    }
    const body = await protoRes.text()
    const headerHash = protoRes.headers.get('x-content-sha256')?.toLowerCase() ?? null
    const computedHash = sha256Hex(body)
    const parsed = JSON.parse(body)
    if (parsed?.protocol?.frozenAt) cutoff = parsed.protocol.frozenAt
    const pinnedMatch = computedHash === expectedSha256
    const headerMatch = !headerHash || headerHash === expectedSha256
    console.log(
      `Protocol ${parsed?.protocol?.version ?? 'unknown'} frozenAt=${cutoff} SHA-256=${computedHash} pinned=${pinnedMatch ? 'PASS' : 'MISMATCH'} header=${headerMatch ? 'PASS' : 'MISMATCH'}`,
    )
    if (!pinnedMatch || !headerMatch) {
      console.error(`Expected pinned protocol SHA-256 ${expectedSha256}, got body=${computedHash}, header=${headerHash}`)
      process.exit(1)
    }
    const idx = await (await fetch(`${api}/v1/track-record/samples`)).json()
    const indexSnap = idx.snapshot?.snapshotId ?? null
    const observedUntil = idx.snapshot?.observedUntil ?? null
    const daySnaps = new Set()
    for (const day of idx.days ?? []) {
      const data = await (await fetch(`${api}${day.json}`)).json()
      if (data.snapshot?.snapshotId) daySnaps.add(data.snapshot.snapshotId)
      if (Array.isArray(data.samples)) samples.push(...data.samples)
    }
    const snapAligned = indexSnap !== null && daySnaps.size === 1 && daySnaps.has(indexSnap)
    console.log(
      `Fetched ${samples.length} samples across ${(idx.days ?? []).length} day(s) from ${api} | snapshot=${indexSnap ?? 'n/a'} observedUntil=${observedUntil ?? 'n/a'} aligned=${snapAligned}`,
    )
  }

  const cutoffMs = Date.parse(cutoff)
  const releaseMs = Date.parse(releaseAt)
  printPeriod(`Prospective Holdout (protocol cutoff t0 >= ${cutoff})`, samples.filter((s) => isoMs(s.t0) >= cutoffMs))
  printPeriod(`Post-Release Holdout (${PUBLIC_RELEASE_TAG} published t0 >= ${releaseAt})`, samples.filter((s) => isoMs(s.t0) >= releaseMs))
  printPeriod(`Exploratory Window (t0 < ${cutoff})`, samples.filter((s) => isoMs(s.t0) < cutoffMs))
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('verify-benchmark.mjs')) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
