// Track record: sampling and dedupe, the scan queue inside the cron's budgets, outcome reads, the collapse
// definition, aggregation and the public endpoints. No network: a routable fake CoinGecko and the in-memory KV.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, test } from 'node:test'
import { createCtx } from '../src/ctx.ts'
import { base64ToBytes, decodeWireTransaction, encodeBase58, verifyEd25519 } from '../src/solana.ts'
import { getStore, memoryStoreWritesForTests } from '../src/store.ts'
import {
  BASELINES,
  COMMIT_FIELDS,
  SCORING_THRESHOLDS,
  TRACK_COST,
  TRACK_METHOD,
  canonicalFirstSight,
  canonicalMethod,
  classifyOutcome,
  commitMemo,
  emptyTrackState,
  headlineOf,
  horizonStats,
  meterFetch,
  methodMemo,
  methodSha256,
  priceChangePct,
  rowOf,
  runTrackRecord,
  summarizeTrackRecord,
  trackCardOf,
  viewOf,
  wilson,
} from '../src/trackrecord.ts'
import { LOW_RISK_MIN_AGE_HOURS, scoreRisk } from '../src/scoring.ts'
import { trackRecordPage } from '../src/pages.ts'
import worker, { handleRequest } from '../src/worker.ts'
import { buildXRay } from '../src/xray.ts'
import { TEST_KEY, WSOL, jsonResponse, makeWallet, mockFetch, resetAll } from './helpers.mjs'

const ENV = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'analyst' }
const MIN = 60_000
const HOUR = 3_600_000

// Runs start one minute into an hour, so which hour a sample lands in is easy to follow.
const START = Date.UTC(2026, 11, 10, 12, 1, 0)
const realNow = Date.now
let clock = START
const setClock = (ms) => {
  clock = ms
  Date.now = () => clock
}
const advance = (ms) => setClock(clock + ms)

beforeEach(() => {
  resetAll()
  setClock(START)
})
afterEach(() => {
  Date.now = realNow
})

// ── A small CoinGecko world ──────────────────────────────────────────────────

/** A valid 32-byte address, distinct for every (kind, n). */
function address(kind, n) {
  const bytes = new Uint8Array(32).fill(kind)
  bytes[0] = 1 + (n % 250)
  bytes[1] = 1 + (Math.floor(n / 250) % 250)
  return encodeBase58(bytes)
}

function poolJson(t, now) {
  return {
    id: `solana_${t.pool}`,
    type: 'pool',
    attributes: {
      address: t.pool,
      name: `${t.symbol} / SOL`,
      pool_created_at: new Date(now - t.ageHours * HOUR).toISOString(),
      reserve_in_usd: t.reserve === null ? null : String(t.reserve),
      base_token_price_usd: String(t.radarPrice ?? t.price),
      quote_token_price_usd: '61',
      fdv_usd: String(t.fdv),
      volume_usd: { h24: '20000' },
      price_change_percentage: { m5: '0', h1: '0', h6: '0', h24: '0' },
      transactions: { h24: { buys: 40, sells: 30, buyers: 30, sellers: 20 } },
      ...(t.locked === undefined ? {} : { locked_liquidity_percentage: t.locked }),
    },
    relationships: {
      base_token: { data: { id: `solana_${t.mint}`, type: 'token' } },
      quote_token: { data: { id: `solana_${WSOL}`, type: 'token' } },
      dex: { data: { id: 'raydium', type: 'dex' } },
    },
  }
}

function poolList(tokens, now) {
  return {
    data: tokens.map((t) => poolJson(t, now)),
    included: [
      ...tokens.map((t) => ({ id: `solana_${t.mint}`, type: 'token', attributes: { address: t.mint, name: t.name, symbol: t.symbol, image_url: null, coingecko_coin_id: null } })),
      { id: `solana_${WSOL}`, type: 'token', attributes: { address: WSOL, name: 'Wrapped SOL', symbol: 'SOL', image_url: null, coingecko_coin_id: 'solana' } },
      { id: 'raydium', type: 'dex', attributes: { name: 'Raydium' } },
    ],
  }
}

function tokenJson(t) {
  return {
    data: {
      id: `solana_${t.mint}`,
      type: 'token',
      attributes: {
        address: t.mint,
        name: t.name,
        symbol: t.symbol,
        decimals: 6,
        image_url: null,
        coingecko_coin_id: null,
        normalized_total_supply: '1000000000',
        price_usd: t.price === null ? null : String(t.price),
        fdv_usd: String(t.fdv),
        total_reserve_in_usd: t.liquidity === null ? null : String(t.liquidity),
        volume_usd: { h24: '20000' },
        market_cap_usd: null,
      },
    },
  }
}

function infoJson(t) {
  return {
    data: {
      id: `solana_${t.mint}`,
      type: 'token',
      attributes: {
        address: t.mint,
        name: t.name,
        symbol: t.symbol,
        decimals: 6,
        image_url: null,
        coingecko_coin_id: null,
        websites: [],
        twitter_handle: null,
        telegram_handle: null,
        discord_url: null,
        gt_score: 40,
        gt_verified: false,
        categories: [],
        holders: { count: 800, distribution_percentage: { top_10: '35', '11_20': '10', '21_40': '10', rest: '45' } },
        mint_authority: 'no',
        freeze_authority: 'no',
        is_honeypot: 'no',
      },
    },
  }
}

const unavailable = () => jsonResponse({ status: { error_code: 503, error_message: 'Service unavailable' } }, 503)
const notFound = () => jsonResponse({ errors: [{ status: '404', title: 'Not Found' }] }, 404)

/**
 * Tokens, the two Radar lists and the batched token read, all under the test's control.
 * `scan: 'down'` makes a token's X-Ray fail (503), `scan: 'ghost'` makes CoinGecko not know it,
 * `gone: true` drops it from batched reads.
 */
function makeWorld({ rpc } = {}) {
  const world = { tokens: new Map(), trending: [], fresh: [], multiDown: false, multi: [] }
  let next = 1
  world.token = (props = {}) => {
    const n = next++
    const t = { mint: address(7, n), pool: address(9, n), symbol: `T${n}`, name: `Token ${n}`, price: 0.01, liquidity: 40_000, reserve: 80_000, fdv: 1_000_000, ageHours: 2, scan: 'ok', gone: false, ...props }
    world.tokens.set(t.mint, t)
    return t
  }
  world.fetch = mockFetch({
    rpc,
    cg: (c) => {
      const path = c.path.replace(/^\/api\/v[23]/, '').replace(/^\/onchain/, '')
      const net = '/networks/solana'
      const now = Date.now()
      if (path === `${net}/trending_pools`) return jsonResponse(poolList(world.trending, now))
      if (path === `${net}/new_pools`) return jsonResponse(poolList(world.fresh, now))
      if (path.startsWith(`${net}/tokens/multi/`)) {
        const mints = path.slice(`${net}/tokens/multi/`.length).split(',')
        world.multi.push(mints)
        if (world.multiDown) return unavailable()
        const rows = mints.map((mint) => world.tokens.get(mint)).filter((t) => t && !t.gone)
        return jsonResponse({ data: rows.map((t) => tokenJson(t).data), included: [] })
      }
      const match = new RegExp(`^${net}/tokens/([^/]+)(/.*)?$`).exec(path)
      const t = match ? world.tokens.get(match[1]) : undefined
      if (t) {
        const rest = match[2] ?? ''
        const core = rest === '' || rest === '/info' || rest === '/pools'
        if (t.scan === 'down' && core) return unavailable()
        if (t.scan === 'ghost' && core) return notFound()
        if (rest === '') return jsonResponse(tokenJson(t))
        if (rest === '/info') return jsonResponse(infoJson(t))
        if (rest === '/pools') return jsonResponse(poolList([t], now))
      }
      // Keeps the X-Ray cheap to run hundreds of times; holders, traders and liquidity events use the defaults.
      if (/^\/networks\/solana\/pools\/[^/]+\/trades$/.test(path)) return jsonResponse({ data: [] })
      return undefined
    },
  })
  return world
}

/** One cron round of the track record, as if the watchdog had already spent `watchdogSpent` subrequests. */
async function cronRun(world, { watchdogSpent = 0, env = ENV } = {}) {
  const meter = meterFetch(world.fetch)
  const ctx = createCtx(env, meter.fetch)
  const report = await runTrackRecord(ctx, { spent: () => watchdogSpent + meter.spent() })
  return { ...report, own: meter.spent() }
}

const store = () => getStore({})
const readState = async () => JSON.parse(await store().get('track:state'))
const readCohort = async (hour) => JSON.parse(await store().get(`track:c:${hour}`))
const get = (path, fetchFn, env = ENV) => handleRequest(new Request(`https://api.test${path}`), env, fetchFn ?? mockFetch())

// ── Sampling and dedupe ──────────────────────────────────────────────────────

test('a Radar read picks a new Trending token and a just-launched one, records first sight, and scans one per run', async () => {
  const world = makeWorld()
  const a = world.token()
  const b = world.token({ ageHours: 0.05 })
  const c = world.token({ ageHours: 0.05 })
  world.trending = [a]
  world.fresh = [b, c]

  const writes = memoryStoreWritesForTests()
  const run = await cronRun(world)
  assert.equal(run.polled, true)
  assert.equal(run.picked, 2)
  assert.equal(run.scanned, 1, 'the Free plan budget leaves room for one X-Ray per run')
  assert.ok(run.own <= 50 - 5, `the run spent ${run.own} subrequests`)
  assert.equal(memoryStoreWritesForTests() - writes, 1, 'one KV write: the state key')

  const state = await readState()
  assert.equal(state.startedAt, new Date(START).toISOString())
  assert.equal(state.queue.length, 1)
  assert.deepEqual(state.counts.firstSeen, { trending: 1, new: 2 })
  assert.deepEqual(state.counts.picked, { trending: 1, new: 1 })
  assert.equal(state.sampled.length, 2 * 8, 'both picks are sampled for good')

  // The Trending pick goes first; its first-sight record is the Radar card as the app showed it.
  const [sample] = state.open.samples
  assert.equal(state.open.hour, '2026-12-10T12')
  assert.equal(sample.mint, a.mint)
  assert.equal(sample.symbol, a.symbol)
  assert.deepEqual(sample.sources, ['trending'])
  assert.equal(sample.seenAt, new Date(START).toISOString())
  assert.equal(sample.radar.pool, a.pool)
  assert.equal(sample.radar.quickRisk, 'warn')
  assert.deepEqual(sample.radar.reasons, ['Under a day old'])
  assert.equal(sample.radar.liquidityUsd, 80_000)
  assert.equal(sample.radar.priceUsd, 0.01)
  assert.equal(sample.radar.fdvUsd, 1_000_000)
  assert.equal(sample.radar.ageHours, 2)

  // The verdict is the real X-Ray's (the same scan, memoised), and outcomes are measured from that scan.
  const xray = await buildXRay(createCtx(ENV, world.fetch), a.mint)
  assert.equal(sample.scan.verdict, xray.risk.verdict)
  assert.equal(sample.scan.score, xray.risk.score)
  assert.equal(sample.scan.incomplete, xray.risk.incomplete)
  assert.equal(sample.scan.at, xray.fetchedAt)
  assert.equal(sample.t0, xray.fetchedAt)
  assert.deepEqual(sample.base, { liquidityUsd: 40_000, priceUsd: 0.01 })
  assert.equal(sample.h24, null)
  assert.equal(sample.h72, null)

  // Next run: the waiting pick is scanned and nothing new is read.
  advance(5 * MIN)
  const second = await cronRun(world)
  assert.equal(second.polled, false)
  assert.equal(second.scanned, 1)
  const after = await readState()
  assert.equal(after.queue.length, 0)
  assert.deepEqual(
    after.open.samples.map((s) => s.sources),
    [['trending'], ['new']],
  )
  // Each sample keeps how long after first sight its verdict came: at once, then one run (5 minutes) later.
  assert.deepEqual(
    after.open.samples.map((s) => s.xrayDelaySec),
    [0, 300],
  )
})

test('a token is sampled once, ever, and a Trending token only the first time it is seen there', async () => {
  const world = makeWorld()
  const trending = [world.token(), world.token(), world.token()]
  world.trending = trending
  await cronRun(world)
  let state = await readState()
  assert.deepEqual(state.counts.firstSeen, { trending: 3, new: 0 })
  assert.deepEqual(state.counts.picked, { trending: 1, new: 0 })
  const picked = state.open.samples[0].mint

  // Same list again: nothing is new, so nothing is picked, and the two passed over never get a second chance.
  advance(5 * MIN)
  let run = await cronRun(world)
  assert.equal(run.polled, true)
  assert.equal(run.picked, 0)
  const d = world.token()
  world.trending = [...trending, d]
  advance(5 * MIN)
  run = await cronRun(world)
  assert.equal(run.picked, 1)
  state = await readState()
  assert.equal(state.open.samples.at(-1).mint, d.mint)

  // The sampled token shows up in Just launched (a new pool): still not picked again, and neither is a token
  // first seen in Trending.
  world.trending = []
  world.fresh = [world.tokens.get(picked), trending.find((t) => t.mint !== picked)]
  advance(5 * MIN)
  run = await cronRun(world)
  assert.equal(run.picked, 0)
  state = await readState()
  const mints = state.open.samples.map((s) => s.mint)
  assert.equal(new Set(mints).size, mints.length, 'no token appears twice')
  assert.equal(state.sampled.length / 8, mints.length + state.queue.length)
})

test('a token in both lists is picked once and keeps both sources; with no Trending candidate, two just-launched are picked', async () => {
  const world = makeWorld()
  const both = world.token()
  world.trending = [both]
  world.fresh = [both]
  await cronRun(world)
  let state = await readState()
  assert.deepEqual(state.open.samples[0].sources, ['trending', 'new'])
  assert.deepEqual(state.counts.firstSeen, { trending: 1, new: 1 })
  assert.deepEqual(state.counts.picked, { trending: 1, new: 1 })

  world.trending = []
  world.fresh = [world.token(), world.token(), world.token()]
  advance(5 * MIN)
  const run = await cronRun(world)
  assert.equal(run.picked, 2)
  state = await readState()
  assert.equal(state.counts.firstSeen.new, 4)
  assert.equal(state.counts.picked.new, 3)

  // The previous read of Just launched is remembered, so the same list read again offers nothing new.
  advance(5 * MIN)
  await cronRun(world)
  advance(5 * MIN)
  const again = await cronRun(world)
  assert.equal(again.polled, true)
  assert.equal(again.picked, 0)
})

// ── The queue inside the cron's budgets ──────────────────────────────────────

test('the watchdog keeps first call on the invocation: no subrequests left, no Radar read and no scan', async () => {
  const world = makeWorld()
  world.trending = [world.token()]
  const busy = await cronRun(world, { watchdogSpent: 10 })
  assert.equal(busy.polled, false)
  assert.equal(busy.scanned, 0)
  assert.equal(world.fetch.cgCalls().length, 0)

  // A light watchdog round (three batched price calls) leaves just enough for a Radar read and one X-Ray.
  const light = await cronRun(world, { watchdogSpent: 9 })
  assert.equal(light.polled, true)
  assert.equal(light.scanned, 1)
  assert.ok(9 + light.own <= 50, `invocation total ${9 + light.own}`)
})

test('an X-Ray stays within the subrequest estimate the budget reserves for it', async () => {
  const world = makeWorld()
  const t = world.token()
  const meter = meterFetch(world.fetch)
  const xray = await buildXRay({ ...createCtx(ENV, meter.fetch), sourceTimeoutMs: 8000 }, t.mint)
  assert.ok(xray)
  assert.ok(meter.spent() <= TRACK_COST.xray, `an X-Ray spent ${meter.spent()}`)
  assert.ok(meter.spent() >= 8 * TRACK_COST.cgCall, 'every CoinGecko call is counted with its edge-cache read and write')
})

test('with a paid-plan allowance one run scans both picks; TRACK_RECORD=off stops sampling', async () => {
  const world = makeWorld()
  world.trending = [world.token()]
  world.fresh = [world.token()]
  const run = await cronRun(world, { env: { ...ENV, TRACK_RECORD_SUBREQUESTS: '1000' } })
  assert.equal(run.picked, 2)
  assert.equal(run.scanned, 2)

  resetAll()
  const off = makeWorld()
  off.trending = [off.token()]
  const skipped = await cronRun(off, { env: { ...ENV, TRACK_RECORD: 'off' } })
  assert.equal(skipped.skipped, 'disabled')
  assert.equal(off.fetch.calls.length, 0)
  assert.equal(await store().get('track:state'), null)
})

test('a failing scan is retried behind the next pick, then kept without a verdict after 20 minutes', async () => {
  const world = makeWorld()
  const down = world.token({ scan: 'down' })
  const ok = world.token()
  world.trending = [down]
  world.fresh = [ok]
  const first = await cronRun(world)
  assert.equal(first.picked, 2)
  assert.equal(first.scanned, 0, 'CoinGecko failed: no verdict recorded yet')
  let state = await readState()
  assert.deepEqual(
    state.queue.map((item) => item.mint),
    [ok.mint, down.mint],
    'the failed pick waits behind the next one',
  )

  advance(5 * MIN)
  assert.equal((await cronRun(world)).scanned, 1)
  for (const minutes of [10, 15, 20]) {
    setClock(START + minutes * MIN)
    const retry = await cronRun(world)
    assert.equal(retry.scanned, 0)
    assert.equal(retry.expired, 0)
  }
  setClock(START + 25 * MIN)
  const late = await cronRun(world)
  assert.equal(late.expired, 1)
  state = await readState()
  assert.equal(state.queue.length, 0)
  const kept = state.open.samples.find((s) => s.mint === down.mint)
  assert.equal(kept.scan, null)
  assert.equal(kept.scanError, 'failed')
  assert.equal(kept.t0, kept.seenAt, 'without a verdict, outcomes are measured from first sight')
  assert.deepEqual(kept.base, { liquidityUsd: null, priceUsd: 0.01 })
  assert.equal(state.counts.failedScans, 4)

  // A token CoinGecko does not know is kept too, without a verdict.
  const ghost = world.token({ scan: 'ghost' })
  world.trending = [ghost]
  world.fresh = []
  advance(5 * MIN)
  await cronRun(world)
  state = await readState()
  assert.equal(state.open.samples.find((s) => s.mint === ghost.mint).scanError, 'not_found')
})

test('a pick no scan could run for within 20 minutes is kept as "no request budget", and passed-over tokens are counted', async () => {
  const world = makeWorld()
  world.trending = [world.token()]
  world.fresh = [world.token({ ageHours: 0.05 }), world.token({ ageHours: 0.05 })]
  await cronRun(world)
  world.trending = []
  world.fresh = []
  for (const minutes of [5, 10, 15, 20]) {
    setClock(START + minutes * MIN)
    assert.equal((await cronRun(world, { watchdogSpent: 20 })).scanned, 0, 'the watchdog left too little for an X-Ray')
  }
  setClock(START + 25 * MIN)
  assert.equal((await cronRun(world, { watchdogSpent: 20 })).expired, 1)
  const state = await readState()
  const kept = state.open.samples[1]
  assert.equal(kept.scan, null)
  assert.equal(kept.scanError, 'no_budget', 'never scanned at all, unlike a scan that failed')
  assert.equal(kept.xrayDelaySec, null)
  assert.equal(rowOf(kept)[0][3], '4')

  const report = await (await get('/v1/track-record')).json()
  assert.deepEqual(report.sampling.withoutVerdictReasons, { notFound: 0, scansFailed: 0, noBudget: 1 })
  assert.deepEqual(report.sampling.notPicked, { trending: 0, new: 1 }, 'two new to Just launched, one picked')
  assert.deepEqual(report.sampling.xrayDelaySec, { n: 1, median: 0, p90: 0, max: 0 })
})

// ── Cohorts and outcomes ─────────────────────────────────────────────────────

/** Two tokens sampled at 12:01 and 12:06, their hour written out at 13:01. */
async function sampledHour(world, env = ENV, { beforeFlush } = {}) {
  const a = world.token()
  const c = world.token()
  world.trending = [a]
  world.fresh = [c]
  await cronRun(world, { env })
  advance(5 * MIN)
  await cronRun(world, { env })
  world.trending = []
  world.fresh = []
  beforeFlush?.()
  setClock(START + HOUR)
  const writes = memoryStoreWritesForTests()
  const flush = await cronRun(world, { env })
  return { a, c, flush, flushWrites: memoryStoreWritesForTests() - writes }
}

test("an hour's samples get their own record when the hour ends", async () => {
  const world = makeWorld()
  const { a, c, flush, flushWrites } = await sampledHour(world)
  assert.equal(flush.flushed, '2026-12-10T12')
  assert.equal(flushWrites, 2, 'the cohort record and the state')
  const cohort = await readCohort('2026-12-10T12')
  assert.deepEqual(
    cohort.samples.map((s) => s.mint),
    [a.mint, c.mint],
  )
  const state = await readState()
  assert.equal(state.open, null)
  assert.equal(state.cohorts.length, 1)
  const [live] = state.cohorts
  assert.deepEqual({ ...live, rows: live.rows.length, commit: undefined }, { hour: '2026-12-10T12', n: 2, done24: false, done72: false, rows: 2, commit: undefined })
  // The report counts compact rows: verdict, quick check, list, flags and both reads (pending), then the figures.
  assert.match(live.rows[0][0], /^[SCDU]wt[01]--$/)
  assert.match(live.rows[1][0], /^[SCDU][owh]n[01]--$/)
  const first = cohort.samples[0]
  assert.deepEqual(
    live.rows[0].slice(1),
    [40_000, 0.01, null, null, null, null, 80_000, 0, first.scan.score, 1_000_000, 40, 0, 35, null],
    'then pool liquidity at first sight, the X-Ray delay, score, FDV, GT Score, authorities, top-10 share and locked share',
  )
  assert.deepEqual(
    [first.scan.gtScore, first.scan.mintAuthority, first.scan.freezeAuthority, first.scan.top10Pct, first.scan.lpLockedPct],
    [40, false, false, 35, null],
    'stored from the same X-Ray; the pool reports no locked share',
  )
  const view = viewOf(live.rows[0])
  assert.deepEqual(
    [view.score, view.fdvUsd, view.gtScore, view.mintAuthority, view.freezeAuthority, view.top10Pct, view.lpLockedPct],
    [first.scan.score, 1_000_000, 40, false, false, 35, null],
  )
  assert.deepEqual(
    state.recent.map((r) => [r.mint, r.hour, r.i]),
    [
      [c.mint, '2026-12-10T12', 1],
      [a.mint, '2026-12-10T12', 0],
    ],
    'newest first, with where each row is',
  )
})

test('if the clock goes back into an hour already written, its earlier samples are kept', async () => {
  const world = makeWorld()
  const { a, c } = await sampledHour(world)
  // As if a run's clock had gone back into 12:00: a sample lands in the hour that was already written.
  const state = await readState()
  const extra = { ...(await readCohort('2026-12-10T12')).samples[0], mint: address(5, 1), symbol: 'LATE' }
  state.open = { hour: '2026-12-10T12', samples: [extra] }
  await store().put('track:state', JSON.stringify(state))
  setClock(START + HOUR + 10 * MIN)
  const run = await cronRun(world)
  assert.equal(run.flushed, '2026-12-10T12')
  assert.deepEqual(
    (await readCohort('2026-12-10T12')).samples.map((s) => s.mint),
    [a.mint, c.mint, extra.mint],
  )
  const after = await readState()
  assert.equal(after.cohorts.length, 1)
  assert.equal(after.cohorts[0].n, 3)
  assert.equal(after.cohorts[0].rows.length, 3)
})

test('outcomes: one batched read per cohort 24 h and 72 h after the verdict, raw figures kept', async () => {
  const world = makeWorld()
  const { a, c } = await sampledHour(world)

  // Nothing is due before 24 h have passed since the end of the hour.
  setClock(START + 24 * HOUR - 2 * MIN)
  assert.equal((await cronRun(world)).outcomeCalls, 0)

  // 24 h: a lost 95% of its price, c is unchanged.
  a.price = 0.0005
  setClock(START + 25 * HOUR)
  const day = await cronRun(world)
  assert.equal(day.outcomeCalls, 1)
  assert.equal(day.outcomes, 2)
  assert.deepEqual([...world.multi.at(-1)].sort(), [a.mint, c.mint].sort())
  let cohort = await readCohort('2026-12-10T12')
  const [sa, sc] = cohort.samples
  assert.equal(sa.h24.read, 'ok')
  assert.equal(sa.h24.priceUsd, 0.0005)
  assert.equal(sa.h24.liquidityUsd, 40_000)
  assert.equal(sa.h24.at, new Date(START + 25 * HOUR).toISOString())
  assert.equal(classifyOutcome(sa, 24), 'collapsed')
  assert.equal(priceChangePct(sa, 24), -95)
  assert.equal(classifyOutcome(sc, 24), 'survived')
  assert.equal(sa.h72, null)
  let state = await readState()
  assert.deepEqual(
    { ...state.cohorts[0], rows: undefined, commit: undefined },
    { hour: '2026-12-10T12', n: 2, done24: true, done72: false, rows: undefined, commit: undefined },
  )
  // The state's rows carry the same figures as the stored record.
  assert.equal(state.cohorts[0].rows[0][0].slice(4), 'o-')
  assert.deepEqual(state.cohorts[0].rows[0].slice(3, 7), [40_000, 0.0005, null, null])

  // Done horizons cost nothing on later runs.
  advance(5 * MIN)
  assert.equal((await cronRun(world)).outcomeCalls, 0)

  // 72 h: c is no longer returned by CoinGecko. With both horizons in, the hour's rows move to their day key.
  c.gone = true
  setClock(START + 73 * HOUR)
  const writes = memoryStoreWritesForTests()
  const third = await cronRun(world)
  assert.equal(third.outcomeCalls, 1)
  assert.equal(third.archived, 1)
  assert.equal(memoryStoreWritesForTests() - writes, 3, 'the hour record, the day key and the state')
  cohort = await readCohort('2026-12-10T12')
  assert.equal(cohort.samples[1].h72.read, 'missing')
  assert.equal(classifyOutcome(cohort.samples[1], 72), 'collapsed')
  assert.equal(priceChangePct(cohort.samples[1], 72), -100)
  assert.equal(classifyOutcome(cohort.samples[0], 72), 'collapsed')
  state = await readState()
  assert.deepEqual(state.cohorts, [])
  // Each write of a day key gets a new rev, which lets an isolate reuse the day it already parsed.
  assert.deepEqual(state.days.map(({ rev: _rev, ...d }) => d), [{ day: '2026-12-10', hours: { '2026-12-10T12': 2 } }])
  assert.equal(typeof state.days[0].rev, 'string')
  const dayRecord = JSON.parse(await store().get('track:d:2026-12-10'))
  assert.deepEqual(dayRecord.hours['2026-12-10T12'], cohort.samples.map(rowOf))

  // The report still counts the hour, from its day key.
  const report = await (await get('/v1/track-record')).json()
  assert.equal(report.overall.n, 2)
  assert.equal(report.overall.h72.collapsed, 2)
  assert.deepEqual(report.integrity, { storedDays: 1, unreadableDays: [], samplesNotShown: 0 })
})

test('an outcome read that keeps failing is retried, then recorded as unknown after 6 hours', async () => {
  const world = makeWorld()
  await sampledHour(world)
  world.multiDown = true
  setClock(START + 25 * HOUR)
  assert.equal((await cronRun(world)).outcomeCalls, 1)
  let cohort = await readCohort('2026-12-10T12')
  assert.equal(cohort.samples[0].h24, null, 'a failed read is not an outcome')
  advance(5 * MIN)
  assert.equal((await cronRun(world)).outcomeCalls, 1, 'tried again next run')

  setClock(START + 31 * HOUR)
  await cronRun(world)
  cohort = await readCohort('2026-12-10T12')
  assert.equal(cohort.samples[0].h24.read, 'failed')
  assert.equal(classifyOutcome(cohort.samples[0], 24), 'unknown')
  const state = await readState()
  assert.equal(state.cohorts[0].done24, true)
  assert.equal(state.cohorts[0].rows[0][0][4], 'f')
  assert.deepEqual(state.cohorts[0].rows[0].slice(3, 5), [null, null])
})

// ── The collapse definition ──────────────────────────────────────────────────

const outcome = (priceUsd, liquidityUsd = 10_000, read = 'ok') => ({ at: '2026-12-11T12:00:00.000Z', read, liquidityUsd, priceUsd, fdvUsd: null, volume24hUsd: null })
const withBase = (base, h24) => ({ base, h24, h72: null })

test('collapsed: liquidity or price down 90% or more, no price any more, or no longer returned', () => {
  const base = { liquidityUsd: 10_000, priceUsd: 1 }
  assert.equal(classifyOutcome(withBase(base, null), 24), 'pending')
  assert.equal(classifyOutcome(withBase(base, outcome(1, 1_000)), 24), 'collapsed', 'liquidity at exactly 10%')
  assert.equal(classifyOutcome(withBase(base, outcome(1, 1_001)), 24), 'survived', 'liquidity down 89.99%')
  assert.equal(classifyOutcome(withBase(base, outcome(1, 0)), 24), 'collapsed', 'no liquidity left')
  assert.equal(classifyOutcome(withBase(base, outcome(0.1)), 24), 'collapsed', 'price at exactly 10%')
  assert.equal(classifyOutcome(withBase(base, outcome(0.1001)), 24), 'survived')
  assert.equal(classifyOutcome(withBase(base, outcome(null)), 24), 'collapsed', 'no longer priced')
  assert.equal(classifyOutcome(withBase(base, outcome(null, null, 'missing')), 24), 'collapsed', 'no longer returned')
  assert.equal(classifyOutcome(withBase(base, outcome(null, null, 'failed')), 24), 'unknown', 'never read')
  assert.equal(classifyOutcome(withBase(base, outcome(3, 50_000)), 24), 'survived')

  // Only the figures that existed at the verdict are compared.
  assert.equal(classifyOutcome(withBase({ liquidityUsd: null, priceUsd: 1 }, outcome(0.5, null)), 24), 'survived')
  assert.equal(classifyOutcome(withBase({ liquidityUsd: 10_000, priceUsd: null }, outcome(null, 500)), 24), 'collapsed')
  assert.equal(classifyOutcome(withBase({ liquidityUsd: 10_000, priceUsd: null }, outcome(5, null)), 24), 'unknown')
  assert.equal(classifyOutcome(withBase({ liquidityUsd: null, priceUsd: null }, outcome(5)), 24), 'unknown')
  assert.equal(classifyOutcome(withBase({ liquidityUsd: 0, priceUsd: null }, outcome(5, 0)), 24), 'unknown')

  // A token CoinGecko had no record of at first sight has not collapsed by being absent later.
  const ghost = { ...withBase({ liquidityUsd: null, priceUsd: 1 }, outcome(null, null, 'missing')), scanError: 'not_found' }
  assert.equal(classifyOutcome(ghost, 24), 'unknown')
  assert.equal(priceChangePct(ghost, 24), null)
  assert.equal(classifyOutcome({ ...ghost, scanError: 'failed' }, 24), 'collapsed', 'a scan that failed is not evidence CoinGecko did not know it')

  assert.equal(priceChangePct(withBase(base, outcome(1.5)), 24), 50)
  assert.equal(priceChangePct(withBase(base, outcome(null, null, 'missing')), 24), -100)
  assert.equal(priceChangePct(withBase(base, outcome(null, null, 'failed')), 24), null)
  assert.equal(priceChangePct(withBase({ liquidityUsd: 1, priceUsd: null }, outcome(1)), 24), null)
  assert.equal(TRACK_METHOD.collapse.liquidityDropPct, 90)
  assert.equal(TRACK_METHOD.collapse.priceDropPct, 90)
})

// ── Aggregation ──────────────────────────────────────────────────────────────

let serial = 0
function sample({
  verdict = 'DANGER',
  quick = 'high',
  sources = ['new'],
  base = { liquidityUsd: 10_000, priceUsd: 1 },
  h24 = null,
  h72 = null,
  incomplete = false,
  radarLiquidity = 20_000,
  scanError = 'failed',
  delaySec = 0,
  score = 40,
  fdv = null,
  gt = null,
  mintAuth = null,
  freezeAuth = null,
} = {}) {
  const seenAt = new Date(START + serial++ * MIN).toISOString()
  const t0 = verdict === 'NONE' ? seenAt : new Date(Date.parse(seenAt) + delaySec * 1000).toISOString()
  return {
    mint: address(3, serial),
    symbol: `S${serial}`,
    name: `Sample ${serial}`,
    sources,
    seenAt,
    radar: { pool: address(4, serial), dex: 'Raydium', quickRisk: quick, reasons: [], liquidityUsd: radarLiquidity, priceUsd: 1, fdvUsd: null, ageHours: 1, volume24hUsd: null },
    scan:
      verdict === 'NONE'
        ? null
        : {
            at: t0,
            verdict,
            score,
            incomplete,
            gaps: [],
            critical: [],
            stale: false,
            listed: false,
            liquidityUsd: base.liquidityUsd,
            poolReserveUsd: null,
            priceUsd: base.priceUsd,
            fdvUsd: fdv,
            gtScore: gt,
            mintAuthority: mintAuth,
            freezeAuthority: freezeAuth,
            top10Pct: null,
            lpLockedPct: null,
          },
    scanError: verdict === 'NONE' ? scanError : null,
    xrayDelaySec: verdict === 'NONE' ? null : delaySec,
    t0,
    base,
    h24,
    h72,
  }
}

test('aggregates count every sample: n, pending, collapse rate with its interval, median price change', () => {
  const samples = [
    sample({ verdict: 'DANGER', h24: outcome(0.01), h72: outcome(0.01) }),
    sample({ verdict: 'DANGER', h24: outcome(null, null, 'missing'), h72: outcome(null, null, 'missing') }),
    sample({ verdict: 'DANGER', h24: outcome(0.5), h72: null }),
    sample({ verdict: 'DANGER', quick: 'warn', h24: null }),
    sample({ verdict: 'SAFE', quick: 'ok', sources: ['trending'], h24: outcome(1.2), h72: outcome(1.1) }),
    sample({ verdict: 'SAFE', quick: 'ok', sources: ['trending'], h24: outcome(0.05), h72: outcome(0.04) }),
    sample({ verdict: 'CAUTION', quick: 'warn', sources: ['trending', 'new'], incomplete: true, h24: outcome(null, null, 'failed') }),
    sample({ verdict: 'NONE', quick: 'high', base: { liquidityUsd: null, priceUsd: 1 }, h24: outcome(0.02) }),
  ]
  const state = { ...emptyTrackState(), startedAt: new Date(START).toISOString(), counts: { ...emptyTrackState().counts, polls: 4 } }
  const report = summarizeTrackRecord(state, samples, START + 80 * HOUR)

  // The stored rows the report reads classify exactly like the full samples they come from.
  for (const s of samples) {
    for (const h of [24, 72]) {
      assert.equal(classifyOutcome(viewOf(rowOf(s)), h), classifyOutcome(s, h))
      assert.equal(priceChangePct(viewOf(rowOf(s)), h), priceChangePct(s, h))
    }
  }

  const high = report.byVerdict.find((b) => b.key === 'DANGER')
  assert.equal(high.label, 'High risk')
  assert.equal(high.n, 4)
  assert.deepEqual(
    { pending: high.h24.pending, measured: high.h24.measured, collapsed: high.h24.collapsed, survived: high.h24.survived, unknown: high.h24.unknown },
    { pending: 1, measured: 3, collapsed: 2, survived: 1, unknown: 0 },
  )
  assert.equal(high.h24.collapsedPct, 66.7)
  assert.deepEqual(high.h24.ci95, wilson(2, 3))
  assert.equal(high.h24.medianPriceChangePct, -99, 'median of -99%, -100% and -50%')
  assert.equal(high.h72.pending, 2)
  assert.equal(high.h72.collapsed, 2)

  const low = report.byVerdict.find((b) => b.key === 'SAFE')
  assert.equal(low.n, 2)
  assert.equal(low.h24.collapsed, 1)
  assert.equal(low.h24.collapsedPct, 50)
  assert.equal(low.h24.medianPriceChangePct, -37.5)

  const caution = report.byVerdict.find((b) => b.key === 'CAUTION')
  assert.equal(caution.incomplete, 1)
  assert.equal(caution.h24.unknown, 1)
  assert.equal(caution.h24.measured, 0)
  assert.equal(caution.h24.collapsedPct, null)

  const none = report.byVerdict.find((b) => b.key === 'NONE')
  assert.equal(none.n, 1, 'a token without a verdict is still counted')
  assert.equal(none.h24.collapsed, 1)
  assert.equal(report.byVerdict.find((b) => b.key === 'UNKNOWN').n, 0, 'empty groups are shown, not hidden')

  assert.equal(report.overall.n, samples.length)
  assert.equal(report.byQuickRisk.reduce((sum, b) => sum + b.n, 0), samples.length)
  assert.equal(report.bySource.find((b) => b.key === 'trending').n, 3)
  assert.equal(report.bySource.find((b) => b.key === 'new').n, 6)
  assert.equal(report.sampling.sampled, 8)
  assert.equal(report.sampling.withoutVerdict, 1)
  assert.equal(
    report.headline,
    null,
    'fewer than 30 measured tokens in each arm: no headline sentence (the rule is tested on its own below)',
  )
  assert.equal(report.collectionStartedAt, new Date(START).toISOString())
  assert.equal(report.recent.length, 8)
  assert.equal(report.recent[0].verdict, 'NONE', 'newest first')

  assert.deepEqual(wilson(5, 10), [23.7, 76.3])
  assert.deepEqual(wilson(0, 10), [0, 27.8])
  assert.equal(horizonStats([], 24).collapsedPct, null)
})

test('every table has its base rate and each group its lift over it; recall; the verdicts within each liquidity band', () => {
  const samples = [
    // Under $10K at first sight: High risk 3 of 4 collapsed, Low risk 0 of 2.
    ...[0.01, 0.01, 0.01, 1].map((p) => sample({ verdict: 'DANGER', radarLiquidity: 5_000, h24: outcome(p), delaySec: 60 })),
    ...[1, 1].map((p) => sample({ verdict: 'SAFE', quick: 'ok', radarLiquidity: 9_999, h24: outcome(p), delaySec: 120 })),
    // $10K and up: High risk 1 of 2, Low risk 0 of 3.
    ...[0.01, 1].map((p) => sample({ verdict: 'DANGER', radarLiquidity: 10_000, h24: outcome(p), delaySec: 300 })),
    ...[1, 1, 1].map((p) => sample({ verdict: 'SAFE', quick: 'ok', radarLiquidity: 50_000, h24: outcome(p), delaySec: 600 })),
    // No pool liquidity on the Radar card and no verdict: one for lack of budget (collapsed), one unknown to CoinGecko (pending).
    sample({ verdict: 'NONE', radarLiquidity: null, scanError: 'no_budget', base: { liquidityUsd: null, priceUsd: 1 }, h24: outcome(0.01) }),
    sample({ verdict: 'NONE', radarLiquidity: null, scanError: 'not_found', base: { liquidityUsd: null, priceUsd: 1 } }),
  ]
  const counts = { ...emptyTrackState().counts, firstSeen: { trending: 10, new: 30 }, picked: { trending: 3, new: 9 } }
  const report = summarizeTrackRecord({ ...emptyTrackState(), counts }, samples, START + 30 * HOUR)
  const at = (list, key) => list.find((b) => b.key === key)

  // The base rate: 5 of the 12 tokens measured at 24 h collapsed.
  assert.equal(report.overall.n, 13)
  assert.equal(report.overall.h24.collapsedPct, 41.7)
  assert.equal(report.overall.h24.lift, 1)
  assert.equal(at(report.byVerdict, 'DANGER').h24.lift, 1.6, '4 of 6 against 5 of 12')
  assert.equal(at(report.byVerdict, 'SAFE').h24.lift, 0)
  assert.equal(at(report.byVerdict, 'NONE').h24.lift, 2.4)
  assert.equal(at(report.byVerdict, 'CAUTION').h24.lift, null, 'nothing measured, no lift')
  assert.equal(at(report.byQuickRisk, 'high').h24.lift, 1.71)
  assert.equal(at(report.bySource, 'new').h24.lift, 1)
  assert.equal(report.overall.h72.lift, null, 'no outcome at 72 h yet')
  assert.equal(
    report.headline,
    null,
    'fewer than 30 measured tokens in each arm',
  )
  assert.deepEqual(
    report.headlineRows.map((r) => [r.key, r.n, r.h24.highRisk.k, r.h24.highRisk.n, r.h24.others.n, r.h24.all.k, r.h24.all.n]),
    [
      ['floor', 11, 4, 6, 5, 4, 11],
      ['all', 13, 4, 6, 5, 5, 12],
    ],
  )

  // Recall: which verdicts the collapsed tokens had at first sight. The shares cover every verdict and add up.
  const recall = report.recall.h24
  assert.equal(recall.collapsed, 5)
  assert.deepEqual(
    recall.byVerdict.map((v) => [v.key, v.collapsed, v.sharePct]),
    [
      ['SAFE', 0, 0],
      ['CAUTION', 0, 0],
      ['DANGER', 4, 80],
      ['UNKNOWN', 0, 0],
      ['NONE', 1, 20],
    ],
  )
  assert.equal(recall.flagged, 4)
  assert.equal(recall.flaggedPct, 80)
  assert.deepEqual({ ...report.recall.h72, byVerdict: undefined }, { collapsed: 0, byVerdict: undefined, flagged: 0, flaggedPct: null })

  // Within each band of first-sight liquidity, the verdicts against the band's own base rate.
  const band = (key) => report.byLiquidity.find((b) => b.key === key)
  assert.deepEqual(
    report.byLiquidity.map((b) => [b.key, b.label, b.all.n]),
    [
      ['under', 'Under $10K', 6],
      ['over', '$10K and up', 5],
      ['unknown', 'Liquidity unknown', 2],
    ],
  )
  assert.equal(band('under').all.h24.collapsedPct, 50)
  assert.equal(band('under').all.h24.lift, 1.2, 'small pools against all sampled tokens')
  assert.equal(at(band('under').byVerdict, 'DANGER').h24.lift, 1.5, '3 of 4 against the band’s 3 of 6')
  assert.equal(at(band('under').byVerdict, 'SAFE').h24.collapsed, 0)
  assert.equal(band('over').all.h24.lift, 0.48)
  assert.equal(at(band('over').byVerdict, 'DANGER').h24.lift, 2.5)
  assert.equal(at(band('unknown').byVerdict, 'NONE').n, 2)
  assert.equal(
    report.byLiquidity.reduce((sum, b) => sum + b.all.n, 0),
    samples.length,
    'every sample is in one band',
  )

  // Why tokens have no verdict, what was passed over, and how long verdicts took.
  assert.deepEqual(report.sampling.withoutVerdictReasons, { notFound: 1, scansFailed: 0, noBudget: 1 })
  assert.deepEqual(report.sampling.notPicked, { trending: 7, new: 21 })
  assert.deepEqual(report.sampling.xrayDelaySec, { n: 11, median: 120, p90: 600, max: 600 })
  for (const s of samples) assert.equal(viewOf(rowOf(s)).radarLiquidityUsd, s.radar.liquidityUsd)

  const page = trackRecordPage(report)
  assert.equal(page.match(/<tr class="base"><td>All sampled tokens/g).length, 3, 'the base rate closes the verdict, quick-check and list tables')
  assert.ok(page.includes('×1.60 vs all sampled'))
  assert.ok(page.includes('Which verdicts the collapsed tokens had'))
  assert.ok(page.includes('<strong>80%</strong> (4 of 5)'))
  assert.ok(page.includes('<h3>Under $10K</h3>') && page.includes('<h3>$10K and up</h3>') && page.includes('<h3>Liquidity unknown</h3>'))
  assert.ok(page.includes('×1.50 vs the band'))
  assert.ok(page.includes('All under $10K') && page.includes('×1.20 vs all sampled'))
  assert.ok(page.includes('median 2 min 0 s'))
  assert.ok(page.includes('Not picked (never picked later)</td><td>7</td><td>21</td>'))
})

test('the verdict is scored next to simple rules on the same tokens: all of them, and those with $5K or more at the verdict', () => {
  const both = (price, liquidity) => ({ h24: outcome(price, liquidity), h72: outcome(price, liquidity) })
  const at = (liquidityUsd) => ({ liquidityUsd, priceUsd: 1 })
  const samples = [
    // 1-3 High risk: $2K and collapsed, $8K and collapsed, $30K and survived.
    sample({ verdict: 'DANGER', quick: 'high', base: at(2_000), fdv: 5_000_000, gt: 20, mintAuth: true, freezeAuth: false, ...both(0.01, 2_000) }),
    sample({ verdict: 'DANGER', quick: 'high', base: at(8_000), fdv: 1_000_000, gt: 60, mintAuth: false, freezeAuth: false, ...both(0.01, 8_000) }),
    sample({ verdict: 'DANGER', quick: 'warn', base: at(30_000), fdv: 100_000_000, gt: null, mintAuth: null, freezeAuth: false, ...both(1, 30_000) }),
    // 4-5 Caution, 6-7 Low risk.
    sample({ verdict: 'CAUTION', quick: 'high', base: at(3_000), fdv: null, gt: 80, mintAuth: false, freezeAuth: true, ...both(0.01, 3_000) }),
    sample({ verdict: 'CAUTION', quick: 'ok', base: at(50_000), fdv: 1_000_000, gt: 90, mintAuth: false, freezeAuth: false, ...both(1, 50_000) }),
    sample({ verdict: 'SAFE', quick: 'ok', base: at(200_000), fdv: 2_000_000, gt: 95, mintAuth: false, freezeAuth: false, ...both(1, 200_000) }),
    sample({ verdict: 'SAFE', quick: 'warn', base: at(20_000), fdv: 50_000_000, gt: 70, mintAuth: false, freezeAuth: false, ...both(0.01, 20_000) }),
    // 8 without a verdict (collapsed) and 9 Unknown (survived): neither has liquidity at the verdict.
    sample({ verdict: 'NONE', quick: 'high', base: { liquidityUsd: null, priceUsd: 1 }, ...both(0.01) }),
    sample({ verdict: 'UNKNOWN', quick: 'ok', base: { liquidityUsd: null, priceUsd: 1 }, ...both(1) }),
  ]
  const report = summarizeTrackRecord(emptyTrackState(), samples, START + 80 * HOUR)
  const [floor, all] = report.baselines
  assert.deepEqual([floor.key, floor.label, floor.n, all.key, all.label, all.n], ['floor', 'Liquidity $5K or more at the verdict', 5, 'all', 'All tokens', 9])
  assert.deepEqual([all.baseRate.h72.k, all.baseRate.h72.n, floor.baseRate.h72.k, floor.baseRate.h72.n], [5, 9, 2, 5])
  assert.deepEqual(
    BASELINES.map((b) => b.key),
    ['mintlens', 'always', 'liq5k', 'liq25k', 'quick', 'fdv', 'gt', 'authority'],
  )

  // Per rule at 72 h: input known, flagged, flagged and collapsed, collapsed tokens flagged of all collapsed, lift.
  const row = (r) => [r.key, r.inputKnown, r.h72.flagged, r.h72.precision.k, r.h72.recall.k, r.h72.recall.n, r.h72.lift]
  assert.deepEqual(all.rules.map(row), [
    ['mintlens', 8, 3, 2, 2, 5, 1.2],
    ['always', 9, 9, 5, 5, 5, 1],
    ['liq5k', 7, 2, 2, 2, 5, 1.8],
    ['liq25k', 7, 4, 4, 4, 5, 1.8],
    ['quick', 9, 4, 4, 4, 5, 1.8],
    ['fdv', 6, 3, 2, 2, 5, 1.2],
    ['gt', 6, 3, 3, 3, 5, 1.8],
    ['authority', 6, 2, 2, 2, 5, 1.8],
  ])
  // With $5K or more at the verdict, the $5K rule flags nothing by construction, and here a liquidity rule beats the verdict.
  assert.deepEqual(floor.rules.map(row), [
    ['mintlens', 5, 2, 1, 1, 2, 1.25],
    ['always', 5, 5, 2, 2, 2, 1],
    ['liq5k', 5, 0, 0, 0, 2, null],
    ['liq25k', 5, 2, 2, 2, 2, 2.5],
    ['quick', 5, 1, 1, 1, 2, 2.5],
    ['fdv', 5, 2, 1, 1, 2, 1.25],
    ['gt', 4, 2, 2, 2, 2, 2.5],
    ['authority', 4, 0, 0, 0, 2, null],
  ])
  // Intervals: Wilson for precision and recall; the lift interval is the precision interval over the base rate.
  const verdictRule = all.rules[0].h72
  assert.deepEqual(verdictRule.precision, { k: 2, n: 3, pct: 66.7, ci95: wilson(2, 3) })
  assert.deepEqual(verdictRule.recall, { k: 2, n: 5, pct: 40, ci95: wilson(2, 5) })
  const base = 5 / 9
  assert.deepEqual(verdictRule.liftCi95, [Math.round((wilson(2, 3)[0] / 100 / base) * 100) / 100, Math.round((wilson(2, 3)[1] / 100 / base) * 100) / 100])
  assert.deepEqual(floor.rules[2].h72.precision, { k: 0, n: 0, pct: null, ci95: null })
  assert.equal(floor.rules[2].h72.liftCi95, null)

  // The headline rows: High risk against Caution or Low risk, with $5K or more first.
  assert.deepEqual(
    report.headlineRows.map((r) => [r.key, r.n, r.h72.highRisk.k, r.h72.highRisk.n, r.h72.others.k, r.h72.others.n, r.h72.all.k, r.h72.all.n, r.h72.lift]),
    [
      ['floor', 5, 1, 2, 1, 3, 2, 5, 1.25],
      ['all', 9, 2, 3, 2, 4, 5, 9, 1.2],
    ],
  )
  assert.equal(
    report.headline,
    null,
    'fewer than 30 measured tokens in each arm',
  )

  const page = trackRecordPage(report)
  assert.ok(page.includes('<h2>Against simple rules</h2>'))
  assert.ok(page.includes('<h3>Liquidity $5K or more at the verdict: 5 tokens</h3>') && page.includes('<h3>All tokens: 9 tokens</h3>'))
  assert.ok(page.includes('<td>Liquidity under $25K</td><td>5 of 5</td>'))
  assert.ok(page.includes('flags none'))
  assert.ok(page.includes('<strong>×2.50</strong>'))
  assert.ok(page.includes('<h2>High risk against the rest</h2>'))

  // The card carries the same figures in a few kilobytes.
  const card = trackCardOf(report)
  assert.deepEqual(card.baselines.map((g) => [g.key, g.rules.length]), [['floor', 8], ['all', 8]])
  assert.deepEqual(card.baselines[0].rules[3].h72, {
    flagged: 2,
    precisionPct: 100,
    precisionCi95: wilson(2, 2),
    recallPct: 100,
    lift: 2.5,
    liftCi95: floor.rules[3].h72.liftCi95,
    precision: { k: 2, n: 2, pct: 100, ci95: wilson(2, 2) },
    recall: { k: 2, n: 2, pct: 100, ci95: wilson(2, 2) },
  })
  assert.deepEqual(card.byVerdict.at(-1), { key: 'ALL', label: 'All sampled tokens', n: 9, h24: { k: 5, n: 9, pct: 55.6, ci95: wilson(5, 9) }, h72: { k: 5, n: 9, pct: 55.6, ci95: wilson(5, 9) } })
  assert.ok(JSON.stringify(card).length < 13_000)
})

test('calibration: the score in 10-point buckets against the collapse rate, with the Brier score and AUC', () => {
  const scored = (score, collapsed) => sample({ verdict: score < 45 ? 'DANGER' : score < 75 ? 'CAUTION' : 'SAFE', score, h72: outcome(collapsed ? 0.01 : 1) })
  const samples = [
    scored(10, true),
    scored(15, true),
    scored(30, false),
    scored(44, true),
    scored(60, false),
    scored(80, false),
    scored(95, false),
    scored(85, true),
    // An Unknown verdict scores 0 for want of data, and a token without a verdict has no score: neither is calibrated.
    sample({ verdict: 'UNKNOWN', score: 0, h72: outcome(0.01) }),
    sample({ verdict: 'NONE', h72: outcome(0.01) }),
  ]
  const report = summarizeTrackRecord(emptyTrackState(), samples, START + 80 * HOUR)
  const { calibration } = report
  assert.equal(calibration.horizonHours, 72)
  assert.deepEqual(
    calibration.buckets.map((b) => [b.from, b.to, b.h72.k, b.h72.n]),
    [
      [0, 9, 0, 0],
      [10, 19, 2, 2],
      [20, 29, 0, 0],
      [30, 39, 0, 1],
      [40, 49, 1, 1],
      [50, 59, 0, 0],
      [60, 69, 0, 1],
      [70, 79, 0, 0],
      [80, 89, 1, 2],
      [90, 100, 0, 1],
    ],
  )
  assert.deepEqual(calibration.buckets[1].impliedRiskPct, [81, 90])
  assert.deepEqual(calibration.buckets[9].impliedRiskPct, [0, 10])
  assert.deepEqual(calibration.buckets[8].h72.ci95, wilson(1, 2))
  // Brier: the mean of (p - y)^2 with p = (100 - score) / 100, here 1.6411 / 8; the reference forecasts the base rate (4 of 8).
  // AUC: 12 of the 16 collapsed-survived pairs have the collapsed token scored lower.
  const { skill, ...fit } = calibration.h72
  assert.deepEqual(fit, { n: 8, collapsed: 4, brier: 0.2051, reference: 0.25, auc: 0.75 })
  assert.ok(Math.abs(skill - (1 - 0.2051375 / 0.25)) < 0.001, `skill ${skill}`)
  assert.deepEqual(calibration.h24, { n: 0, collapsed: 0, brier: null, reference: null, skill: null, auc: null })

  const page = trackRecordPage(report)
  assert.ok(page.includes('<h2>Score calibration</h2>'))
  assert.ok(page.includes('Brier score 0.2051 against 0.25 for the base rate'))
  assert.ok(page.includes('AUC 0.75'))
  assert.ok(page.includes('<td>10–19</td><td>81–90%</td>'))
})

test('the method is frozen as v1 in one constant that the report, the exports and the page print', async () => {
  assert.equal(TRACK_METHOD.name, 'mintlens-track')
  assert.equal(TRACK_METHOD.version, 'v1')
  assert.deepEqual(TRACK_METHOD.horizonsHours, [24, 72])
  assert.equal(TRACK_METHOD.liquidityBands.thresholdUsd, 10_000)
  assert.equal(TRACK_METHOD.commitment.memo, 'mintlens-track v1 <hour> <sha256>')
  assert.deepEqual(TRACK_METHOD.commitment.fields, COMMIT_FIELDS)
  assert.ok(!COMMIT_FIELDS.some((f) => /^h\d|outcome|change/i.test(f)), 'no outcome field is committed')

  const world = makeWorld()
  world.trending = [world.token()]
  await cronRun(world)
  const method = JSON.parse(JSON.stringify(TRACK_METHOD))
  assert.deepEqual((await (await get('/v1/track-record')).json()).method, method)
  assert.deepEqual((await (await get('/v1/track-record/samples')).json()).method, method)
  const day = await (await get('/v1/track-record/samples?day=2026-12-10')).json()
  assert.deepEqual(day.method, method)
  assert.equal(day.samples[0].xrayDelaySec, 0)
  assert.equal(day.samples[0].liquidityBand, 'over')
  const header = (await (await get('/v1/track-record/samples.csv?day=2026-12-10')).text()).split('\n')[0].split(',')
  assert.ok(header.includes('xray_delay_s') && header.includes('liquidity_band'))
  const page = await (await get('/track-record')).text()
  assert.ok(page.includes(`Method v1, frozen at ${TRACK_METHOD.frozenAt.slice(0, 16).replace('T', ' ')} UTC`))
  assert.ok(page.includes('Why no backtest: CoinGecko exposes holders, liquidity, trades and GT score only as current state, so MintLens measures forward only.'))
  assert.ok(page.includes('<strong>Scoring.</strong>') && page.includes('High risk: a score under 45, or any critical flag.'))
  for (const part of ['<strong>Universe.</strong>', '<strong>Selection.</strong>', '<strong>Verdict.</strong>', 'Lift: a group']) assert.ok(page.includes(part), part)
})

test('the scoring thresholds the method commits to are the ones scoreRisk applies', () => {
  const T = SCORING_THRESHOLDS
  const facts = (over = {}) => ({
    hasMarket: true,
    liquidityUsd: 150_000,
    fdvUsd: 1_000_000,
    oldestPoolAgeHours: 400,
    listedOnCoinGecko: false,
    gtScore: 80,
    mintAuthority: false,
    freezeAuthority: false,
    honeypot: false,
    authoritySource: 'coingecko',
    holderCount: 2_000,
    top10Pct: 20,
    holderTrendPct: null,
    developerHoldingPct: null,
    sellPressure: null,
    sellPressureWindow: null,
    buys24h: 100,
    sells24h: 90,
    buyers24h: 300,
    sellers24h: 250,
    changeH1: 0,
    changeH24: 0,
    liquidityDrainPct: null,
    communitySusReports: null,
    extensions: [],
    hasSocials: true,
    coverage: { available: 5, total: 5 },
    ...over,
  })
  const risk = (over) => scoreRisk(facts(over))
  const critical = (over) => risk(over).criticalFlags.length > 0
  const impact = (over, id) => risk(over).checks.find((c) => c.id === id)?.impact ?? 0
  const listed = { listedOnCoinGecko: true }
  const undetermined = { listedOnCoinGecko: true, oldestPoolAgeHours: null }
  const established = { listedOnCoinGecko: true, oldestPoolAgeHours: T.established.minAgeHours, liquidityUsd: T.established.minLiquidityUsd }
  assert.equal(risk({}).verdict, 'SAFE', 'the clean token the probes start from')
  assert.ok(listed.listedOnCoinGecko)

  // Each critical flag, just short of its threshold and at it.
  const k = T.critical
  assert.deepEqual([critical({ liquidityUsd: k.liquidityUnderUsd - 1 }), critical({ liquidityUsd: k.liquidityUnderUsd })], [true, false])
  assert.deepEqual([critical({ top10Pct: k.top10HoldersFromPct.untrusted - 0.1 }), critical({ top10Pct: k.top10HoldersFromPct.untrusted })], [false, true])
  assert.deepEqual(
    [critical({ ...undetermined, top10Pct: k.top10HoldersFromPct.undetermined - 0.1 }), critical({ ...undetermined, top10Pct: k.top10HoldersFromPct.undetermined })],
    [false, true],
  )
  assert.equal(critical({ ...established, top10Pct: 99 }), false, 'never on an established token')
  assert.deepEqual([critical({ changeH1: -(k.priceDropIn1hFromPct - 0.1) }), critical({ changeH1: -k.priceDropIn1hFromPct })], [false, true])
  assert.deepEqual([critical({ liquidityDrainPct: k.liquidityRemovedFromPct - 0.1 }), critical({ liquidityDrainPct: k.liquidityRemovedFromPct })], [false, true])
  assert.deepEqual([critical({ buys24h: k.buysWithZeroSellsFrom - 1, sells24h: 0 }), critical({ buys24h: k.buysWithZeroSellsFrom, sells24h: 0 })], [false, true])
  const buyers = k.sellersPerBuyerMinBuyers
  const atRatio = Math.round(buyers * k.sellersPerBuyerUnder)
  assert.deepEqual(
    [critical({ buyers24h: buyers, sellers24h: atRatio }), critical({ buyers24h: buyers, sellers24h: atRatio - 1 }), critical({ buyers24h: buyers - 1, sellers24h: 0 })],
    [false, true, false],
  )
  const tax = (pct) => ({ extensions: [{ id: 'transfer_fee', label: 'Transfer fee', detail: 'A fee on every transfer.', severity: 'warn', feeBps: Math.round(pct * 100) }] })
  assert.deepEqual([critical(tax(k.transferTaxFromPct - 0.01)), critical(tax(k.transferTaxFromPct))], [false, true])
  assert.deepEqual([critical({ mintAuthority: true }), critical({ mintAuthority: true, freezeAuthority: true }), critical({ ...undetermined, mintAuthority: true, freezeAuthority: true })], [false, true, false])

  // The verdict's cutoffs, over a few hundred combinations without a critical flag.
  const seen = new Set()
  for (const liquidityUsd of [26_000, 60_000, 150_000, 600_000])
    for (const oldestPoolAgeHours of [2, 30, 100, 400])
      for (const gtScore of [10, 40, 60, 90])
        for (const mintAuthority of [false, true])
          for (const top10Pct of [20, 40, 60])
            for (const changeH24 of [0, -60]) {
              const r = risk({ liquidityUsd, oldestPoolAgeHours, gtScore, mintAuthority, top10Pct, changeH24 })
              if (r.criticalFlags.length > 0) continue
              seen.add(r.verdict)
              assert.equal(r.verdict === 'DANGER', r.score < T.verdict.highRiskBelowScore)
              if (r.verdict === 'SAFE') assert.ok(r.score >= T.verdict.lowRiskFromScore)
              if (r.verdict === 'CAUTION') assert.ok(r.score >= T.verdict.highRiskBelowScore && r.score < T.verdict.lowRiskFromScore)
            }
  assert.deepEqual([...seen].sort(), ['CAUTION', 'DANGER', 'SAFE'])
  assert.ok(risk({ liquidityUsd: 4_000 }).score <= 44, 'a High risk score is shown as at most 44')
  const blind = risk({ hasMarket: false, liquidityUsd: null, mintAuthority: null, freezeAuthority: null, holderCount: null })
  assert.deepEqual([blind.verdict, blind.score], ['UNKNOWN', 0])
  // Low risk waits for two weeks of trading on a token that is not established.
  assert.ok(T.verdict.lowRiskAlsoNeeds.includes(`${LOW_RISK_MIN_AGE_HOURS / 24} days of trading history`))
  assert.deepEqual([risk({ oldestPoolAgeHours: LOW_RISK_MIN_AGE_HOURS - 1 }).verdict, risk({ oldestPoolAgeHours: LOW_RISK_MIN_AGE_HOURS }).verdict], ['CAUTION', 'SAFE'])

  // Penalties.
  const p = T.penalties
  assert.deepEqual([impact({ liquidityUsd: p.thinLiquidityUnderUsd - 1 }, 'liquidity'), impact({ liquidityUsd: p.thinLiquidityUnderUsd }, 'liquidity')], [-25, -12])
  const [fdvWarn, fdvFail] = p.fdvToLiquidityFrom
  const fdvAt = (ratio, over = {}) => impact({ liquidityUsd: 150_000, fdvUsd: 150_000 * ratio, ...over }, 'fdv_liquidity')
  assert.deepEqual([fdvAt(fdvWarn - 1), fdvAt(fdvWarn), fdvAt(fdvFail - 1), fdvAt(fdvFail)], [0, -8, -8, -12])
  assert.equal(fdvAt(5_000, established), 0, 'untrusted tokens only')
  const [gtLow, gtMid] = p.gtScoreUnder
  assert.deepEqual(
    [gtLow - 0.1, gtLow, gtMid - 0.1, gtMid].map((gtScore) => impact({ gtScore }, 'gt_score')),
    [-8, -4, -4, 0],
  )
  const points = p.authorityActivePoints
  assert.deepEqual(
    [impact({ mintAuthority: true }, 'mint_authority'), impact({ ...undetermined, mintAuthority: true }, 'mint_authority'), impact({ ...established, mintAuthority: true }, 'mint_authority')],
    [-points.untrusted, -points.undetermined, -points.established],
  )
  // Established: listed, old enough and deep enough; one short of either is not.
  assert.equal(impact({ ...established, oldestPoolAgeHours: T.established.minAgeHours - 1, mintAuthority: true }, 'mint_authority'), -points.untrusted)
  assert.equal(impact({ ...established, liquidityUsd: T.established.minLiquidityUsd - 1, mintAuthority: true }, 'mint_authority'), -points.untrusted)
  assert.equal(impact({ ...established, listedOnCoinGecko: false, mintAuthority: true }, 'mint_authority'), -points.untrusted)
})

// ── Endpoints ────────────────────────────────────────────────────────────────

test('before any data the endpoints answer with empty groups, the definition and no headline', async () => {
  const res = await get('/v1/track-record')
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.collectionStartedAt, null)
  assert.equal(body.headline, null)
  assert.equal(body.sampling.sampled, 0)
  assert.deepEqual(
    body.byVerdict.map((b) => [b.label, b.n]),
    [
      ['Low risk', 0],
      ['Caution', 0],
      ['High risk', 0],
      ['Unknown', 0],
      ['No verdict', 0],
    ],
  )
  assert.equal(body.method.version, 'v1')
  assert.equal(body.attribution.coingecko.label, 'Data provided by CoinGecko')
  const page = await (await get('/track-record')).text()
  assert.match(page, /No outcomes yet/)
})

test('the report, the per-day raw exports and the public page show every sample, escaped', async () => {
  const world = makeWorld()
  const evil = world.token({ symbol: '<img src=x onerror=alert(1)>' })
  const formula = world.token({ symbol: '=HYPERLINK("http://evil.test","x")' })
  world.trending = [evil]
  world.fresh = [formula]
  await cronRun(world)
  advance(5 * MIN)
  await cronRun(world)

  const report = await (await get('/v1/track-record')).json()
  assert.equal(report.sampling.sampled, 2)
  assert.equal(report.overall.n, 2)
  assert.equal(report.overall.h24.pending, 2)
  assert.equal(report.overall.h72.pending, 2)
  assert.equal(report.recent.length, 2)
  assert.equal(report.recent[0].mint, formula.mint, 'newest first')
  assert.equal(report.recent[0].h24, 'pending')
  const today = {
    day: '2026-12-10',
    samples: 2,
    updatedAt: report.snapshot.dayUpdatedAt['2026-12-10'],
    json: '/v1/track-record/samples?day=2026-12-10',
    csv: '/v1/track-record/samples.csv?day=2026-12-10',
  }
  assert.deepEqual(report.data, { days: [today], index: '/v1/track-record/samples', page: '/track-record' })

  const index = await (await get('/v1/track-record/samples')).json()
  assert.deepEqual(index.days, [today])
  assert.equal(index.method.version, 'v1')

  const raw = await (await get(today.json)).json()
  assert.equal(raw.day, '2026-12-10')
  assert.equal(raw.count, 2)
  assert.deepEqual(raw.unreadableHours, [])
  assert.equal(raw.samples[0].mint, evil.mint)
  assert.equal(raw.samples[0].outcome24, 'pending')
  assert.equal(raw.samples[0].radar.quickRisk, 'warn')
  assert.equal((await (await get('/v1/track-record/samples?day=2026-12-01')).json()).count, 0, 'a day without data is empty, not an error')

  const csvRes = await get(today.csv)
  assert.equal(csvRes.status, 200)
  assert.match(csvRes.headers.get('Content-Type'), /^text\/csv/)
  assert.match(csvRes.headers.get('Content-Disposition'), /filename="mintlens-track-record-2026-12-10\.csv"/)
  const lines = (await csvRes.text()).trim().split('\n')
  assert.equal(lines.length, 3)
  assert.equal(lines[0].split(',').length, 38)
  assert.ok(lines[0].includes(',base_fdv_usd,gt_score,mint_authority,freeze_authority,top10_pct,lp_locked_pct,'))
  assert.ok(lines[0].startsWith('mint,symbol,sources,seen_at,t0,radar_quick_risk'))
  assert.ok(lines[2].includes(`"'=HYPERLINK(""http://evil.test"",""x"")"`), 'a formula-looking name is defused and quoted')
  assert.equal((await get('/v1/track-record/samples.csv')).status, 400, 'the CSV is per day')
  assert.equal((await get('/v1/track-record/samples?day=10-12-2026')).status, 400)
  assert.equal((await get('/v1/track-record/samples.csv?day=2026-02-30')).status, 400)

  const pageRes = await get('/track-record')
  assert.equal(pageRes.status, 200)
  assert.match(pageRes.headers.get('Content-Type'), /^text\/html/)
  assert.equal(pageRes.headers.get('Cache-Control'), 'public, max-age=300')
  const page = await pageRes.text()
  assert.ok(page.includes('Data provided by CoinGecko'))
  assert.ok(page.includes('On-chain data provided by GeckoTerminal'))
  assert.ok(page.includes('&lt;img src=x onerror=alert(1)&gt;'))
  assert.ok(!page.includes('<img src=x'), 'a token symbol never becomes markup')
  assert.ok(page.includes('By MintLens verdict'))
  assert.ok(page.includes('/v1/track-record/samples.csv?day=2026-12-10'))

  const head = await handleRequest(new Request('https://api.test/track-record', { method: 'HEAD' }), ENV, mockFetch())
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')
  assert.ok((await (await get('/')).text()).includes('/v1/track-record'))
})

test('a stored day or hour that cannot be read is reported, never dropped quietly', async () => {
  const world = makeWorld()
  await sampledHour(world)
  setClock(START + 25 * HOUR)
  await cronRun(world)
  setClock(START + 73 * HOUR)
  assert.equal((await cronRun(world)).archived, 1)

  await store().delete('track:d:2026-12-10')
  const report = await (await get('/v1/track-record')).json()
  assert.deepEqual(report.integrity, { storedDays: 1, unreadableDays: ['2026-12-10'], samplesNotShown: 2 })
  assert.equal(report.overall.n, 0)
  const page = await (await get('/track-record')).text()
  assert.match(page, /could not be read just now/)

  // The raw export reads the hour records, not the day key; a missing one is named.
  await store().delete('track:c:2026-12-10T12')
  const raw = await (await get('/v1/track-record/samples?day=2026-12-10')).json()
  assert.equal(raw.count, 0)
  assert.deepEqual(raw.unreadableHours, ['2026-12-10T12'])
})

// ── Commitments ──────────────────────────────────────────────────────────────

const HOUR12 = '2026-12-10T12'
const COMMIT_RPC = new Set(['getLatestBlockhash', 'sendTransaction', 'getSignatureStatuses'])
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

/** A devnet that takes every transaction and lands it (unless told not to), and a relayer key for the environment. */
async function devnet() {
  const relayer = await makeWallet()
  const chain = { relayer, sent: [], landed: new Set(), land: true, fail: null, blockhash: encodeBase58(new Uint8Array(32).fill(3)) }
  chain.rpc = {
    // Devnet's slot clock: a slot every 400 ms, reported with a blockhash and with statuses.
    getLatestBlockhash: () => ({ context: { slot: Math.floor(Date.now() / 400) }, value: { blockhash: chain.blockhash, lastValidBlockHeight: 99 } }),
    sendTransaction: ([wire]) => {
      if (chain.fail) return { error: chain.fail }
      const tx = decodeWireTransaction(base64ToBytes(wire))
      const signature = encodeBase58(tx.signatures[0])
      const memo = /mintlens-track v1 \S+ [0-9a-f]{64}(?: outcomes \d+)?/.exec(Buffer.from(tx.message).toString('latin1'))?.[0] ?? null
      chain.sent.push({ ...tx, signature, memo })
      if (chain.land) chain.landed.add(signature)
      return signature
    },
    getSignatureStatuses: ([signatures]) => ({
      context: { slot: Math.floor(Date.now() / 400) },
      value: signatures.map((s) => (chain.landed.has(s) ? { slot: 9, confirmations: null, err: null, confirmationStatus: 'confirmed' } : null)),
    }),
  }
  chain.env = { ...ENV, STAMP_RELAYER_SECRET_KEY: relayer.secretBase58 }
  return chain
}

test('when an hour ends its first-sight records are hashed, and the hash goes on devnet in a Memo the relayer signs', async () => {
  const chain = await devnet()
  const world = makeWorld({ rpc: chain.rpc })
  const { a, c, flush, flushWrites } = await sampledHour(world, chain.env)
  assert.equal(flush.flushed, HOUR12)
  assert.equal(flushWrites, 2, 'still two KV writes: the hour record and the state')
  assert.equal(flush.committed, HOUR12, 'committed in the run that wrote the hour')
  assert.equal(flush.commitCalls, 2, 'a blockhash and the transaction')
  assert.equal(chain.sent.length, 2, "the method's transaction in the first run, then the hour's")

  // The hash is of the canonical first-sight JSON: fixed fields in a fixed order, tokens by address, no outcome.
  const cohort = await readCohort(HOUR12)
  assert.equal(cohort.method, 'v1')
  const canonical = canonicalFirstSight(HOUR12, cohort.samples)
  const parsed = JSON.parse(canonical)
  assert.equal(parsed.commitment, 'mintlens-track v1')
  assert.equal(parsed.hour, HOUR12)
  assert.deepEqual(
    parsed.tokens.map((t) => t.mint),
    [a.mint, c.mint].sort(),
  )
  for (const t of parsed.tokens) assert.deepEqual(Object.keys(t), [...COMMIT_FIELDS])
  assert.equal(parsed.tokens.find((t) => t.mint === a.mint).verdict, cohort.samples[0].scan.verdict)
  assert.ok(!/"h24"|"h72"|outcome/.test(canonical), 'nothing measured after the verdict')
  let state = await readState()
  const { commit } = state.cohorts[0]
  assert.equal(commit.sha256, sha256(canonical))

  // The method went on-chain in the first run, before any outcome: its hash, and the count of outcomes then (none).
  const [methodTx, tx] = chain.sent
  const methodHash = await methodSha256()
  assert.equal(methodTx.memo, methodMemo(methodHash, 0))
  assert.equal(methodTx.memo, `mintlens-track v1 method ${methodHash} outcomes 0`)
  assert.equal(methodHash, sha256(canonicalMethod()))
  assert.deepEqual(
    [state.methodCommit.sha256, state.methodCommit.signature, state.methodCommit.confirmed, state.methodCommit.outcomes, state.methodCommit.samples],
    [methodHash, methodTx.signature, true, 0, 1],
    'confirmed by the second run; one token was sampled when it was sent',
  )

  // The hour's transaction: one Memo, paid and signed by the relayer alone, carrying the method, the hour and the hash.
  assert.equal(tx.memo, commitMemo(HOUR12, commit.sha256))
  assert.equal(tx.memo, `mintlens-track v1 ${HOUR12} ${commit.sha256}`)
  assert.equal(tx.signatures.length, 1)
  assert.deepEqual([...tx.message.slice(0, 3)], [1, 0, 1], 'a single signer, who pays')
  assert.equal(encodeBase58(tx.message.slice(4, 36)), chain.relayer.address)
  assert.ok(await verifyEd25519(chain.relayer.publicKey, tx.message, tx.signatures[0]))
  assert.equal(commit.signature, tx.signature)
  assert.equal(commit.confirmed, false)

  // The next run sees it landed, with one status call; after that the hour costs nothing.
  advance(5 * MIN)
  const next = await cronRun(world, { env: chain.env })
  assert.equal(next.confirmed, 1)
  assert.equal(next.commitCalls, 1)
  state = await readState()
  assert.equal(state.cohorts[0].commit.confirmed, true)
  advance(5 * MIN)
  assert.equal((await cronRun(world, { env: chain.env })).commitCalls, 0)

  // Anyone can fetch the canonical JSON, hash it and compare.
  const res = await get(`/v1/track-record/commitments?hour=${HOUR12}`, undefined, chain.env)
  assert.equal(res.status, 200)
  assert.match(res.headers.get('Content-Type'), /^application\/json/)
  const body = await res.text()
  assert.equal(body, canonical)
  assert.equal(sha256(body), commit.sha256)
  assert.equal(res.headers.get('X-Content-SHA256'), commit.sha256)
  assert.equal((await get('/v1/track-record/commitments?hour=2026-12-10T13', undefined, chain.env)).status, 404, 'an hour not stored yet')
  assert.equal((await get('/v1/track-record/commitments?hour=2026-12-10', undefined, chain.env)).status, 400)

  const explorerUrl = `https://explorer.solana.com/tx/${tx.signature}?cluster=devnet`
  const index = await (await get('/v1/track-record/commitments', undefined, chain.env)).json()
  assert.equal(index.account, chain.relayer.address)
  assert.equal(index.confirmed, 1)
  assert.deepEqual(index.items, [
    { hour: HOUR12, tokens: 2, status: 'confirmed', sha256: commit.sha256, memo: tx.memo, signature: tx.signature, explorerUrl, sentAt: commit.sentAt, canonical: `/v1/track-record/commitments?hour=${HOUR12}` },
  ])
  const report = await (await get('/v1/track-record', undefined, chain.env)).json()
  assert.deepEqual(
    { ...report.commitments, latest: report.commitments.latest.length },
    { enabled: true, account: chain.relayer.address, cluster: 'devnet', memo: 'mintlens-track v1 <hour> <sha256>', hours: 1, confirmed: 1, sent: 0, pending: 0, missed: 0, none: 0, latest: 1, index: '/v1/track-record/commitments' },
  )
  const page = await (await get('/track-record', undefined, chain.env)).text()
  assert.ok(page.includes(explorerUrl))
  assert.ok(page.includes('confirmed on devnet'))
  assert.ok(page.includes('committed on Solana devnet before any outcome is read'))
  assert.ok(page.includes(`https://explorer.solana.com/address/${chain.relayer.address}?cluster=devnet`))

  // The method's commitment on the page and in the report, and the exact bytes it hashes.
  const methodUrl = `https://explorer.solana.com/tx/${methodTx.signature}?cluster=devnet`
  assert.deepEqual(
    { ...report.methodCommitment, previous: report.methodCommitment.previous.length },
    {
      version: 'v1',
      frozenAt: TRACK_METHOD.frozenAt,
      sha256: methodHash,
      status: 'confirmed',
      memo: methodTx.memo,
      signature: methodTx.signature,
      explorerUrl: methodUrl,
      sentAt: state.methodCommit.sentAt,
      samplesAtFreeze: 1,
      outcomesAtFreeze: 0,
      canonical: '/v1/track-record/method',
      previous: 0,
      noBacktest: TRACK_METHOD.noBacktest,
    },
  )
  assert.ok(page.includes(methodHash) && page.includes(methodUrl))
  assert.ok(page.includes('Outcomes recorded when it was sent</td><td>0 (1 token sampled by then)'))
  const methodRes = await get('/v1/track-record/method', undefined, chain.env)
  assert.equal(methodRes.status, 200)
  const methodBody = await methodRes.text()
  assert.equal(sha256(methodBody), methodHash)
  assert.equal(methodRes.headers.get('X-Content-SHA256'), methodHash)
  assert.deepEqual(JSON.parse(methodBody), { commitment: 'mintlens-track v1 method', method: JSON.parse(JSON.stringify(TRACK_METHOD)) })

  // The outcomes are read, and the hour moves to its day key with its commitment.
  setClock(START + 25 * HOUR)
  await cronRun(world, { env: chain.env })
  setClock(START + 73 * HOUR)
  assert.equal((await cronRun(world, { env: chain.env })).archived, 1)
  const dayRecord = JSON.parse(await store().get('track:d:2026-12-10'))
  assert.equal(dayRecord.commits[HOUR12].signature, tx.signature)
  const later = await (await get('/v1/track-record/commitments', undefined, chain.env)).json()
  assert.equal(later.items[0].status, 'confirmed')
  assert.equal(later.items[0].explorerUrl, explorerUrl)
  assert.equal(chain.sent.length, 2, 'one transaction for the method and one for the hour, ever')
})

test('a commitment that cannot be sent waits and tries again; one that never lands is sent again', async () => {
  const chain = await devnet()
  const world = makeWorld({ rpc: chain.rpc })
  // The method's transaction lands in the first runs; then the relayer runs dry before the hour is written.
  const dry = () => (chain.fail = 'Attempt to debit an account but found no record of a prior credit.')
  const { flush } = await sampledHour(world, chain.env, { beforeFlush: dry })
  assert.equal((await readState()).methodCommit.confirmed, true)
  assert.equal(flush.flushed, HOUR12, 'the hour is stored whatever happens on devnet')
  assert.equal(flush.committed, null)
  // Its signature was saved before the broadcast failed: the next run looks it up instead of sending blindly.
  let commit = (await readState()).cohorts[0].commit
  assert.deepEqual([commit.tries, commit.sending, commit.retryAt], [0, true, null])
  const unsent = commit.signature
  assert.ok(unsent && !chain.landed.has(unsent))

  // Not found once its blockhash has expired: it waits after the failure, then is sent again.
  setClock(START + HOUR + 4 * MIN)
  assert.equal((await cronRun(world, { env: chain.env })).commitCalls, 1, 'one status call')
  commit = (await readState()).cohorts[0].commit
  assert.deepEqual([commit.tries, commit.signature, commit.sending, commit.retryAt], [1, null, undefined, new Date(START + HOUR + 9 * MIN).toISOString()])
  setClock(START + HOUR + 8 * MIN)
  assert.equal((await cronRun(world, { env: chain.env })).commitCalls, 0, 'nothing is sent while it waits')

  // The relayer is funded again: the transaction goes out, but never lands.
  chain.fail = null
  chain.land = false
  setClock(START + HOUR + 9 * MIN)
  assert.equal((await cronRun(world, { env: chain.env })).committed, HOUR12)
  const first = chain.sent.at(-1).signature
  assert.equal((await readState()).cohorts[0].commit.signature, first)
  setClock(START + HOUR + 11 * MIN)
  assert.equal((await cronRun(world, { env: chain.env })).commitCalls, 1, 'checked, still within its blockhash life')
  assert.equal((await readState()).cohorts[0].commit.signature, first)
  setClock(START + HOUR + 15 * MIN)
  await cronRun(world, { env: chain.env })
  commit = (await readState()).cohorts[0].commit
  assert.deepEqual([commit.tries, commit.signature, commit.retryAt], [2, null, new Date(START + HOUR + 25 * MIN).toISOString()], 'dropped: sent again after a longer wait')

  chain.land = true
  chain.blockhash = encodeBase58(new Uint8Array(32).fill(4))
  setClock(START + HOUR + 25 * MIN)
  assert.equal((await cronRun(world, { env: chain.env })).committed, HOUR12)
  assert.notEqual(chain.sent.at(-1).signature, first)
  setClock(START + HOUR + 30 * MIN)
  assert.equal((await cronRun(world, { env: chain.env })).confirmed, 1)
  commit = (await readState()).cohorts[0].commit
  assert.equal(commit.signature, chain.sent.at(-1).signature)
  assert.equal(commit.confirmed, true)
  assert.equal(commit.sending, undefined)
})

test('without a relayer nothing is sent; an hour not committed by its first outcome read is missed, never committed late', async () => {
  const chain = await devnet()
  const world = makeWorld({ rpc: chain.rpc })
  await sampledHour(world)
  const commitCalls = () => world.fetch.calls.filter((c) => COMMIT_RPC.has(c.rpcMethod)).length
  assert.equal(commitCalls(), 0, 'no devnet call without a relayer')
  let report = await (await get('/v1/track-record')).json()
  assert.equal(report.commitments.enabled, false)
  assert.equal(report.commitments.pending, 1)
  assert.deepEqual(
    [report.methodCommitment.status, report.methodCommitment.sha256, report.methodCommitment.signature],
    ['pending', await methodSha256(), null],
    "the method's hash is shown before it can be sent",
  )
  const page = await (await get('/track-record')).text()
  assert.match(page, /not switched on for this server yet/)
  assert.match(page, /not sent: commitments are not switched on for this server/)
  assert.ok(!page.includes('committed on Solana devnet before any outcome is read'), 'the intro claims no commitments without a relayer')

  // The relayer arrives only once the hour's first outcome read is due: too late, so nothing is sent.
  setClock(START + 25 * HOUR)
  const run = await cronRun(world, { env: chain.env })
  assert.equal(run.committed, null)
  assert.equal(run.outcomes, 2, 'the outcomes are read on time all the same')
  assert.equal(run.committedMethod, true, 'the method goes on-chain as soon as there is a relayer')
  assert.deepEqual(
    chain.sent.map((tx) => tx.memo),
    // The transaction is signed at the end of the round, after its outcome reads, and counts them: the memo states
    // every outcome recorded before it went out.
    [methodMemo(await methodSha256(), 2)],
    'no hour is committed late; the method memo counts the outcomes recorded before it was sent',
  )
  assert.equal((await readState()).counts.outcomes, 2)
  const state = await readState()
  assert.equal(state.cohorts[0].commit.missed, true)
  report = await (await get('/v1/track-record', undefined, chain.env)).json()
  assert.equal(report.commitments.missed, 1)
  assert.equal(report.commitments.latest[0].status, 'missed')
})

test('a commitment step that breaks never stops the round: the hour is stored and outcomes are still read', async () => {
  const chain = await devnet()
  chain.blockhash = '11' // not a 32-byte blockhash: building the transaction throws
  const world = makeWorld({ rpc: chain.rpc })
  const { flush } = await sampledHour(world, chain.env)
  assert.equal(flush.flushed, HOUR12)
  assert.equal(flush.skipped, null)
  assert.equal((await readState()).cohorts.length, 1, 'the state was saved')

  // A later hour still waiting for its commitment when this hour's outcomes fall due: the step throws again in that run.
  const state = await readState()
  state.cohorts.push({ hour: '2026-12-11T12', n: 0, done24: false, done72: false, rows: [], commit: { ...state.cohorts[0].commit, missed: false, tries: 0, retryAt: null } })
  await store().put('track:state', JSON.stringify(state))
  setClock(START + 25 * HOUR)
  const day = await cronRun(world, { env: chain.env })
  assert.equal(day.outcomes, 2)
  assert.equal(chain.sent.length, 0)
})

test("the method's commitment is tried until it lands, never given up; a changed method gets one of its own and keeps the old", async () => {
  const chain = await devnet()
  chain.fail = 'Attempt to debit an account but found no record of a prior credit.'
  const world = makeWorld({ rpc: chain.rpc })
  const hash = await methodSha256()
  // Nothing on the Radar: each run tends only to the method's commitment. Every send fails; the next run finds the
  // saved signature missing on devnet (one status call) and waits longer each time before sending again.
  const waits = []
  for (let i = 0; i < 8; i++) {
    const run = await cronRun(world, { env: chain.env })
    assert.equal(run.committedMethod, false)
    assert.equal((await readState()).methodCommit.sending, true, 'signed and saved before the failed broadcast')
    advance(4 * MIN)
    assert.equal((await cronRun(world, { env: chain.env })).commitCalls, 1, 'looked up, not sent again blindly')
    const m = (await readState()).methodCommit
    assert.equal(m.sha256, hash)
    assert.equal(m.signature, null)
    assert.ok(!m.missed, 'the method is never given up')
    waits.push((Date.parse(m.retryAt) - Date.now()) / MIN)
    assert.equal((await cronRun(world, { env: chain.env })).commitCalls, 0, 'nothing is sent while it waits')
    setClock(Date.parse(m.retryAt))
  }
  assert.deepEqual(waits, [5, 10, 20, 40, 60, 60, 60, 60])

  // The relayer is funded: the memo goes out with the outcome count of the moment, and lands.
  chain.fail = null
  const sent = await cronRun(world, { env: chain.env })
  assert.equal(sent.committedMethod, true)
  assert.deepEqual(chain.sent.map((tx) => tx.memo), [methodMemo(hash, 0)])
  advance(5 * MIN)
  assert.equal((await cronRun(world, { env: chain.env })).confirmed, 1)
  let state = await readState()
  assert.deepEqual([state.methodCommit.confirmed, state.methodCommit.signature, state.methodCommit.outcomes], [true, chain.sent[0].signature, 0])
  advance(5 * MIN)
  assert.equal((await cronRun(world, { env: chain.env })).commitCalls, 0, 'once it has landed it costs nothing')

  // Recorded once in its own key, written when it was first seen confirmed.
  const marks = JSON.parse(await store().get('track:method'))
  assert.deepEqual(Object.keys(marks.versions), ['v1'])
  assert.deepEqual([marks.versions.v1.sha256, marks.versions.v1.signature, marks.versions.v1.outcomes], [hash, chain.sent[0].signature, 0])

  // As if the stored commitment were of an earlier method: this one gets its own, with the outcomes recorded so far.
  // (The marker key then holds that earlier version only: v1 is never committed twice.)
  state.methodCommit = { ...state.methodCommit, sha256: 'a'.repeat(64), version: 'v0', frozenAt: '2026-12-01T00:00:00Z' }
  delete state.methodMarked
  state.counts.outcomes = 7
  await store().put('track:state', JSON.stringify(state))
  await store().put('track:method', JSON.stringify({ v: 1, versions: { v0: { ...marks.versions.v1, sha256: 'a'.repeat(64) } } }))
  advance(5 * MIN)
  assert.equal((await cronRun(world, { env: chain.env })).committedMethod, true)
  assert.equal(chain.sent.at(-1).memo, methodMemo(hash, 7))
  advance(5 * MIN)
  await cronRun(world, { env: chain.env })
  state = await readState()
  assert.deepEqual([state.methodCommit.sha256, state.methodCommit.confirmed, state.methodCommit.outcomes], [hash, true, 7])
  assert.deepEqual(state.methodCommit.previous, [{ sha256: 'a'.repeat(64), version: 'v0', frozenAt: '2026-12-01T00:00:00Z', signature: chain.sent[0].signature, confirmed: true, outcomes: 0 }])
  const report = await (await get('/v1/track-record', undefined, chain.env)).json()
  assert.equal(report.methodCommitment.outcomesAtFreeze, 7)
  assert.deepEqual(report.methodCommitment.previous, [
    { version: 'v0', frozenAt: '2026-12-01T00:00:00Z', sha256: 'a'.repeat(64), signature: chain.sent[0].signature, explorerUrl: `https://explorer.solana.com/tx/${chain.sent[0].signature}?cluster=devnet`, confirmed: true, outcomes: 0 },
  ])
  const page = await (await get('/track-record', undefined, chain.env)).text()
  assert.ok(page.includes('Earlier commitments of the method: v0 frozen at 2026-12-01 00:00 UTC'))
})

test("a sample stores the X-Ray's GT Score, authorities, top-10 share and, when the pool reports it, the locked share", async () => {
  const world = makeWorld()
  const t = world.token({ locked: '87.5' })
  world.trending = [t]
  const run = await cronRun(world)
  assert.equal(run.scanned, 1)
  const [s] = (await readState()).open.samples
  assert.deepEqual([s.scan.gtScore, s.scan.mintAuthority, s.scan.freezeAuthority, s.scan.top10Pct, s.scan.lpLockedPct], [40, false, false, 35, 87.5])
  const poolReads = world.fetch.cgCalls().filter((c) => c.path.endsWith(`/tokens/${t.mint}/pools`)).length
  assert.equal(poolReads, 1, 'the locked share comes from the pool list the X-Ray had just read')
  // Committed with the first-sight record, and in the raw exports.
  const committed = JSON.parse(canonicalFirstSight('2026-12-10T12', [s])).tokens[0]
  assert.deepEqual([committed.baseFdvUsd, committed.gtScore, committed.mintAuthority, committed.freezeAuthority, committed.top10Pct, committed.lpLockedPct], [1_000_000, 40, false, false, 35, 87.5])
  const lines = (await (await get('/v1/track-record/samples.csv?day=2026-12-10')).text()).trim().split('\n')
  const header = lines[0].split(',')
  const cells = lines[1].split(',')
  assert.deepEqual(
    ['base_fdv_usd', 'gt_score', 'mint_authority', 'freeze_authority', 'top10_pct', 'lp_locked_pct'].map((name) => cells[header.indexOf(name)]),
    ['1000000', '40', 'false', 'false', '35', '87.5'],
  )
})

test('a compact card for the app: counts, collapse rate by verdict with intervals, the baselines and the commitment links', async () => {
  const world = makeWorld()
  world.trending = [world.token()]
  await cronRun(world)
  const res = await get('/v1/track-record/card')
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('Cache-Control'), 'public, max-age=60')
  const text = await res.text()
  // The rules carry their k and n too (TrackCardRule.precision and .recall): about 3 KB more than without.
  assert.ok(text.length < 13_000, `${text.length} bytes`)
  const card = JSON.parse(text)
  assert.deepEqual(Object.keys(card), ['v', 'generatedAt', 'collectionStartedAt', 'snapshot', 'method', 'counts', 'headline', 'headlineRows', 'byVerdict', 'baselines', 'commitments', 'links', 'attribution'])
  assert.equal(card.v, 1)
  assert.deepEqual(card.method, { version: 'v1', frozenAt: TRACK_METHOD.frozenAt, sha256: await methodSha256(), status: 'pending', explorerUrl: null, outcomesAtFreeze: null, canonical: '/v1/track-record/method' })
  assert.deepEqual(card.counts, { sampled: 1, withVerdict: 1, measured: { h24: 0, h72: 0 }, pending: { h24: 1, h72: 1 }, unknown: { h24: 0, h72: 0 } })
  assert.equal(card.headline, null)
  assert.deepEqual(card.headlineRows.map((r) => [r.key, r.n]), [['floor', 1], ['all', 1]])
  assert.deepEqual(card.byVerdict.map((b) => b.key), ['SAFE', 'CAUTION', 'DANGER', 'UNKNOWN', 'NONE', 'ALL'])
  assert.deepEqual(card.byVerdict.at(-1).h72, { k: 0, n: 0, pct: null, ci95: null })
  assert.deepEqual(card.baselines.map((g) => [g.key, g.rules.map((r) => r.key).join(' ')]), [
    ['floor', 'mintlens always liq5k liq25k quick fdv gt authority'],
    ['all', 'mintlens always liq5k liq25k quick fdv gt authority'],
  ])
  assert.deepEqual(card.commitments, { enabled: false, account: null, hours: 0, confirmed: 0, latest: null, index: '/v1/track-record/commitments' })
  assert.deepEqual(card.links, { page: '/track-record', report: '/v1/track-record', method: '/v1/track-record/method', commitments: '/v1/track-record/commitments', samples: '/v1/track-record/samples' })
  assert.equal(card.attribution.coingecko.label, 'Data provided by CoinGecko')
})

// ── The cron ─────────────────────────────────────────────────────────────────

test('the cron runs the watchdog and then the track record in one invocation', async () => {
  const world = makeWorld()
  const t = world.token()
  world.trending = [t]
  const realFetch = globalThis.fetch
  globalThis.fetch = world.fetch
  try {
    const pending = []
    await worker.scheduled(null, ENV, { waitUntil: (work) => pending.push(work) })
    for (let i = 0; i < pending.length; i++) await Promise.allSettled([pending[i]])
  } finally {
    globalThis.fetch = realFetch
  }
  const state = await readState()
  assert.equal(state.open.samples.length, 1)
  assert.equal(state.open.samples[0].mint, t.mint)
})

test('four simulated days of 5-minute runs stay inside the Free-plan budgets, and the state stays about three days long', async () => {
  const chain = await devnet()
  const world = makeWorld({ rpc: chain.rpc })
  const runs = 4 * 288 + 14 // past 72 h + 1 day, so the last 288 runs are a full day of every kind of work
  const perRun = []
  let maxOwn = 0
  let scanned = 0
  let outcomeCalls = 0
  let archived = 0
  for (let i = 0; i < runs; i++) {
    // Far more tokens than can be scanned: 20 just launched each time, and one new entry to Trending.
    world.fresh = Array.from({ length: 20 }, () => world.token({ ageHours: 0.01 }))
    world.trending = [...world.trending.slice(-19), world.token({ ageHours: 30 })]
    const writes = memoryStoreWritesForTests()
    const cg = world.fetch.cgCalls().length
    const calls = world.fetch.calls.length
    const run = await cronRun(world, { env: chain.env })
    const rpc = world.fetch.calls.slice(calls).filter((c) => COMMIT_RPC.has(c.rpcMethod)).length
    perRun.push({ writes: memoryStoreWritesForTests() - writes, cg: world.fetch.cgCalls().length - cg, rpc })
    maxOwn = Math.max(maxOwn, run.own)
    scanned += run.scanned
    outcomeCalls += run.outcomeCalls
    archived += run.archived
    advance(5 * MIN)
  }
  const lastDay = perRun.slice(-288)
  const kvWrites = lastDay.reduce((sum, r) => sum + r.writes, 0)
  const cgCalls = lastDay.reduce((sum, r) => sum + r.cg, 0)
  const rpcCalls = lastDay.reduce((sum, r) => sum + r.rpc, 0)
  const state = await readState()
  const stateBytes = (await store().get('track:state')).length

  assert.ok(maxOwn <= 45, `one run spent up to ${maxOwn} subrequests`)
  assert.equal(scanned, runs, 'one X-Ray per run')
  assert.ok(kvWrites <= 400, `${kvWrites} KV writes in the last day`)
  assert.ok(cgCalls <= 3000, `${cgCalls} CoinGecko calls in the last day`)
  assert.ok(rpcCalls <= 3 * 24 + 3, `${rpcCalls} devnet calls in the last day`)
  assert.ok(world.multi.every((mints) => mints.length <= 30))
  // Hours with both outcomes in left the state; the ones still waiting for their 72 h read stay.
  assert.ok(archived >= 24, `${archived} hours moved to day keys`)
  assert.ok(state.cohorts.length <= 74, `${state.cohorts.length} hours in the state`)
  assert.ok(state.days.length >= 1)
  const rowCount = state.days.reduce((sum, d) => sum + Object.values(d.hours).reduce((a, b) => a + b, 0), 0) + state.cohorts.reduce((sum, c) => sum + c.n, 0)
  const total = rowCount + (state.open?.samples.length ?? 0)
  assert.equal(state.sampled.length / 8, total + state.queue.length, 'every pick is either counted or waiting')
  assert.ok(outcomeCalls >= 24 + 2 * 24, `${outcomeCalls} outcome calls`)

  // The report reads the state and one key per finished day, and counts every sample.
  const report = await (await get('/v1/track-record')).json()
  assert.equal(report.overall.n, total)
  assert.deepEqual(report.integrity.unreadableDays, [])
  assert.ok(report.overall.h72.measured > 0)
  assert.equal(report.data.days.reduce((sum, d) => sum + d.samples, 0), total)

  // Every finished hour was committed and confirmed, each before its first outcome read.
  const { commitments } = report
  assert.equal(commitments.missed + commitments.pending + commitments.none, 0)
  assert.ok(commitments.confirmed >= commitments.hours - 1, `${commitments.confirmed} of ${commitments.hours} hours confirmed`)
  const index = await (await get('/v1/track-record/commitments', undefined, chain.env)).json()
  assert.equal(index.items.length, commitments.hours)
  for (const item of index.items) assert.ok(Date.parse(item.sentAt) < Date.parse(`${item.hour}:00:00Z`) + 25 * HOUR, `${item.hour} sent at ${item.sentAt}`)
  assert.equal(new Set(chain.sent.map((tx) => tx.memo)).size, chain.sent.length, 'one transaction per hour')
  console.log(
    `simulated: last day ${kvWrites} KV writes, ${cgCalls} CoinGecko calls and ${rpcCalls} devnet calls; ${commitments.confirmed} of ${commitments.hours} hours committed; max ${maxOwn} subrequests per run; state ${Math.round(stateBytes / 1024)} KB with ${state.cohorts.length} live hours; ${state.days.length} day keys`,
  )
})

test('the headline needs 30 measured tokens in each arm, prefers the $5K row and 72 h, and shows both intervals', () => {
  const p = (k, n) => ({ k, n, pct: n ? Math.round((k / n) * 1000) / 10 : null, ci95: n ? wilson(k, n) : null })
  const at = (hk, hn, ok, on) => ({ highRisk: p(hk, hn), others: p(ok, on), all: p(hk + ok, hn + on), lift: null })
  const row = (key, h24, h72) => ({ key, n: 0, h24, h72 })
  const [lo, hi] = wilson(20, 40)
  assert.equal(
    headlineOf([row('floor', at(20, 40, 3, 30), at(5, 10, 1, 29)), row('all', at(40, 80, 5, 60), at(30, 50, 4, 40))]),
    `Tokens with $5K or more of liquidity at the verdict, 24 h after it: 20 of 40 rated High risk had collapsed (50%, 95% CI ${lo}–${hi}%), against 3 of 30 rated Caution or Low risk (10%, 95% CI ${wilson(3, 30)[0]}–${wilson(3, 30)[1]}%); 23 of 70 of all tokens in the row (32.9%).`,
    'the $5K row at 72 h has under 30 Caution or Low risk tokens, so its 24 h figures are used',
  )
  assert.match(
    headlineOf([row('floor', at(1, 2, 0, 3), at(1, 2, 0, 3)), row('all', at(40, 80, 5, 60), at(30, 50, 4, 40))]),
    /^All tokens, 72 h after it: 30 of 50 rated High risk had collapsed/,
    'neither horizon of the $5K row qualifies: the all-tokens row',
  )
  assert.equal(headlineOf([row('floor', at(1, 29, 0, 30), at(0, 0, 0, 0)), row('all', at(1, 29, 0, 30), at(0, 0, 0, 0))]), null)
  assert.equal(TRACK_METHOD.headline.minArmN, 30)
})

test('the method pins the scoring code by its SHA-256 (LF line endings)', async () => {
  const { readFileSync } = await import('node:fs')
  // Carriage returns dropped, so the hash is the same on a Windows checkout and in the repository.
  const source = readFileSync(new URL('../src/scoring.ts', import.meta.url), 'utf8').split(String.fromCharCode(13)).join('')
  assert.equal(
    SCORING_THRESHOLDS.sourceSha256,
    createHash('sha256').update(source, 'utf8').digest('hex'),
    'scoring.ts changed: update sourceSha256, and after the first deploy also the method version and frozenAt',
  )
})
