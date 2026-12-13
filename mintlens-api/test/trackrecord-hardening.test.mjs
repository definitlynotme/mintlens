// Track record hardening: the frozen v1 bytes pinned as literals, the commitment send path that survives a lost
// state write, the per-day aggregate cache, the verification script, versioned canonical forms, and the card's k/n.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createCtx, resetMemoForTests } from '../src/ctx.ts'
import { base64ToBytes, decodeWireTransaction, encodeBase58 } from '../src/solana.ts'
import { getStore, memoryStoreWritesForTests } from '../src/store.ts'
import {
  COMMIT_FIELDS,
  buildTrackReport,
  buildTrackReportUncached,
  canonicalFirstSight,
  canonicalMethod,
  classifyOutcome,
  commitMemo,
  emptyTrackState,
  hourOf,
  methodMemo,
  methodSha256,
  resetTrackCachesForTests,
  rowOf,
  runTrackRecord,
  trackCardOf,
  trackCommitments,
  viewOf,
} from '../src/trackrecord.ts'
import { trackRecordPage } from '../src/pages.ts'
import { handleRequest } from '../src/worker.ts'
import { canonicalHour, hourFromExport, memoOf } from '../scripts/verify-commitment.mjs'
import { TEST_KEY, jsonResponse, makeWallet, mockFetch, resetAll } from './helpers.mjs'

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const realNow = Date.now
const MIN = 60_000
const HOUR = 3_600_000
const ENV = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'analyst' }
const setClock = (ms) => {
  Date.now = () => ms
}

beforeEach(() => {
  resetAll()
  resetTrackCachesForTests()
})
afterEach(() => {
  Date.now = realNow
})

// ── The frozen v1 bytes ──────────────────────────────────────────────────────

/** Committed on Solana devnet. Never change these literals: a change here means the method or v1 output changed. */
const METHOD_SHA256 = 'f4676f0ba79c33744bc4e915f150f9fd210d323443d65003e483bf4b3f963351'
const METHOD_BYTES = 11_034
const PIN_HOUR = '2026-12-10T12'
const PIN_HOUR_SHA256 = '53edc2c7dbb22663cc172554bb3f77c37ad291a35e514aa91d24ffc142901ccf'

const radar = (pool, quickRisk, liquidityUsd, priceUsd) => ({ pool, dex: 'Raydium', quickRisk, reasons: ['why'], liquidityUsd, priceUsd, fdvUsd: 123456, ageHours: 0.5, volume24hUsd: 999 })

/** A fixed v1 hour: a High risk verdict with every field, a pick without a verdict, and an older sample lacking the newer scan fields. */
function pinSamples() {
  return [
    {
      mint: 'Zzz1111111111111111111111111111111111111111',
      symbol: 'ZED',
      name: 'Zed',
      sources: ['new', 'trending'],
      seenAt: '2026-12-10T12:05:00.000Z',
      radar: radar('Pool1111111111111111111111111111111111111111', 'high', 12345.6, 0.000123456),
      scan: { at: '2026-12-10T12:05:42.000Z', verdict: 'DANGER', score: 31, incomplete: false, gaps: [], critical: ['x'], stale: false, listed: false, liquidityUsd: 9876.54, poolReserveUsd: null, priceUsd: 0.000123, fdvUsd: 1234567, gtScore: 41.5, mintAuthority: true, freezeAuthority: false, top10Pct: 55.25, lpLockedPct: 87.5 },
      scanError: null,
      xrayDelaySec: 42,
      t0: '2026-12-10T12:05:42.000Z',
      base: { liquidityUsd: 9876.54, priceUsd: 0.000123 },
      h24: { at: '2026-12-11T13:01:00.000Z', read: 'ok', liquidityUsd: 1, priceUsd: 1e-9, fdvUsd: null, volume24hUsd: null },
      h72: null,
    },
    {
      mint: 'Aaa1111111111111111111111111111111111111111',
      symbol: 'AAA',
      name: 'Aaa',
      sources: ['new'],
      seenAt: '2026-12-10T12:10:00.000Z',
      radar: radar('Pool2111111111111111111111111111111111111111', 'warn', null, 2.5e-7),
      scan: null,
      scanError: 'no_budget',
      xrayDelaySec: null,
      t0: '2026-12-10T12:10:00.000Z',
      base: { liquidityUsd: null, priceUsd: 2.5e-7 },
      h24: null,
      h72: null,
    },
    {
      mint: 'Mmm1111111111111111111111111111111111111111',
      symbol: 'MMM',
      name: 'Mmm',
      sources: ['trending'],
      seenAt: '2026-12-10T12:20:00.000Z',
      radar: radar('Pool3111111111111111111111111111111111111111', 'ok', 250000, 1.5),
      scan: { at: '2026-12-10T12:21:00.000Z', verdict: 'CAUTION', score: 60, incomplete: true, gaps: ['holders'], critical: [], stale: true, listed: true, liquidityUsd: 240000, poolReserveUsd: null, priceUsd: 1.49, fdvUsd: null },
      scanError: null,
      t0: '2026-12-10T12:21:00.000Z',
      base: { liquidityUsd: 240000, priceUsd: 1.49 },
      h24: null,
      h72: null,
    },
  ]
}

const PIN_CANONICAL =
  '{"commitment":"mintlens-track v1","hour":"2026-12-10T12","tokens":[' +
  '{"mint":"Aaa1111111111111111111111111111111111111111","sources":["new"],"seenAt":"2026-12-10T12:10:00.000Z","radarQuickRisk":"warn","radarLiquidityUsd":null,"radarPriceUsd":2.5e-7,"verdictAt":null,"verdict":null,"score":null,"incomplete":null,"scanError":"no_budget","t0":"2026-12-10T12:10:00.000Z","baseLiquidityUsd":null,"basePriceUsd":2.5e-7,"baseFdvUsd":null,"gtScore":null,"mintAuthority":null,"freezeAuthority":null,"top10Pct":null,"lpLockedPct":null},' +
  '{"mint":"Mmm1111111111111111111111111111111111111111","sources":["trending"],"seenAt":"2026-12-10T12:20:00.000Z","radarQuickRisk":"ok","radarLiquidityUsd":250000,"radarPriceUsd":1.5,"verdictAt":"2026-12-10T12:21:00.000Z","verdict":"CAUTION","score":60,"incomplete":true,"scanError":null,"t0":"2026-12-10T12:21:00.000Z","baseLiquidityUsd":240000,"basePriceUsd":1.49,"baseFdvUsd":null,"gtScore":null,"mintAuthority":null,"freezeAuthority":null,"top10Pct":null,"lpLockedPct":null},' +
  '{"mint":"Zzz1111111111111111111111111111111111111111","sources":["trending","new"],"seenAt":"2026-12-10T12:05:00.000Z","radarQuickRisk":"high","radarLiquidityUsd":12345.6,"radarPriceUsd":0.000123456,"verdictAt":"2026-12-10T12:05:42.000Z","verdict":"DANGER","score":31,"incomplete":false,"scanError":null,"t0":"2026-12-10T12:05:42.000Z","baseLiquidityUsd":9876.54,"basePriceUsd":0.000123,"baseFdvUsd":1234567,"gtScore":41.5,"mintAuthority":true,"freezeAuthority":false,"top10Pct":55.25,"lpLockedPct":87.5}]}'

test('pinned: the method hash, a v1 hour’s canonical bytes and their hashes, and the memo texts never change', async () => {
  assert.equal(await methodSha256(), METHOD_SHA256)
  assert.equal(canonicalMethod().length, METHOD_BYTES)
  assert.equal(sha256(canonicalMethod()), METHOD_SHA256)
  assert.equal(methodMemo(METHOD_SHA256, 0), `mintlens-track v1 method ${METHOD_SHA256} outcomes 0`)

  const canonical = canonicalFirstSight(PIN_HOUR, pinSamples())
  assert.equal(canonical, PIN_CANONICAL)
  assert.equal(sha256(canonical), PIN_HOUR_SHA256)
  assert.equal(commitMemo(PIN_HOUR, PIN_HOUR_SHA256), 'mintlens-track v1 2026-12-10T12 53edc2c7dbb22663cc172554bb3f77c37ad291a35e514aa91d24ffc142901ccf')
})

// ── A small world: CoinGecko down (no sampling), a devnet that records what it is sent ─────────────

const down = () => jsonResponse({ status: { error_code: 503, error_message: 'Service unavailable' } }, 503)

/** A devnet whose transactions land unless told otherwise. `lose` makes a broadcast land but answer with an error. */
async function devnet({ cg = down } = {}) {
  const relayer = await makeWallet()
  const chain = { relayer, received: [], landed: new Set(), land: true, fail: null, lose: false, statusDown: false, statusEmpty: false }
  chain.fetch = mockFetch({
    cg,
    rpc: {
      getLatestBlockhash: () => ({ value: { blockhash: encodeBase58(new Uint8Array(32).fill(3 + chain.received.length)), lastValidBlockHeight: 99 } }),
      sendTransaction: ([wire]) => {
        if (chain.fail) return { error: chain.fail }
        const tx = decodeWireTransaction(base64ToBytes(wire))
        const signature = encodeBase58(tx.signatures[0])
        const memo = /mintlens-track v\d+ \S+ [0-9a-f]{64}(?: outcomes \d+)?/.exec(Buffer.from(tx.message).toString('latin1'))?.[0] ?? null
        chain.received.push({ signature, memo })
        if (chain.land) chain.landed.add(signature)
        return chain.lose ? { error: 'Request timed out' } : signature
      },
      getSignatureStatuses: ([signatures]) => {
        if (chain.statusDown) return { error: 'Service unavailable' }
        if (chain.statusEmpty) return { context: { slot: 9 } }
        return { context: { slot: 9 }, value: signatures.map((s) => (chain.landed.has(s) ? { slot: 9, confirmations: null, err: null, confirmationStatus: 'confirmed' } : null)) }
      },
    },
  })
  chain.env = { ...ENV, STAMP_RELAYER_SECRET_KEY: relayer.secretBase58 }
  chain.hourMemos = () => chain.received.filter((tx) => tx.memo && !tx.memo.includes(' method '))
  return chain
}

const run = (fetchFn, env) => runTrackRecord(createCtx(env, fetchFn))
const store = () => getStore({})
const readState = async () => JSON.parse(await store().get('track:state'))
const putState = (state) => store().put('track:state', JSON.stringify(state))

/** A sample recorded in `hour`, i minutes in. */
function hourSample(hour, i, props = {}) {
  const at = Date.parse(`${hour}:00:00.000Z`) + i * MIN
  const seenAt = new Date(at).toISOString()
  const bytes = new Uint8Array(32).fill(11)
  bytes[0] = 1 + (i % 250)
  bytes[1] = 1 + (Math.floor(at / HOUR) % 250)
  return {
    ...pinSamples()[0],
    mint: encodeBase58(bytes),
    seenAt,
    t0: seenAt,
    scan: { ...pinSamples()[0].scan, at: seenAt },
    h24: null,
    h72: null,
    ...props,
  }
}

/** Wraps the in-memory store so the state write can be made to fail. */
function failingStateWrites() {
  const s = store()
  const put = s.put
  const ctl = { fail: false, restore: () => (s.put = put) }
  s.put = async (key, ...rest) => {
    if (ctl.fail && key === 'track:state') throw new Error('KV write failed')
    return put.call(s, key, ...rest)
  }
  return ctl
}

// ── F1: a lost state write never sends a second memo ─────────────────────────

test('F1: the signature is saved before the broadcast; a run whose state write fails broadcasts nothing', async () => {
  const chain = await devnet()
  const H = '2026-12-10T12'
  setClock(Date.parse('2026-12-10T12:30:00Z'))
  await run(chain.fetch, chain.env) // the method's commitment
  setClock(Date.parse('2026-12-10T12:35:00Z'))
  await run(chain.fetch, chain.env)
  assert.equal((await readState()).methodCommit.confirmed, true)
  const state = await readState()
  state.open = { hour: H, samples: [hourSample(H, 5), hourSample(H, 20)] }
  await putState(state)

  // The hour ends; this run signs the hour's memo, but its state write fails: nothing may reach devnet.
  const writes = failingStateWrites()
  writes.fail = true
  setClock(Date.parse('2026-12-10T13:01:00Z'))
  const lost = await run(chain.fetch, chain.env)
  assert.equal(lost.committed, null)
  assert.equal(chain.hourMemos().length, 0, 'not broadcast: the state never saved its signature')
  writes.fail = false
  writes.restore()

  // A stale run could have added another sample. The first saved hour still owns the hash.
  const savedHour = await store().get(`track:c:${H}`)
  const stale = await readState()
  stale.open.samples.push(hourSample(H, 45))
  await putState(stale)
  setClock(Date.parse('2026-12-10T13:06:00Z'))
  const before = memoryStoreWritesForTests()
  const sent = await run(chain.fetch, chain.env)
  assert.equal(sent.committed, H)
  assert.equal(memoryStoreWritesForTests() - before, 1, 'recovery only needs the state write')
  assert.equal(await store().get(`track:c:${H}`), savedHour)
  assert.equal((await readState()).cohorts[0].n, 2)
  const saved = (await readState()).cohorts[0].commit
  assert.deepEqual([saved.signature, saved.sending], [chain.hourMemos()[0].signature, true], 'the state holds the signature that was broadcast')
  assert.equal(saved.method, 'v1')

  setClock(Date.parse('2026-12-10T13:11:00Z'))
  assert.equal((await run(chain.fetch, chain.env)).confirmed, 1)
  const confirmed = (await readState()).cohorts[0].commit
  assert.deepEqual([confirmed.confirmed, confirmed.sending], [true, undefined])
  assert.equal(chain.hourMemos().length, 1, 'one memo for the hour, ever')
})

test('F1: a broadcast whose answer is lost is resolved by its status, never sent again blindly', async () => {
  const chain = await devnet()
  const H = '2026-12-10T12'
  const state = emptyTrackState()
  state.open = { hour: H, samples: [hourSample(H, 5)] }
  await putState(state)
  // The node takes both transactions but every answer times out.
  chain.lose = true
  setClock(Date.parse('2026-12-10T13:01:00Z'))
  await run(chain.fetch, chain.env) // the method
  setClock(Date.parse('2026-12-10T13:06:00Z'))
  await run(chain.fetch, chain.env) // the method is confirmed by status; the hour goes out
  setClock(Date.parse('2026-12-10T13:30:00Z'))
  await run(chain.fetch, chain.env)
  const s = await readState()
  assert.equal(s.methodCommit.confirmed, true)
  assert.equal(s.cohorts[0].commit.confirmed, true)
  assert.equal(chain.received.length, 2, 'one transaction for the method and one for the hour')
  assert.equal(chain.hourMemos().length, 1)
})

test('F1/SP-2: a transaction that never reached devnet is sent again only after its blockhash expired and two runs found it missing', async () => {
  const chain = await devnet()
  const H = '2026-12-10T12'
  const state = emptyTrackState()
  state.open = { hour: H, samples: [hourSample(H, 5)] }
  await putState(state)
  setClock(Date.parse('2026-12-10T12:59:00Z'))
  await run(chain.fetch, chain.env) // the method, which lands
  chain.land = false
  setClock(Date.parse('2026-12-10T13:00:30Z'))
  await run(chain.fetch, chain.env) // the method is confirmed; the hour goes out and never lands
  const first = (await readState()).cohorts[0].commit.signature
  assert.equal(chain.hourMemos()[0].signature, first)
  setClock(Date.parse('2026-12-10T13:03:00Z'))
  await run(chain.fetch, chain.env)
  assert.equal((await readState()).cohorts[0].commit.signature, first, 'within its blockhash life: still waiting')
  assert.equal(chain.hourMemos().length, 1)
  // This devnet reports no slot with its blockhash: one answer that it is missing could come from a node that is
  // behind, so a second run must agree before it is sent again.
  setClock(Date.parse('2026-12-10T13:04:00Z'))
  await run(chain.fetch, chain.env)
  const once = (await readState()).cohorts[0].commit
  assert.deepEqual([once.signature, once.unseen, once.tries], [first, 1, 0], 'missing once: still waiting')
  setClock(Date.parse('2026-12-10T13:09:00Z'))
  await run(chain.fetch, chain.env)
  const dropped = (await readState()).cohorts[0].commit
  assert.deepEqual([dropped.signature, dropped.tries, dropped.unseen], [null, 1, undefined])
  chain.land = true
  setClock(Date.parse(dropped.retryAt))
  await run(chain.fetch, chain.env)
  assert.equal(chain.hourMemos().length, 2, 'sent again, once')
  assert.notEqual(chain.hourMemos()[1].signature, first)
})

// ── F3: never committed after the first outcome read ─────────────────────────

test('F3: an hour still in flight at its deadline that turns out dropped is missed at once, never sent again', async () => {
  const chain = await devnet()
  const H = '2026-12-10T12'
  const deadline = Date.parse('2026-12-10T13:00:00Z') + 24 * HOUR
  const state = emptyTrackState()
  state.methodCommit = { sha256: await methodSha256(), version: 'v1', frozenAt: 'x', signature: 'm', sentAt: '2026-12-10T00:00:00.000Z', confirmed: true, tries: 0, retryAt: null, samples: 0, outcomes: 0 }
  const samples = [hourSample(H, 5)]
  state.cohorts.push({
    hour: H,
    n: 1,
    done24: false,
    done72: false,
    rows: samples.map(rowOf),
    commit: { sha256: 'f'.repeat(64), signature: encodeBase58(new Uint8Array(64).fill(9)), sentAt: new Date(deadline - 2 * MIN).toISOString(), confirmed: false, tries: 0, retryAt: null, missed: false, method: 'v1', sending: true },
  })
  await store().put(`track:c:${H}`, JSON.stringify({ v: 1, method: 'v1', hour: H, samples }))
  await putState(state)
  setClock(deadline + 2 * MIN)
  await run(chain.fetch, chain.env)
  let commit = (await readState()).cohorts[0].commit
  assert.deepEqual([commit.missed, commit.unseen], [false, 1], 'missing in one answer: it may yet be found')
  setClock(deadline + 7 * MIN)
  await run(chain.fetch, chain.env)
  commit = (await readState()).cohorts[0].commit
  assert.deepEqual([commit.missed, commit.signature, commit.confirmed], [true, null, false])
  for (let i = 1; i <= 24; i++) {
    setClock(deadline + 7 * MIN + i * 5 * MIN)
    await run(chain.fetch, chain.env)
  }
  commit = (await readState()).cohorts[0].commit
  assert.equal(commit.missed, true)
  assert.equal(chain.hourMemos().length, 0, 'never sent after its first outcome read')
  const report = await buildTrackReportUncached(createCtx(chain.env, chain.fetch))
  assert.equal(report.commitments.latest[0].status, 'missed')
})

test('F3: an hour that already has a 24 h outcome is missed and never sent, even before its deadline by the clock', async () => {
  const chain = await devnet()
  const H = '2026-12-10T12'
  const state = emptyTrackState()
  state.methodCommit = { sha256: await methodSha256(), version: 'v1', frozenAt: 'x', signature: 'm', sentAt: '2026-12-10T00:00:00.000Z', confirmed: true, tries: 0, retryAt: null, samples: 0, outcomes: 0 }
  // As if the clock had gone back: an outcome is in although the hour ended only an hour ago.
  const samples = [hourSample(H, 5, { h24: { at: '2026-12-11T13:01:00.000Z', read: 'ok', liquidityUsd: 1, priceUsd: 1, fdvUsd: null, volume24hUsd: null } }), hourSample(H, 6)]
  state.cohorts.push({ hour: H, n: 2, done24: false, done72: false, rows: samples.map(rowOf), commit: { sha256: 'e'.repeat(64), signature: null, sentAt: null, confirmed: false, tries: 0, retryAt: null, missed: false, method: 'v1' } })
  await putState(state)
  setClock(Date.parse('2026-12-10T14:00:00Z'))
  await run(chain.fetch, chain.env)
  assert.equal((await readState()).cohorts[0].commit.missed, true)
  assert.equal(chain.hourMemos().length, 0)
})

// ── F5: versioned canonical forms ────────────────────────────────────────────

test('F5: the canonical form and the memo take the method version; v1 is byte-identical and the default', async () => {
  assert.equal(canonicalFirstSight(PIN_HOUR, pinSamples(), 'v1'), PIN_CANONICAL)
  assert.equal(canonicalFirstSight(PIN_HOUR, pinSamples()), PIN_CANONICAL)
  assert.equal(commitMemo(PIN_HOUR, PIN_HOUR_SHA256, 'v1'), commitMemo(PIN_HOUR, PIN_HOUR_SHA256))
  assert.throws(() => canonicalFirstSight(PIN_HOUR, pinSamples(), 'v9'), /no commitment fields for method v9/)
  assert.deepEqual(Object.keys(JSON.parse(PIN_CANONICAL).tokens[0]), [...COMMIT_FIELDS])

  // A stored hour without a method field (written before it existed) is served as v1.
  const legacy = { v: 1, hour: PIN_HOUR, samples: pinSamples() }
  await store().put(`track:c:${PIN_HOUR}`, JSON.stringify(legacy))
  const res = await handleRequest(new Request(`https://api.test/v1/track-record/commitments?hour=${PIN_HOUR}`), ENV, mockFetch())
  assert.equal(await res.text(), PIN_CANONICAL)
  assert.equal(res.headers.get('X-Content-SHA256'), PIN_HOUR_SHA256)
})

// ── F2: per-day aggregates and the per-isolate cache ─────────────────────────

/** A small deterministic random source. */
function rng(seed) {
  let x = seed
  return () => ((x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
}

/** Days of samples with outcomes, ties and -0 price changes; finished hours archived to day keys by the real cron. */
async function syntheticHistory({ days = 5, perHour = 4, seed = 7 } = {}) {
  const r = rng(seed)
  const pick = (list) => list[Math.floor(r() * list.length)]
  const end = Date.parse('2026-12-20T00:30:00Z')
  const state = emptyTrackState()
  state.startedAt = new Date(end - days * 24 * HOUR).toISOString()
  state.methodCommit = { sha256: await methodSha256(), version: 'v1', frozenAt: 'x', signature: 'm', sentAt: state.startedAt, confirmed: true, tries: 0, retryAt: null, samples: 0, outcomes: 0 }
  for (let h = end - days * 24 * HOUR; h < end - HOUR; h += HOUR) {
    const hour = hourOf(h)
    const age = end - h
    const samples = Array.from({ length: perHour }, (_, i) => {
      const verdict = pick(['DANGER', 'DANGER', 'CAUTION', 'SAFE', 'UNKNOWN', 'NONE'])
      const p0 = pick([1, 0.5, 0.001])
      const l0 = verdict === 'NONE' ? null : pick([1000, 6000, 30_000])
      const outcome = () => ({ at: hour, read: pick(['ok', 'ok', 'ok', 'missing', 'failed']), liquidityUsd: l0 === null ? null : l0 * pick([0.05, 0.5, 1]), priceUsd: p0 * pick([0.01, 0.99999, 1, 1.5]), fdvUsd: null, volume24hUsd: null })
      const s = hourSample(hour, i * 7, { sources: pick([['new'], ['trending'], ['trending', 'new']]), radar: { ...pinSamples()[0].radar, quickRisk: pick(['ok', 'warn', 'high']), liquidityUsd: pick([null, 5000, 20_000]) } })
      return {
        ...s,
        mint: `${s.mint.slice(0, -2)}${String.fromCharCode(65 + i)}${String.fromCharCode(65 + (Math.floor(h / HOUR) % 26))}`,
        scan: verdict === 'NONE' ? null : { ...s.scan, verdict, score: Math.floor(r() * 101), incomplete: r() < 0.3, liquidityUsd: l0, priceUsd: p0, fdvUsd: pick([null, 5e6, 1e8]), gtScore: pick([null, 40, 80]), mintAuthority: pick([null, true, false]) },
        scanError: verdict === 'NONE' ? pick(['failed', 'no_budget', 'not_found']) : null,
        xrayDelaySec: verdict === 'NONE' ? null : pick([0, 30, 30, 61, 300]),
        base: { liquidityUsd: l0, priceUsd: p0 },
        h24: age > 25 * HOUR ? outcome() : null,
        h72: age > 74 * HOUR ? outcome() : null,
      }
    })
    await store().put(`track:c:${hour}`, JSON.stringify({ v: 1, method: 'v1', hour, samples }))
    state.cohorts.push({ hour, n: samples.length, done24: age > 25 * HOUR, done72: age > 74 * HOUR, rows: samples.map(rowOf), commit: { sha256: 'a'.repeat(64), signature: 's', sentAt: hour, confirmed: true, tries: 0, retryAt: null, missed: false, method: 'v1' } })
  }
  state.open = { hour: hourOf(end), samples: [hourSample(hourOf(end), 1)] }
  await putState(state)
  setClock(end)
  const fetchFn = mockFetch({ cg: down })
  for (let i = 0; i < 20; i++) if (!(await run(fetchFn, ENV)).archived) break
  return { end, fetchFn }
}

const reportJson = (report) => JSON.stringify(report)

test('F2: the report and the card built from the stored day aggregates equal the ones built from every row', async () => {
  const { fetchFn } = await syntheticHistory({ days: 6, perHour: 5, seed: 11 })
  const state = await readState()
  assert.ok(state.days.length >= 2, `${state.days.length} day keys`)
  assert.ok(state.days.every((d) => typeof d.rev === 'string'))
  const ctx = createCtx(ENV, fetchFn)
  const viaAgg = await buildTrackReportUncached(ctx)
  const viaRows = await buildTrackReportUncached(ctx, { rowsOnly: true })
  assert.ok(viaAgg.overall.n > 400 && viaAgg.overall.h72.measured > 0 && viaAgg.overall.h24.priceChanges > 0)
  assert.equal(reportJson(viaAgg), reportJson(viaRows))
  assert.deepEqual(trackCardOf(viaAgg), trackCardOf(viaRows))
  assert.equal(trackRecordPage(viaAgg), trackRecordPage(viaRows))
  // Warm: the days come from this isolate's cache, the same figures.
  assert.equal(reportJson(await buildTrackReportUncached(ctx)), reportJson(viaRows))

  // The day key: its aggregate and rev ahead of the rows, which come last.
  const raw = await store().get(`track:d:${state.days[0].day}`)
  assert.deepEqual(Object.keys(JSON.parse(raw)), ['v', 'day', 'rev', 'agg', 'commits', 'hours'])
  assert.equal(JSON.parse(raw).rev, state.days[0].rev)
})

test('F2: a day key is read once per isolate while the state names the same write, and again after a new one', async () => {
  const { fetchFn } = await syntheticHistory({ days: 5, perHour: 2, seed: 3 })
  const s = store()
  const get = s.get
  const dayReads = []
  s.get = async (key) => {
    if (key.startsWith('track:d:')) dayReads.push(key)
    return get.call(s, key)
  }
  try {
    const ctx = createCtx(ENV, fetchFn)
    const first = await buildTrackReportUncached(ctx)
    const days = (await readState()).days.length
    assert.equal(dayReads.length, days)
    const second = await buildTrackReportUncached(ctx)
    assert.equal(dayReads.length, days, 'no day key read again')
    assert.equal(reportJson(second), reportJson(first))
    // A new write of a day (a new rev in the state): that day is read again.
    const state = await readState()
    state.days[0].rev = 'changed'
    await putState(state)
    await buildTrackReportUncached(ctx)
    assert.equal(dayReads.length, days + 1)
  } finally {
    s.get = get
  }
})

test('F2: day keys written before aggregates existed (no rev, no agg, rows first) still count, from their rows', async () => {
  const { fetchFn } = await syntheticHistory({ days: 5, perHour: 3, seed: 5 })
  const ctx = createCtx(ENV, fetchFn)
  const expected = reportJson(await buildTrackReportUncached(ctx, { rowsOnly: true }))
  // Rewrite every day key and ref the old way.
  const state = await readState()
  for (const d of state.days) {
    const record = JSON.parse(await store().get(`track:d:${d.day}`))
    await store().put(`track:d:${d.day}`, JSON.stringify({ v: 1, day: record.day, hours: record.hours, commits: record.commits }))
    delete d.rev
  }
  await putState(state)
  resetTrackCachesForTests()
  assert.equal(reportJson(await buildTrackReportUncached(ctx)), expected)
  assert.equal(reportJson(await buildTrackReportUncached(ctx)), expected, 'reused while the key holds the same text')
  // An aggregate from another schema is not trusted: recomputed from the rows.
  const d0 = state.days[0]
  const record = JSON.parse(await store().get(`track:d:${d0.day}`))
  await store().put(`track:d:${d0.day}`, JSON.stringify({ v: 1, day: record.day, rev: 'r1', agg: { s: 'v0.agg0', rowsByHour: {}, c: [0, 99999], d: [], v: [[], []], t: [[], []] }, commits: record.commits, hours: record.hours }))
  d0.rev = 'r1'
  await putState(state)
  assert.equal(reportJson(await buildTrackReportUncached(ctx)), expected)
})

test('F2: a day key behind the state is reported and counted by its rows for the hours it has', async () => {
  const { fetchFn } = await syntheticHistory({ days: 5, perHour: 2, seed: 9 })
  const state = await readState()
  const d = state.days[0]
  const record = JSON.parse(await store().get(`track:d:${d.day}`))
  const [dropped] = Object.keys(record.hours)
  // An earlier write of the day, before that hour moved there (as a read lagging behind the last write returns).
  delete record.hours[dropped]
  delete record.agg
  record.rev = 'earlier'
  await store().put(`track:d:${d.day}`, JSON.stringify(record))
  resetTrackCachesForTests()
  const ctx = createCtx(ENV, fetchFn)
  const report = await buildTrackReportUncached(ctx)
  assert.deepEqual(report.integrity, { storedDays: state.days.length, unreadableDays: [d.day], samplesNotShown: d.hours[dropped] })
  assert.equal(reportJson(report), reportJson(await buildTrackReportUncached(ctx, { rowsOnly: true })))
  const total = state.days.reduce((n, x) => n + Object.values(x.hours).reduce((a, b) => a + b, 0), 0) + state.cohorts.reduce((n, c) => n + c.n, 0) + (state.open?.samples.length ?? 0)
  assert.equal(report.overall.n, total - d.hours[dropped])
  // Not memoised: the next request reads again.
  await buildTrackReport(ctx)
})

// ── F4: the verification script ──────────────────────────────────────────────

/** A stored hour with a sample first seen in the hour before (recorded when its scan ran), and the current open hour. */
async function verifiableHour(wallet) {
  const H = '2026-12-10T12'
  const late = hourSample('2026-12-10T11', 58, { scan: { ...pinSamples()[0].scan, at: '2026-12-10T12:02:00.000Z' }, t0: '2026-12-10T12:02:00.000Z' })
  const samples = [...pinSamples(), late]
  const canonical = canonicalFirstSight(H, samples)
  const state = emptyTrackState()
  const signature = encodeBase58(new Uint8Array(64).fill(21))
  state.cohorts.push({ hour: H, n: samples.length, done24: false, done72: false, rows: samples.map(rowOf), commit: { sha256: sha256(canonical), signature, sentAt: '2026-12-10T13:01:00.000Z', confirmed: true, tries: 0, retryAt: null, missed: false, method: 'v1' } })
  state.open = { hour: '2026-12-10T13', samples: [hourSample('2026-12-10T13', 3)] }
  await store().put(`track:c:${H}`, JSON.stringify({ v: 1, method: 'v1', hour: H, samples }))
  await putState(state)
  const memo = commitMemo(H, sha256(canonical))
  const tx = {
    slot: 9,
    blockTime: Date.parse('2026-12-10T13:01:10Z') / 1000,
    meta: { err: null, logMessages: [`Program log: Memo (len ${memo.length}): "${memo}"`], innerInstructions: [] },
    transaction: {
      signatures: [signature],
      message: {
        accountKeys: [
          { pubkey: wallet.address, signer: true, writable: true, source: 'transaction' },
          { pubkey: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', signer: false, writable: false, source: 'transaction' },
        ],
        instructions: [{ programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', program: 'spl-memo', parsed: memo, stackHeight: null }],
      },
    },
  }
  return { H, samples, canonical, signature, tx }
}

test('F4: the script rebuilds exactly the canonical bytes from the public JSON export', async () => {
  const wallet = await makeWallet()
  const { H, samples, canonical, tx } = await verifiableHour(wallet)
  const day = await (await handleRequest(new Request('https://api.test/v1/track-record/samples?day=2026-12-10'), ENV, mockFetch())).json()
  assert.ok(day.samples.every((s) => typeof s.hour === 'string' && s.methodVersion === 'v1'), 'each exported sample names its hour and method version')
  assert.equal(day.samples.find((s) => s.seenAt.startsWith('2026-12-10T11')).hour, H, 'the hour it was recorded in, not the hour it was first seen')
  const found = hourFromExport(H, day)
  assert.equal(found.samples.length, samples.length)
  assert.equal(canonicalHour(H, found.samples, found.version), canonical)
  assert.equal(canonicalHour(H, found.samples, found.version), canonicalFirstSight(H, samples, 'v1'))
  assert.equal(canonicalHour(PIN_HOUR, pinSamples()), PIN_CANONICAL)
  assert.equal(memoOf(tx), commitMemo(H, sha256(canonical)))
  assert.equal(memoOf({ meta: { logMessages: tx.meta.logMessages } }), commitMemo(H, sha256(canonical)), 'or from the program log')
  const index = await (await handleRequest(new Request('https://api.test/v1/track-record/commitments'), ENV, mockFetch())).json()
  assert.equal(index.verify.script, 'mintlens-api/scripts/verify-commitment.mjs')
})

/** A devnet transaction carrying `memo`, signed by `signer`. */
function memoTx(signature, signer, memo, blockTime) {
  return {
    slot: 9,
    blockTime,
    meta: { err: null, logMessages: [`Program log: Memo (len ${memo.length}): "${memo}"`], innerInstructions: [] },
    transaction: {
      signatures: [signature],
      message: {
        accountKeys: [
          { pubkey: signer, signer: true, writable: true, source: 'transaction' },
          { pubkey: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', signer: false, writable: false, source: 'transaction' },
        ],
        instructions: [{ programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', program: 'spl-memo', parsed: memo, stackHeight: null }],
      },
    },
  }
}

/**
 * Serves the Worker, and a devnet answering getTransaction (for `tx` and `extra` transactions) and
 * getSignaturesForAddress (every one of them, newest first, with its memo as devnet formats it), on a local port.
 */
async function localServer(env, tx, { tamper = false, extra = [] } = {}) {
  const all = [tx, ...extra]
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    if (req.url === '/rpc') {
      const { method, params } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      let result = null
      if (method === 'getTransaction') result = all.find((t) => t.transaction.signatures[0] === params[0]) ?? null
      else if (method === 'getSignaturesForAddress') {
        result = [...all]
          .sort((a, b) => b.blockTime - a.blockTime)
          .map((t) => {
            const memo = t.transaction.message.instructions[0].parsed
            return { signature: t.transaction.signatures[0], slot: t.slot, err: null, memo: `[${memo.length}] ${memo}`, blockTime: t.blockTime, confirmationStatus: 'finalized' }
          })
      }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result }))
      return
    }
    const response = await handleRequest(new Request(`http://127.0.0.1${req.url}`), env, mockFetch())
    let body = await response.text()
    if (tamper && req.url.startsWith('/v1/track-record/commitments?hour=')) body = body.replace('"score":31', '"score":32')
    res.statusCode = response.status
    for (const [k, v] of response.headers) res.setHeader(k, v)
    res.end(body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

function runScript(args, script = fileURLToPath(new URL('../scripts/verify-commitment.mjs', import.meta.url))) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', (code) => resolve({ code, out }))
  })
}

test('F4: verify-commitment.mjs passes every step against the Worker and a devnet, and fails on altered bytes', async () => {
  const wallet = await makeWallet()
  const env = { ...ENV, STAMP_RELAYER_SECRET_KEY: wallet.secretBase58 }
  const { H, tx } = await verifiableHour(wallet)
  const { server, base } = await localServer(env, tx)
  try {
    const { code, out } = await runScript([H, '--api', base, '--rpc', `${base}/rpc`, '--relayer', wallet.address])
    assert.equal(code, 0, out)
    for (const step of ['raw samples', 'canonical bytes', 'relayer account', 'commitment', 'token count', 'committed hash', 'devnet transaction', 'devnet memo', 'signer', 'before the outcomes', 'only commitment for this hour', 'all steps']) {
      assert.match(out, new RegExp(`^PASS  ${step}`, 'm'), step)
    }
    assert.ok(!/^FAIL/m.test(out), out)
    // Without --relayer the script checks against the MintLens relayer it holds, whatever the server names.
    const strict = await runScript([H, '--api', base, '--rpc', `${base}/rpc`])
    assert.equal(strict.code, 1)
    assert.match(strict.out, /^FAIL  relayer account: the index names \S+; MintLens commits from D8ivhTxfD2hp4JEyCMtDMUN5NQCkao22NPKRYPSedZPU/m)
    assert.match(strict.out, /^FAIL  signer/m)
  } finally {
    server.close()
  }
  resetAll()
  resetTrackCachesForTests()
  await verifiableHour(wallet)
  const tampered = await localServer(env, tx, { tamper: true })
  try {
    const { code, out } = await runScript([H, '--api', tampered.base, '--rpc', `${tampered.base}/rpc`])
    assert.equal(code, 1)
    assert.match(out, /^FAIL  canonical bytes/m)
  } finally {
    tampered.server.close()
  }
  assert.equal((await runScript(['2026-12-10'])).code, 2, 'a bad hour is a usage error')
})

test('V2/V3: another memo for the hour signed by the relayer fails; one it did not sign is ignored; a transaction without block time or status fails', async () => {
  const wallet = await makeWallet()
  const env = { ...ENV, STAMP_RELAYER_SECRET_KEY: wallet.secretBase58 }
  const { H, tx } = await verifiableHour(wallet)
  const other = commitMemo(H, 'c'.repeat(64))
  const forged = memoTx(encodeBase58(new Uint8Array(64).fill(31)), encodeBase58(new Uint8Array(32).fill(7)), other, tx.blockTime + 60)
  const args = (base) => [H, '--api', base, '--rpc', `${base}/rpc`, '--relayer', wallet.address]
  const check = async (options, expect) => {
    resetAll()
    resetTrackCachesForTests()
    await verifiableHour(wallet)
    const { server, base } = await localServer(env, options.tx ?? tx, options)
    try {
      const { code, out } = await runScript(args(base))
      expect(code, out)
    } finally {
      server.close()
    }
  }
  // A memo naming the hour in a transaction someone else signed (anyone can mention the relayer's account): not a commitment.
  await check({ extra: [forged] }, (code, out) => {
    assert.equal(code, 0, out)
    assert.match(out, /^PASS  only commitment for this hour/m)
  })
  // The relayer signed a second memo for the hour with another hash: the hour is not uniquely committed.
  const second = memoTx(encodeBase58(new Uint8Array(64).fill(32)), wallet.address, other, tx.blockTime + 60)
  await check({ extra: [second] }, (code, out) => {
    assert.equal(code, 1)
    assert.match(out, /^FAIL  only commitment for this hour: other memo\(s\) for 2026-12-10T12 with another hash/m)
  })
  await check({ tx: { ...tx, blockTime: null } }, (code, out) => {
    assert.equal(code, 1)
    assert.match(out, /^FAIL  before the outcomes: devnet returned no block time/m)
  })
  await check({ tx: { ...tx, meta: undefined } }, (code, out) => {
    assert.equal(code, 1)
    assert.match(out, /^FAIL  devnet transaction: .*no status \(meta\)/m)
  })
})

test('V4/V5: the script runs when started through a link to it, and a flag without a value is a usage error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-link-'))
  const scripts = fileURLToPath(new URL('../scripts/', import.meta.url))
  const link = join(dir, 'scripts')
  try {
    // A directory junction on Windows (no privilege needed), a symlink elsewhere.
    symlinkSync(scripts, link, process.platform === 'win32' ? 'junction' : 'dir')
    const viaLink = await runScript(['2026-12-10'], join(link, 'verify-commitment.mjs'))
    assert.equal(viaLink.code, 2, 'it ran (and found the bad hour) instead of doing nothing')
    assert.match(viaLink.out, /^usage:/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  for (const flag of ['--api', '--rpc', '--relayer']) {
    const { code, out } = await runScript(['2026-12-10T12', flag])
    assert.equal(code, 2, flag)
    assert.match(out, new RegExp(`${flag} needs a value`))
  }
  assert.equal((await runScript(['2026-12-10T12', '--api', '--rpc', 'x'])).code, 2, 'a flag is not a value')
})

// ── F8: the card's rules carry their counts ──────────────────────────────────

test('F8: each card rule carries precision and recall as k of n with their intervals', async () => {
  const { fetchFn } = await syntheticHistory({ days: 5, perHour: 3, seed: 13 })
  const report = await buildTrackReportUncached(createCtx(ENV, fetchFn))
  const card = trackCardOf(report)
  report.baselines.forEach((g, gi) =>
    g.rules.forEach((rule, ri) => {
      for (const h of ['h24', 'h72']) {
        const c = card.baselines[gi].rules[ri][h]
        assert.deepEqual(c.precision, rule[h].precision)
        assert.deepEqual(c.recall, rule[h].recall)
        assert.equal(c.precisionPct, rule[h].precision.pct)
        assert.equal(c.recallPct, rule[h].recall.pct)
      }
    }),
  )
  assert.ok(JSON.stringify(card).length < 13_000)
})

// ── Round 2: rollback, the method guards, the send pipeline's edges, the Brier sums ─────────

/** A finished hour (both outcomes in, its commitment confirmed), as a cohort of the state. */
function finishedCohort(hour, collapsedAt = [1, 3]) {
  const outcome = (at, collapsed) => ({ at, read: 'ok', liquidityUsd: collapsed ? 10 : 20_000, priceUsd: collapsed ? 0.01 : 1, fdvUsd: null, volume24hUsd: null })
  const samples = [1, 2, 3].map((i) => {
    const collapsed = collapsedAt.includes(i)
    const s = hourSample(hour, i, { base: { liquidityUsd: 20_000, priceUsd: 1 } })
    return { ...s, scan: { ...s.scan, liquidityUsd: 20_000, priceUsd: 1, score: collapsed ? 20 : 90, verdict: collapsed ? 'DANGER' : 'SAFE' }, h24: outcome('2026-12-11T13:00:00.000Z', collapsed), h72: outcome('2026-12-13T13:00:00.000Z', collapsed) }
  })
  return { samples, cohort: { hour, n: 3, done24: true, done72: true, rows: samples.map(rowOf), commit: { sha256: 'd'.repeat(64), signature: `sig${hour}`, sentAt: `${hour}:59:00.000Z`, confirmed: true, tries: 0, retryAt: null, missed: false, method: 'v1' } } }
}

/** What the code before day aggregates did when an hour finished: its rows appended to the day key, the key's head (rev, agg) left as it was. */
async function oldStyleArchive(hour) {
  const state = await readState()
  const c = state.cohorts.find((x) => x.hour === hour)
  const day = hour.slice(0, 10)
  const record = JSON.parse((await store().get(`track:d:${day}`)) ?? JSON.stringify({ v: 1, day, hours: {} }))
  record.hours[hour] = c.rows
  if (c.commit) record.commits = { ...record.commits, [hour]: c.commit }
  await store().put(`track:d:${day}`, JSON.stringify(record))
  const hours = Object.fromEntries(Object.entries(record.hours).map(([h, rows]) => [h, rows.length]))
  const ref = state.days.find((d) => d.day === day)
  if (ref) ref.hours = hours
  else state.days.push({ day, hours })
  state.cohorts = state.cohorts.filter((x) => x.hour !== hour)
  await putState(state)
}

test('RB-1: after a rollback appended hours to a day key without its aggregate, every hour still counts, warm or cold', async () => {
  const state = emptyTrackState()
  state.startedAt = '2026-12-10T00:00:00.000Z'
  state.cohorts.push(finishedCohort('2026-12-10T01').cohort)
  await putState(state)
  setClock(Date.parse('2026-12-13T05:00:00Z'))
  const fetchFn = mockFetch({ cg: down })
  assert.equal((await run(fetchFn, ENV)).archived, 1, 'the new code writes the day key, with its aggregate')
  const ctx = () => createCtx(ENV, fetchFn)
  assert.equal((await buildTrackReportUncached(ctx())).sampling.sampled, 3, 'and an isolate caches it')

  // Rolled back: the old code archives the next hour into the same key and keeps its rev and aggregate.
  const s1 = await readState()
  s1.cohorts.push(finishedCohort('2026-12-10T02', [2]).cohort)
  await putState(s1)
  await oldStyleArchive('2026-12-10T02')
  const ref = (await readState()).days[0]
  assert.deepEqual(ref.hours, { '2026-12-10T01': 3, '2026-12-10T02': 3 })
  assert.equal(typeof ref.rev, 'string', 'the old code kept the rev the new code wrote')
  assert.deepEqual(JSON.parse(await store().get('track:d:2026-12-10')).agg.rowsByHour, { '2026-12-10T01': 3 }, 'a stale aggregate')

  const check = async (label) => {
    const viaAgg = await buildTrackReportUncached(ctx())
    const viaRows = await buildTrackReportUncached(ctx(), { rowsOnly: true })
    assert.deepEqual(viaAgg.integrity, { storedDays: 1, unreadableDays: [], samplesNotShown: 0 }, label)
    assert.equal(viaAgg.sampling.sampled, 6, label)
    assert.equal(viaAgg.overall.h72.collapsed, 3, label)
    assert.equal(reportJson(viaAgg), reportJson(viaRows), label)
  }
  await check('warm: the cached entry for that rev no longer covers the hours the state names')
  resetTrackCachesForTests()
  await check('cold: the stale head is not trusted')
  await check('cold, cached')

  // The new code is back: the next hour of that day aggregates the whole key afresh, and the head is good again.
  const s2 = await readState()
  s2.cohorts.push(finishedCohort('2026-12-10T03', []).cohort)
  await putState(s2)
  setClock(Date.parse('2026-12-13T05:10:00Z'))
  assert.equal((await run(fetchFn, ENV)).archived, 1)
  const head = JSON.parse(await store().get('track:d:2026-12-10'))
  assert.deepEqual(head.agg.rowsByHour, { '2026-12-10T01': 3, '2026-12-10T02': 3, '2026-12-10T03': 3 })
  assert.equal(head.rev, (await readState()).days[0].rev)
  const viaAgg = await buildTrackReportUncached(ctx())
  assert.equal(viaAgg.sampling.sampled, 9)
  assert.equal(reportJson(viaAgg), reportJson(await buildTrackReportUncached(ctx(), { rowsOnly: true })))
})

test('RB-1: a day key extended hour by hour keeps an aggregate equal to the one taken over all its rows', async () => {
  const state = emptyTrackState()
  state.startedAt = '2026-12-10T00:00:00.000Z'
  await putState(state)
  const fetchFn = mockFetch({ cg: down })
  for (let h = 0; h < 5; h++) {
    const s = await readState()
    s.cohorts.push(finishedCohort(`2026-12-10T0${h}`, h % 2 ? [1] : [2, 3]).cohort)
    await putState(s)
    setClock(Date.parse('2026-12-13T05:00:00Z') + h * 5 * MIN)
    assert.equal((await run(fetchFn, ENV)).archived, 1)
  }
  const head = JSON.parse(await store().get('track:d:2026-12-10'))
  assert.equal(Object.keys(head.agg.rowsByHour).length, 5)
  // The same day aggregated in one go (a key without an aggregate is aggregated from its rows on read).
  const ctx = createCtx(ENV, fetchFn)
  const extended = await buildTrackReportUncached(ctx)
  const record = JSON.parse(await store().get('track:d:2026-12-10'))
  delete record.agg
  delete record.rev
  await store().put('track:d:2026-12-10', JSON.stringify(record))
  const s = await readState()
  delete s.days[0].rev
  await putState(s)
  resetTrackCachesForTests()
  assert.equal(reportJson(await buildTrackReportUncached(ctx)), reportJson(extended))
})

test('C-METHOD-GUARD: a version already committed with another hash is never committed again; the run sends nothing and says why', async () => {
  for (const confirmed of [true, false]) {
    resetAll()
    resetTrackCachesForTests()
    const chain = await devnet()
    const state = emptyTrackState()
    state.methodCommit = { sha256: 'b'.repeat(64), version: 'v1', frozenAt: 'x', signature: 'sigB', sentAt: '2026-12-10T00:00:00.000Z', confirmed, tries: 0, retryAt: null, samples: 0, outcomes: 0, ...(confirmed ? {} : { sending: true }) }
    state.cohorts.push({ hour: '2026-12-10T12', n: 1, done24: false, done72: false, rows: [hourSample('2026-12-10T12', 5)].map(rowOf), commit: { sha256: 'e'.repeat(64), signature: null, sentAt: null, confirmed: false, tries: 0, retryAt: null, missed: false, method: 'v1' } })
    await putState(state)
    const errors = []
    const log = console.error
    console.error = (...args) => errors.push(args.join(' '))
    try {
      for (let i = 0; i < 3; i++) {
        setClock(Date.parse('2026-12-10T13:01:00Z') + i * 5 * MIN)
        await run(chain.fetch, chain.env)
      }
    } finally {
      console.error = log
    }
    assert.equal(chain.received.length, 0, `nothing sent (${confirmed ? 'confirmed' : 'in flight'})`)
    const after = (await readState()).methodCommit
    assert.deepEqual([after.sha256, after.signature, after.previous], ['b'.repeat(64), 'sigB', undefined], 'the committed one is kept, not replaced')
    assert.ok(errors.some((e) => /give the method a new version/.test(e)), errors.join('\n'))
  }
})

test('SP-6: a confirmed method is recorded once in its own key; a lost state then stops the run instead of committing the method again', async () => {
  const chain = await devnet()
  setClock(Date.parse('2026-12-10T12:30:00Z'))
  await run(chain.fetch, chain.env) // the method is sent
  assert.equal(await store().get('track:method'), null)
  const puts = []
  const s = store()
  const put = s.put
  s.put = async (key, ...rest) => {
    puts.push(key)
    return put.call(s, key, ...rest)
  }
  try {
    setClock(Date.parse('2026-12-10T12:35:00Z'))
    await run(chain.fetch, chain.env) // seen confirmed: recorded, once
    assert.deepEqual(puts, ['track:method', 'track:state'])
    const marks = JSON.parse(await store().get('track:method'))
    const state = await readState()
    assert.deepEqual(marks.versions.v1, { sha256: METHOD_SHA256, signature: state.methodCommit.signature, sentAt: state.methodCommit.sentAt, samples: 0, outcomes: 0, markedAt: '2026-12-10T12:35:00.000Z' })
    assert.equal(state.methodMarked, METHOD_SHA256)
    puts.length = 0
    setClock(Date.parse('2026-12-10T12:40:00Z'))
    await run(chain.fetch, chain.env)
    assert.ok(!puts.includes('track:method'), 'written once')

    // The state key reads as missing: no fresh start, no second "outcomes 0" memo, nothing written.
    await store().delete('track:state')
    puts.length = 0
    setClock(Date.parse('2026-12-10T12:45:00Z'))
    const stopped = await run(chain.fetch, chain.env)
    assert.equal(stopped.skipped, 'storage')
    assert.deepEqual(puts, [])
    assert.equal(await store().get('track:state'), null)
    assert.equal(chain.received.filter((tx) => tx.memo?.includes(' method ')).length, 1)
  } finally {
    s.put = put
  }
})

test('SP-6: a state that lost its confirmed method commitment takes it back from the marker instead of sending another', async () => {
  const chain = await devnet()
  const state = emptyTrackState()
  state.startedAt = '2026-12-10T00:00:00.000Z'
  state.methodCommit = { sha256: METHOD_SHA256, version: 'v1', frozenAt: 'x', signature: null, sentAt: null, confirmed: false, tries: 0, retryAt: null, samples: null, outcomes: null }
  await putState(state)
  await store().put('track:method', JSON.stringify({ v: 1, versions: { v1: { sha256: METHOD_SHA256, signature: 'sigM', sentAt: '2026-12-09T18:00:39.029Z', samples: 1, outcomes: 0, markedAt: '2026-12-09T18:05:00.000Z' } } }))
  setClock(Date.parse('2026-12-10T12:30:00Z'))
  await run(chain.fetch, chain.env)
  assert.equal(chain.received.length, 0)
  const m = (await readState()).methodCommit
  assert.deepEqual([m.confirmed, m.signature, m.sentAt, m.outcomes], [true, 'sigM', '2026-12-09T18:00:39.029Z', 0])
})

/** A state whose method is committed, with one hour waiting for its commitment. */
async function hourWaiting(H = '2026-12-10T12', commit = {}) {
  const state = emptyTrackState()
  state.startedAt = `${H}:00:00.000Z`
  state.methodCommit = { sha256: METHOD_SHA256, version: 'v1', frozenAt: 'x', signature: 'm', sentAt: '2026-12-10T00:00:00.000Z', confirmed: true, tries: 0, retryAt: null, samples: 0, outcomes: 0 }
  state.methodMarked = METHOD_SHA256
  const samples = [hourSample(H, 5)]
  state.cohorts.push({ hour: H, n: 1, done24: false, done72: false, rows: samples.map(rowOf), commit: { sha256: 'e'.repeat(64), signature: null, sentAt: null, confirmed: false, tries: 0, retryAt: null, missed: false, method: 'v1', ...commit } })
  await store().put(`track:c:${H}`, JSON.stringify({ v: 1, method: 'v1', hour: H, samples }))
  await putState(state)
  return samples
}

test('a cron that reached the tracker late includes watchdog time in the signing deadline', async () => {
  const chain = await devnet()
  await hourWaiting()
  const start = Date.parse('2026-12-10T13:04:00Z')
  setClock(start)
  const report = await runTrackRecord(createCtx(chain.env, chain.fetch), { scheduledTime: start - 4 * MIN })
  assert.equal(report.committed, null)
  assert.equal(chain.hourMemos().length, 0)
  assert.equal((await readState()).cohorts[0].commit.signature, null)
})

test('SP-1: a round that reaches its sign step more than 3 minutes after it started leaves the send to the next run', async () => {
  const chain = await devnet()
  await hourWaiting()
  const start = Date.parse('2026-12-10T13:01:00Z')
  setClock(start)
  // The round's CoinGecko reads are slow: the clock moves on while they run.
  const slow = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    if (/coingecko\.com$|geckoterminal\.com$/.test(url.host)) setClock(Date.now() + 2 * MIN)
    return chain.fetch(input, init)
  }
  const slowRun = await run(slow, chain.env)
  assert.equal(slowRun.committed, null)
  assert.equal(chain.received.length, 0)
  const waiting = (await readState()).cohorts[0].commit
  assert.deepEqual([waiting.signature, waiting.missed, waiting.tries], [null, false, 0], 'nothing signed, nothing marked: just later')
  setClock(start + 10 * MIN)
  assert.equal((await run(chain.fetch, chain.env)).committed, '2026-12-10T12')
})

test('SP-3: a status answer without its list of statuses leaves every transaction waiting', async () => {
  const chain = await devnet()
  await hourWaiting()
  chain.lose = true
  setClock(Date.parse('2026-12-10T13:01:00Z'))
  await run(chain.fetch, chain.env)
  const sig = (await readState()).cohorts[0].commit.signature
  assert.ok(sig)
  chain.statusEmpty = true
  for (let i = 1; i <= 4; i++) {
    setClock(Date.parse('2026-12-10T13:01:00Z') + i * 5 * MIN)
    await run(chain.fetch, chain.env)
    const c = (await readState()).cohorts[0].commit
    assert.deepEqual([c.signature, c.unseen, c.tries, c.confirmed], [sig, undefined, 0, false], `run ${i}: unknown, not "not found"`)
  }
  chain.statusEmpty = false
  setClock(Date.parse('2026-12-10T13:30:00Z'))
  assert.equal((await run(chain.fetch, chain.env)).confirmed, 1)
  assert.equal(chain.hourMemos().length, 1)
})

test('SP-4: a commitment is flagged sending, with no explorer link (the card says sending), until it is seen confirmed', async () => {
  const chain = await devnet()
  await hourWaiting()
  setClock(Date.parse('2026-12-10T13:01:00Z'))
  assert.equal((await run(chain.fetch, chain.env)).committed, '2026-12-10T12')
  resetMemoForTests()
  let index = await trackCommitments(createCtx(chain.env, chain.fetch))
  assert.deepEqual([index.items[0].status, index.items[0].sending, index.items[0].explorerUrl, index.sent], ['sent', true, null, 1])
  assert.equal(index.items[0].signature, chain.hourMemos()[0].signature)
  setClock(Date.parse('2026-12-10T13:06:00Z'))
  assert.equal((await run(chain.fetch, chain.env)).confirmed, 1)
  resetMemoForTests()
  index = await trackCommitments(createCtx(chain.env, chain.fetch))
  assert.equal(index.items[0].status, 'confirmed')
  assert.equal(index.items[0].sending, undefined)
  assert.equal(index.items[0].explorerUrl, `https://explorer.solana.com/tx/${chain.hourMemos()[0].signature}?cluster=devnet`)

  // The method's commitment likewise.
  resetAll()
  resetTrackCachesForTests()
  const chain2 = await devnet()
  setClock(Date.parse('2026-12-10T12:30:00Z'))
  await run(chain2.fetch, chain2.env)
  const report = await buildTrackReportUncached(createCtx(chain2.env, chain2.fetch))
  assert.deepEqual([report.methodCommitment.status, report.methodCommitment.sending, report.methodCommitment.explorerUrl], ['sent', true, null])
  assert.equal(trackCardOf(report).method.status, 'sending')
  assert.match(trackRecordPage(report), /Method commitment/, 'the page renders it (as not yet linked)')
})

test('SP-5: an hour whose deadline passes during the round is not signed at its end: it is missed', async () => {
  const chain = await devnet()
  await hourWaiting()
  // The round starts a second before the hour's first outcome read is due and takes a few seconds.
  const deadline = Date.parse('2026-12-10T13:00:00Z') + 24 * HOUR
  setClock(deadline - 1000)
  const slow = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    if (/coingecko\.com$|geckoterminal\.com$/.test(url.host)) setClock(Date.now() + 2000)
    return chain.fetch(input, init)
  }
  const round = await run(slow, chain.env)
  assert.equal(round.committed, null)
  assert.equal(chain.received.length, 0, 'never signed once the outcomes may be read')
  assert.equal((await readState()).cohorts[0].commit.missed, true)

  // The same when only the blockhash call is slow: checked again just before signing, with a minute to spare.
  resetAll()
  resetTrackCachesForTests()
  const chain2 = await devnet()
  await hourWaiting()
  setClock(deadline - 2 * MIN)
  const slowHash = async (input, init) => {
    if (typeof init?.body === 'string' && init.body.includes('getLatestBlockhash')) setClock(deadline - 30_000)
    return chain2.fetch(input, init)
  }
  await run(slowHash, chain2.env)
  assert.equal(chain2.received.length, 0)
  assert.equal((await readState()).cohorts[0].commit.missed, true)
})

test('SP-7: an unresolved transaction gets a last status call before its hour is archived and called missed', async () => {
  const chain = await devnet()
  const H = '2026-12-10T12'
  const { cohort } = finishedCohort(H)
  const sig = encodeBase58(new Uint8Array(64).fill(44))
  cohort.commit = { ...cohort.commit, signature: sig, confirmed: false, sending: true, sentAt: '2026-12-10T13:01:00.000Z' }
  const state = emptyTrackState()
  state.startedAt = '2026-12-10T12:00:00.000Z'
  state.methodCommit = { sha256: METHOD_SHA256, version: 'v1', frozenAt: 'x', signature: 'm', sentAt: '2026-12-10T00:00:00.000Z', confirmed: true, tries: 0, retryAt: null, samples: 0, outcomes: 0 }
  state.methodMarked = METHOD_SHA256
  state.cohorts.push(cohort)
  await putState(state)
  chain.landed.add(sig)
  chain.statusDown = true
  setClock(Date.parse('2026-12-13T14:00:00Z'))
  assert.equal((await run(chain.fetch, chain.env)).archived, 0, 'devnet could not be asked: the hour waits')
  assert.equal((await readState()).cohorts[0].commit.missed, false)
  chain.statusDown = false
  setClock(Date.parse('2026-12-13T14:05:00Z'))
  const done = await run(chain.fetch, chain.env)
  assert.deepEqual([done.confirmed, done.archived], [1, 1])
  const commit = JSON.parse(await store().get('track:d:2026-12-10')).commits[H]
  assert.deepEqual([commit.confirmed, commit.missed], [true, false], 'archived as confirmed, not missed')

  // Devnet unreachable for longer than the hour's outcome reads may take: archived anyway, as missed.
  resetAll()
  resetTrackCachesForTests()
  await putState(state)
  chain.statusDown = true
  setClock(Date.parse('2026-12-13T13:00:00Z') + 6 * HOUR)
  assert.equal((await run(chain.fetch, chain.env)).archived, 1)
  assert.equal(JSON.parse(await store().get('track:d:2026-12-10')).commits[H].missed, true)
})

/** The Brier sums as the report has always added them: rows in the order of the days, their hours, then the live hours. */
async function referenceBrier() {
  const state = await readState()
  const hours = new Map()
  for (const d of state.days) {
    const record = JSON.parse(await store().get(`track:d:${d.day}`))
    for (const hour of Object.keys(d.hours)) if (Array.isArray(record.hours[hour])) hours.set(hour, record.hours[hour])
  }
  for (const c of state.cohorts) hours.set(c.hour, c.rows)
  if (state.open?.samples.length) hours.set(state.open.hour, state.open.samples.map(rowOf))
  const out = {}
  for (const [h, horizon] of [['h24', 24], ['h72', 72]]) {
    let sum = 0
    let n = 0
    let nc = 0
    for (const row of [...hours.values()].flat()) {
      const v = viewOf(row)
      const cls = classifyOutcome(v, horizon)
      if (!['DANGER', 'CAUTION', 'SAFE'].includes(v.verdict) || typeof v.score !== 'number' || (cls !== 'collapsed' && cls !== 'survived')) continue
      const score = v.score <= 0 ? 0 : v.score >= 100 ? 100 : Math.round(v.score)
      const hit = cls === 'collapsed' ? 1 : 0
      const miss = (100 - score) / 100 - hit
      sum += miss * miss
      n++
      nc += hit
    }
    const brier = sum / n
    const base = nc / n
    out[h] = { brier: Math.round(brier * 1e4) / 1e4, skill: base * (1 - base) > 0 ? Math.round((1 - brier / (base * (1 - base))) * 1e3) / 1e3 : null }
  }
  return out
}

test('F2: the Brier score and skill come out exactly as a row-by-row float sum in the report order gives them', async () => {
  for (const [days, perHour, seed] of [[4, 2, 1], [5, 3, 2], [6, 5, 3], [6, 7, 4], [5, 1, 5], [6, 3, 6]]) {
    resetAll()
    resetTrackCachesForTests()
    const { fetchFn } = await syntheticHistory({ days, perHour, seed })
    assert.ok((await readState()).days.length >= 1)
    const expected = await referenceBrier()
    for (const rowsOnly of [false, true]) {
      const report = await buildTrackReportUncached(createCtx(ENV, fetchFn), { rowsOnly })
      for (const h of ['h24', 'h72']) assert.deepEqual({ brier: report.calibration[h].brier, skill: report.calibration[h].skill }, expected[h], `seed ${seed} ${h}`)
    }
  }
})

/** Pinned: the stored aggregate of a fixed day. A change in what it holds needs a new AGG_SCHEMA, or old keys would be misread. */
const AGG_PIN = { schema: 'v1.agg3', sha256: '28eb38d8bace5d998eb68276237608458924762b59cb73e7ec59aeed046210e0' }

test('C-AGG-SCHEMA: the stored aggregate layout cannot change without a new AGG_SCHEMA', async () => {
  await syntheticHistory({ days: 6, perHour: 5, seed: 11 })
  const state = await readState()
  const agg = JSON.parse(await store().get(`track:d:${state.days[0].day}`)).agg
  const { s, ...layout } = agg
  assert.equal(s, AGG_PIN.schema, 'AGG_SCHEMA changed: pin the new layout below')
  assert.equal(sha256(JSON.stringify(layout)), AGG_PIN.sha256, 'the stored aggregate changed without a new AGG_SCHEMA: bump it (keys written with the old layout are then recomputed from their rows) and pin the new hash')
})

test('calibrationFloor and headline caution/lowRisk splits match the $5K+ universe only', async () => {
  const { fetchFn } = await syntheticHistory({ days: 6, perHour: 5, seed: 11 })
  const ctx = createCtx(ENV, fetchFn)
  const report = await buildTrackReportUncached(ctx)
  const floorRow = report.headlineRows.find((r) => r.key === 'floor')
  assert.ok(floorRow)
  for (const h of ['h24', 'h72']) {
    assert.equal(floorRow[h].caution.k + floorRow[h].lowRisk.k, floorRow[h].others.k)
    assert.equal(floorRow[h].caution.n + floorRow[h].lowRisk.n, floorRow[h].others.n)
    assert.ok(report.calibrationFloor[h].n <= report.calibration[h].n)
    assert.ok(report.calibrationFloor[h].n > 0)
  }
  const page = trackRecordPage(report)
  assert.ok(page.includes('<h3>Liquidity $5K or more at the verdict</h3>'))
  assert.ok(page.includes('<h3>All tokens</h3>'))
})
