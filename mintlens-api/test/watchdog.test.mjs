// Watchdog behaviour under the KV free-tier budget, edge triggering, merges, pauses and storage trouble;
// plus the sponsored-stamp quota.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { evaluateReading, ineffectiveReasonFor, pendingBaselineReasonFor, runScheduledChecks } from '../src/alerts.ts'
import { createCtx } from '../src/ctx.ts'
import { base64ToBytes, decodeWireTransaction } from '../src/solana.ts'
import { getStore, memoryStoreWritesForTests } from '../src/store.ts'
import { handleRequest } from '../src/worker.ts'
import { SKR, TEST_KEY, b64, fixture, jsonResponse, makeWallet, mockFetch, resetAll, siwsMessage } from './helpers.mjs'

const DEMO = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'demo', SESSION_SECRET: 'test-secret' }

// Every test runs on a clock pinned to noon UTC today, so no step crosses midnight.
const realNow = Date.now
const NOON = Math.floor(realNow() / 86_400_000) * 86_400_000 + 12 * 3_600_000
const setClock = (offsetMs) => {
  Date.now = () => NOON + offsetMs
}
const MIN = 60_000
const DAY = 86_400_000

beforeEach(() => {
  resetAll()
  setClock(0)
})
afterEach(() => {
  Date.now = realNow
})

function call(env, fetchFn, method, path, { body, token } = {}) {
  const headers = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (token) headers.Authorization = `Bearer ${token}`
  return handleRequest(new Request(`https://api.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, fetchFn)
}

async function signIn(env, fetchFn, wallet) {
  const challenge = await (await call(env, fetchFn, 'GET', '/v1/auth/nonce')).json()
  const message = new TextEncoder().encode(siwsMessage(wallet, challenge))
  const signature = await wallet.sign(message)
  return call(env, fetchFn, 'POST', '/v1/auth/siws', { body: { wallet: wallet.address, signedMessage: b64(message), signature: b64(signature) } })
}

/** CoinGecko mock whose batched market call (tokens/multi) reports SKR at the given price and liquidity. */
function marketMock(state, extra = {}) {
  return mockFetch({
    ...extra,
    cg: async (c) => {
      if (!c.path.includes('/tokens/multi/')) return undefined
      if (state.during) {
        const work = state.during
        state.during = null
        await work()
      }
      const token = fixture('fx_skr_token.json')
      if (state.price !== undefined) token.data.attributes.price_usd = String(state.price)
      if (state.liquidity !== undefined) token.data.attributes.total_reserve_in_usd = String(state.liquidity)
      return jsonResponse({ data: [token.data], included: [] })
    },
  })
}

const cron = (env, fetchFn) => runScheduledChecks(createCtx(env, fetchFn))
const multiCalls = (fetchFn) => fetchFn.cgCalls().filter((c) => c.path.includes('/tokens/multi/')).length

async function quietly(work) {
  const original = console.error
  console.error = () => undefined
  try {
    return await work()
  } finally {
    console.error = original
  }
}

test('watchdog: with nothing happening, the cron writes one snapshot per scan round at most, and a check writes nothing', async () => {
  const fetchFn = marketMock({})
  const wallet = await makeWallet()
  const { token } = await (await signIn(DEMO, fetchFn, wallet)).json()
  const rules = [{ type: 'PRICE_ABOVE', threshold: 1 }, { type: 'PRICE_BELOW', threshold: 0.0001 }, { type: 'LIQUIDITY_DROP_PCT', threshold: 50 }, { type: 'VERDICT_WORSENS' }]
  for (const body of rules) assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, ...body } })).status, 201)

  const before = memoryStoreWritesForTests()
  const reports = []
  for (let round = 1; round <= 6; round++) {
    setClock(round * 5 * MIN + 1000)
    reports.push(await cron(DEMO, fetchFn))
  }
  const written = memoryStoreWritesForTests() - before
  assert.equal(reports.filter((r) => r.scanRound).length, 2)
  assert.ok(reports.every((r) => r.events === 0 && r.checked >= 3), JSON.stringify(reports))
  assert.ok(written <= 2, `the cron wrote ${written} times`)
  // Six rounds, one batched market call each — not one X-Ray per rule.
  assert.equal(multiCalls(fetchFn), 6)

  const mid = memoryStoreWritesForTests()
  const check = await (await call(DEMO, fetchFn, 'POST', '/v1/alerts/check', { token })).json()
  assert.ok(check.checked >= 3)
  assert.equal(check.events.length, 0)
  assert.equal(memoryStoreWritesForTests(), mid, 'a check that changes nothing writes nothing')

  // Readings are still shown on the list, though they were never written per rule.
  const listed = await (await call(DEMO, fetchFn, 'GET', '/v1/alerts', { token })).json()
  assert.ok(listed.alerts.every((rule) => rule.lastCheckedAt !== null && rule.armed === true), JSON.stringify(listed.alerts))
  assert.equal(memoryStoreWritesForTests(), mid)
})

test('watchdog rules alert once per crossing, and re-arm only once the condition has clearly cleared', () => {
  const t0 = NOON
  const rule = (type, threshold, extra = {}) => ({
    id: 'r',
    wallet: 'w',
    mint: 'm',
    symbol: 'TKN',
    imageUrl: null,
    type,
    threshold,
    baseline: { priceUsd: 1, liquidityUsd: 100_000, verdict: 'SAFE' },
    enabled: true,
    createdAt: '',
    lastCheckedAt: null,
    lastTriggeredAt: null,
    lastValue: null,
    armed: true,
    ...extra,
  })
  const market = (priceUsd, liquidityUsd = 100_000) => ({ at: t0, priceUsd, liquidityUsd, xrayAt: null, top10Pct: null, sellPct: null, verdict: null, complete: false, summary: null })
  const scan = (verdict, complete = true) => ({ at: t0, priceUsd: 1, liquidityUsd: 100_000, xrayAt: t0, top10Pct: 40, sellPct: 50, verdict, complete, summary: 'Because.' })

  const first = evaluateReading(rule('PRICE_ABOVE', 1), market(1.2), t0)
  assert.ok(first.event)
  assert.equal(first.change.armed, false)
  const fired = { ...rule('PRICE_ABOVE', 1), ...first.change }
  assert.deepEqual(evaluateReading(fired, market(1.3), t0 + 2 * 3600_000), { value: 1.3, event: null, change: null }, 'still above: silent')
  assert.equal(evaluateReading(fired, market(0.99), t0 + 2 * 3600_000).change, null, 'inside the 2% band: still disarmed')
  assert.equal(evaluateReading(fired, market(0.9), t0 + 30 * MIN).change, null, 'too soon after the alert')
  const rearmed = evaluateReading(fired, market(0.9), t0 + 2 * 3600_000)
  assert.deepEqual(rearmed.change, { armed: true })
  assert.ok(evaluateReading({ ...fired, ...rearmed.change }, market(1.05), t0 + 3 * 3600_000).event, 'the next crossing alerts again')

  // A rule saved before re-arming existed, that already fired, waits for its condition to clear first.
  const legacy = { ...rule('PRICE_BELOW', 1), armed: undefined, lastTriggeredAt: new Date(t0 - DAY).toISOString() }
  assert.equal(evaluateReading(legacy, market(0.5), t0).event, null)

  // Liquidity alerts on the drop, then measures from the new level.
  const drop = evaluateReading(rule('LIQUIDITY_DROP_PCT', 30), market(1, 60_000), t0)
  assert.equal(drop.value, 40)
  assert.equal(drop.change.baseline.liquidityUsd, 60_000)
  assert.equal(drop.change.armed, true)
  const after = { ...rule('LIQUIDITY_DROP_PCT', 30), ...drop.change }
  assert.equal(evaluateReading(after, market(1, 60_000), t0 + 3600_000).event, null, 'the same drop is reported once')
  assert.ok(evaluateReading(after, market(1, 30_000), t0 + 3600_000).event, 'a further drop alerts again')
  assert.equal(evaluateReading(after, market(1, 30_000), t0 + 10 * MIN).event, null, 'but not inside the cooldown')
  assert.equal(evaluateReading(rule('LIQUIDITY_DROP_PCT', 30), market(1, 200_000), t0).change.baseline.liquidityUsd, 200_000, 'grown liquidity is the level to defend')

  // Verdict: a scan with gaps never alerts, except on a red flag.
  assert.equal(evaluateReading(rule('VERDICT_WORSENS', 0), scan('CAUTION', false), t0).event, null)
  const red = evaluateReading(rule('VERDICT_WORSENS', 0), scan('DANGER', false), t0)
  assert.match(red.event.body, /Low risk to High risk\. Because\./)
  assert.equal(red.change.baseline.verdict, 'DANGER')
  const worse = { ...rule('VERDICT_WORSENS', 0), ...red.change }
  assert.equal(evaluateReading(worse, scan('DANGER'), t0 + 3 * 3600_000).event, null, 'no repeat while it stays at DANGER')
  assert.equal(evaluateReading(worse, scan('SAFE'), t0 + 3600_000).change, null, 'recovery waits two hours')
  assert.equal(evaluateReading(worse, scan('SAFE', false), t0 + 3 * 3600_000).change, null, 'and needs a complete scan')
  assert.equal(evaluateReading(worse, scan('SAFE'), t0 + 3 * 3600_000).change.baseline.verdict, 'SAFE')
})

test('watchdog: arming a rule whose condition already holds is refused with 409', async () => {
  const fetchFn = mockFetch()
  const wallet = await makeWallet()
  const { token } = await (await signIn(DEMO, fetchFn, wallet)).json()
  const below = await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, type: 'PRICE_BELOW', threshold: 5 } })
  assert.equal(below.status, 409)
  const body = await below.json()
  assert.equal(body.code, 'condition_already_met')
  assert.match(body.error, /^SKR is already below \$5\.00 \(now \$0\.\d+\)\. Pick a lower price\.$/)
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, type: 'PRICE_ABOVE', threshold: 0.0001 } })).status, 409)
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, type: 'PRICE_BELOW', threshold: 0.0001 } })).status, 201)
})

test('watchdog: a cron write merges with what the user changed while it was checking', async () => {
  const state = {}
  const fetchFn = marketMock(state)
  const wallet = await makeWallet()
  const { token } = await (await signIn(DEMO, fetchFn, wallet)).json()
  const create = async (body) => (await (await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, ...body } })).json()).alerts[0]
  const above = await create({ type: 'PRICE_ABOVE', threshold: 1 })
  const doomed = await create({ type: 'PRICE_ABOVE', threshold: 2 })
  const below = await create({ type: 'PRICE_BELOW', threshold: 0.0001 })

  // Both PRICE_ABOVE rules cross. While the cron is reading prices, the user deletes one and adds another.
  state.price = 3
  let added = null
  state.during = async () => {
    await call(DEMO, fetchFn, 'DELETE', `/v1/alerts/${doomed.id}`, { token })
    added = await create({ type: 'LIQUIDITY_DROP_PCT', threshold: 40 })
  }
  setClock(5 * MIN)
  const report = await cron(DEMO, fetchFn)
  assert.equal(report.events, 1, 'no alert for the rule deleted meanwhile')

  const listed = await (await call(DEMO, fetchFn, 'GET', '/v1/alerts', { token })).json()
  assert.deepEqual(listed.alerts.map((rule) => rule.id).sort(), [above.id, below.id, added.id].sort(), 'the new rule survives, the deleted one stays deleted')
  const fired = listed.alerts.find((rule) => rule.id === above.id)
  assert.equal(fired.armed, false)
  assert.ok(fired.lastTriggeredAt)
  assert.deepEqual(listed.events.map((event) => event.ruleId), [above.id])

  // Still above on the next rounds: no repeat, and nothing written.
  const writes = memoryStoreWritesForTests()
  setClock(10 * MIN)
  assert.equal((await cron(DEMO, fetchFn)).events, 0)
  assert.equal(memoryStoreWritesForTests(), writes)
})

test('watchdog: wallets idle for 14 days are paused, never deleted, and resume when the owner checks in', async () => {
  const fetchFn = marketMock({})
  const wallet = await makeWallet()
  const { token } = await (await signIn(DEMO, fetchFn, wallet)).json()
  assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, type: 'PRICE_ABOVE', threshold: 1 } })).status, 201)

  // Rules saved before activity tracking (no metadata) are stamped once, then treated like any other.
  const legacy = await makeWallet()
  const store = getStore(DEMO)
  const legacyRule = { id: 'old1', wallet: legacy.address, mint: SKR, symbol: 'SKR', imageUrl: null, type: 'PRICE_BELOW', threshold: 0.0001, baseline: { priceUsd: 0.01, liquidityUsd: 500_000, verdict: 'SAFE' }, enabled: true, createdAt: new Date(NOON - DAY).toISOString(), lastCheckedAt: null, lastTriggeredAt: null, lastValue: null }
  await store.put(`alerts:${legacy.address}`, JSON.stringify([legacyRule]))

  setClock(5 * MIN)
  let report = await cron(DEMO, fetchFn)
  assert.equal(report.wallets, 2)
  assert.equal(report.paused, 0)
  assert.equal((await store.getWithMetadata(`alerts:${legacy.address}`)).metadata.seen, new Date(NOON).toISOString().slice(0, 10))

  // Fifteen days on, neither owner has checked in: both are paused and cost nothing.
  setClock(15 * DAY)
  const calls = multiCalls(fetchFn)
  report = await cron(DEMO, fetchFn)
  assert.equal(report.paused, 2)
  assert.equal(report.wallets, 0)
  assert.equal(multiCalls(fetchFn), calls)
  assert.ok(await store.get(`alerts:${legacy.address}`), 'paused rules are kept')

  // Opening the app (a fresh sign-in, the old session has expired) resumes that wallet.
  const again = await (await signIn(DEMO, fetchFn, wallet)).json()
  assert.equal((await (await call(DEMO, fetchFn, 'GET', '/v1/alerts', { token: again.token })).json()).alerts.length, 1)
  setClock(15 * DAY + 5 * MIN)
  report = await cron(DEMO, fetchFn)
  assert.equal(report.wallets, 1)
  assert.equal(report.paused, 1)
})

test('watchdog: an unreadable SKR balance is a 503 past the free limit, never a false "limit reached"', async () => {
  const fetchFn = mockFetch({ rpc: { getTokenAccountsByOwner: () => ({ error: 'Internal error' }) } })
  const wallet = await makeWallet()
  const { token } = await (await signIn(DEMO, fetchFn, wallet)).json()
  for (const threshold of [1, 2, 3, 4, 5]) {
    assert.equal((await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, type: 'PRICE_ABOVE', threshold } })).status, 201)
  }
  const listed = await call(DEMO, fetchFn, 'GET', '/v1/alerts', { token })
  assert.equal(listed.status, 200, 'the list still loads')
  assert.equal((await listed.json()).limit, 5)
  const sixth = await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, type: 'PRICE_ABOVE', threshold: 6 } })
  assert.equal(sixth.status, 503)
  assert.equal((await sixth.json()).code, 'skr_unverified')
})

/** A KV namespace that can be told to refuse reads or writes, like Cloudflare does past the daily limits. */
function flakyKv() {
  const data = new Map()
  const kv = {
    failReads: false,
    failWrites: false,
    async get(key) {
      if (kv.failReads) throw new Error('KV GET failed: 503 Service Unavailable')
      return data.get(key)?.value ?? null
    },
    async getWithMetadata(key) {
      if (kv.failReads) throw new Error('KV GET failed: 503 Service Unavailable')
      const hit = data.get(key)
      return { value: hit?.value ?? null, metadata: hit?.metadata ?? null }
    },
    async put(key, value, options = {}) {
      if (kv.failWrites) throw new Error('KV put() limit exceeded for the day.')
      data.set(key, { value, metadata: options.metadata ?? null })
    },
    async delete(key) {
      if (kv.failWrites) throw new Error('KV delete() limit exceeded for the day.')
      data.delete(key)
    },
    async list({ prefix = '', limit = 1000 } = {}) {
      if (kv.failReads) throw new Error('KV LIST failed')
      const keys = [...data.entries()].filter(([name]) => name.startsWith(prefix)).slice(0, limit).map(([name, entry]) => ({ name, metadata: entry.metadata }))
      return { keys, list_complete: true }
    },
  }
  return kv
}

test('watchdog: KV trouble degrades to clear answers instead of a 500', async () => {
  await quietly(async () => {
    const kv = flakyKv()
    const env = { ...DEMO, ALERTS_KV: kv }
    const state = {}
    const fetchFn = marketMock(state)
    const wallet = await makeWallet()

    // Past the daily write limit, sign-in still works: the used-nonce marker is skipped and logged.
    kv.failWrites = true
    const signedIn = await signIn(env, fetchFn, wallet)
    assert.equal(signedIn.status, 200)
    const { token } = await signedIn.json()
    const refused = await call(env, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, type: 'PRICE_ABOVE', threshold: 1 } })
    assert.equal(refused.status, 503)
    assert.equal((await refused.json()).code, 'storage_unavailable')

    kv.failWrites = false
    assert.equal((await call(env, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: SKR, type: 'PRICE_ABOVE', threshold: 1 } })).status, 201)

    // The rule fires while writes are refused: the check still returns the alert, and the feed still has it.
    kv.failWrites = true
    state.price = 2
    setClock(5 * MIN)
    const check = await (await call(env, fetchFn, 'POST', '/v1/alerts/check', { token })).json()
    assert.equal(check.events.length, 1)
    const feed = await (await call(env, fetchFn, 'GET', '/v1/alerts/events', { token })).json()
    assert.equal(feed.events.length, 1)

    // Reads failing: 503 for the list, and the cron logs and moves on.
    kv.failReads = true
    const list = await call(env, fetchFn, 'GET', '/v1/alerts', { token })
    assert.equal(list.status, 503)
    assert.equal((await list.json()).code, 'storage_unavailable')
    assert.equal((await cron(env, fetchFn)).wallets, 0)
  })
})

test('stamp: sponsorship is counted when a stamp is sent, not when it is prepared, under a global daily cap', async () => {
  const relayer = await makeWallet()
  const wallet = await makeWallet()
  // A second wallet: two stamps of one wallet prepared in the same second are the same transaction, and sending it
  // again is a retry, not a second stamp.
  const other = await makeWallet()
  const env = { ...DEMO, STAMP_RELAYER_SECRET_KEY: relayer.secretBase58, STAMP_GLOBAL_DAILY_CAP: '1' }
  const fetchFn = mockFetch()
  const prepare = async (extra = {}, signer = wallet) => (await call(env, fetchFn, 'POST', '/v1/stamp/prepare', { body: { wallet: signer.address, mint: SKR, cluster: 'devnet', ...extra } })).json()
  const signedCopy = async (stamp, signer = wallet) => {
    const wire = base64ToBytes(stamp.transaction)
    const { message } = decodeWireTransaction(wire)
    const signed = new Uint8Array(wire)
    signed.set(await signer.sign(message), 1 + 64)
    return b64(signed)
  }

  const writes = memoryStoreWritesForTests()
  const first = await prepare()
  const second = await prepare({}, other)
  assert.equal(first.sponsored, true)
  assert.equal(second.sponsored, true)
  const selfPaid = await prepare({ selfPay: true })
  assert.equal(selfPaid.sponsored, false)
  assert.equal(memoryStoreWritesForTests(), writes, 'preparing writes nothing')

  const sent = await call(env, fetchFn, 'POST', '/v1/stamp/submit', { body: { transaction: await signedCopy(first), ticket: first.ticket } })
  assert.equal(sent.status, 200)
  assert.equal(memoryStoreWritesForTests(), writes + 1, 'one write per sponsored stamp sent')

  // The global cap of one is used up: a ticket prepared earlier cannot be cashed in, and new stamps are self-paid.
  const late = await call(env, fetchFn, 'POST', '/v1/stamp/submit', { body: { transaction: await signedCopy(second, other), ticket: second.ticket } })
  assert.equal(late.status, 429)
  assert.equal((await late.json()).code, 'stamp_quota')
  const next = await prepare()
  assert.equal(next.sponsored, false)
  assert.equal(next.feePayer, wallet.address)
})

test('watchdog: rejects VERDICT_WORSENS on an already High-risk token while allowing liquidity rules, and flags legacy High-risk verdict rules', async () => {
  const highRiskMint = '2Q1vCw4hD1x5Q1y3z7N8b9C2d3E4f5G6h7J8k9Qpeyo2'
  const fetchFn = mockFetch({
    cg: (c) => {
      if (c.path.endsWith(`/tokens/${highRiskMint}`)) {
        const token = fixture('fx_skr_token.json')
        token.data.attributes.address = highRiskMint
        token.data.attributes.coingecko_coin_id = null
        token.data.attributes.total_reserve_in_usd = '108.12'
        token.data.attributes.price_usd = '0.0203'
        return jsonResponse(token)
      }
      if (c.path.endsWith(`/tokens/${highRiskMint}/info`)) {
        const info = fixture('fx_skr_info.json')
        info.data.attributes.coingecko_coin_id = null
        info.data.attributes.gt_verified = false
        info.data.attributes.holders.distribution_percentage.top_10 = '100'
        return jsonResponse(info)
      }
      if (c.path.endsWith(`/tokens/${highRiskMint}/pools`)) return jsonResponse(fixture('fx_skr_pools.json'))
      return undefined
    },
  })
  const wallet = await makeWallet()
  const { token } = await (await signIn(DEMO, fetchFn, wallet)).json()

  // Creating VERDICT_WORSENS on a High-risk token is refused with 409 condition_already_met and names its short address.
  const denied = await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: highRiskMint, type: 'VERDICT_WORSENS' } })
  assert.equal(denied.status, 409)
  const deniedBody = await denied.json()
  assert.equal(deniedBody.code, 'condition_already_met')
  assert.match(deniedBody.error, /2Q1v…eyo2/)
  assert.match(deniedBody.error, /already rated High risk/)

  // Monitoring liquidity drop on the exact same High-risk token succeeds.
  const ok = await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: highRiskMint, type: 'LIQUIDITY_DROP_PCT', threshold: 25 } })
  assert.equal(ok.status, 201)

  // A pre-existing legacy VERDICT_WORSENS rule starting at DANGER is detected and flagged in listAlerts + schedule is reported.
  const store = getStore(DEMO)
  const legacyDead = {
    id: 'dead-high-verdict',
    wallet: wallet.address,
    mint: highRiskMint,
    symbol: 'SKR',
    imageUrl: null,
    type: 'VERDICT_WORSENS',
    threshold: 0,
    baseline: { priceUsd: 0.0203, liquidityUsd: 108.12, verdict: 'DANGER' },
    enabled: true,
    createdAt: new Date(NOON).toISOString(),
    lastCheckedAt: null,
    lastTriggeredAt: null,
    lastValue: 3,
    armed: true,
  }
  const existing = JSON.parse(await store.get(`alerts:${wallet.address}`))
  await store.put(`alerts:${wallet.address}`, JSON.stringify([legacyDead, ...existing]))

  const listed = await (await call(DEMO, fetchFn, 'GET', '/v1/alerts', { token })).json()
  const flagged = listed.alerts.find((r) => r.id === 'dead-high-verdict')
  assert.ok(flagged.ineffectiveReason, 'legacy High-risk verdict rule carries an ineffective warning')
  assert.equal(ineffectiveReasonFor(existing[0]), null)
  assert.equal(listed.schedule.marketCheckMinutes, 5)
  assert.equal(listed.schedule.deepScanMinutes, 15)
  assert.equal(listed.schedule.deepScansPerRound, 2)
  assert.equal(listed.schedule.queuedDeepScanMints, 1)
  assert.equal(listed.schedule.estimatedDeepScanMinutes, 15)
  assert.equal(listed.schedule.sharedDeepScanBudget, true)
  assert.equal(typeof listed.schedule.lastSuccessfulCheckAt === 'string' || listed.schedule.lastSuccessfulCheckAt === null, true)

  // Test alert body carries the short mint address so lookalikes stay distinguishable.
  const testEvt = await (await call(DEMO, fetchFn, 'POST', '/v1/alerts/test', { token, body: { mint: highRiskMint } })).json()
  assert.equal(testEvt.events[0].mint, highRiskMint)
  assert.match(testEvt.events[0].body, /2Q1v…eyo2/)
})

test('watchdog: legacy High-risk verdict rule recovers on complete improvement and alerts on subsequent worsening', () => {
  // Exact replay of the review sequence: High -> Low -> Caution -> High every 3 hours.
  const t0 = NOON
  let rule = {
    id: 'r-high',
    wallet: 'w',
    mint: '2Q1vCw4hD1x5Q1y3z7N8b9C2d3E4f5G6h7J8k9Qpeyo2',
    symbol: 'SKR',
    imageUrl: null,
    type: 'VERDICT_WORSENS',
    threshold: 0,
    baseline: { priceUsd: 0.02, liquidityUsd: 108, verdict: 'DANGER' },
    enabled: true,
    createdAt: new Date(t0).toISOString(),
    lastCheckedAt: null,
    lastTriggeredAt: null,
    lastValue: null,
    armed: true,
  }
  const reading = (verdict, at) => ({
    at,
    priceUsd: 0.02,
    liquidityUsd: 108,
    xrayAt: at,
    top10Pct: 50,
    sellPct: 40,
    verdict,
    complete: true,
    summary: 'Complete scan.',
  })

  const sequence = ['DANGER', 'SAFE', 'CAUTION', 'DANGER']
  const events = []
  let baselineChanges = 0
  for (let i = 0; i < sequence.length; i++) {
    const at = t0 + (i + 1) * 3 * 3600_000
    const res = evaluateReading(rule, reading(sequence[i], at), at)
    if (res.event) events.push(res.event)
    if (res.change?.baseline) baselineChanges++
    if (res.change) rule = { ...rule, ...res.change }
  }
  assert.equal(baselineChanges, 3, 'recovered to SAFE, then stepped to CAUTION and DANGER')
  assert.equal(events.length, 2, 'fired on SAFE->CAUTION and CAUTION->DANGER')
  assert.match(events[0].body, /2Q1v…eyo2.*Low risk to Caution/)
  assert.match(events[1].body, /2Q1v…eyo2.*Caution to High risk/)
})

test('watchdog: LIQUIDITY_DROP_PCT with null/zero initial liquidity reports pending baseline until first positive reading, then arms and fires on drop', async () => {
  const t0 = NOON
  let rule = {
    id: 'r-null-liq',
    wallet: 'w',
    mint: '2Q1vCw4hD1x5Q1y3z7N8b9C2d3E4f5G6h7J8k9Qpeyo2',
    symbol: 'SKR',
    imageUrl: null,
    type: 'LIQUIDITY_DROP_PCT',
    threshold: 25,
    baseline: { priceUsd: 0.02, liquidityUsd: null, verdict: 'DANGER' },
    enabled: true,
    createdAt: new Date(t0).toISOString(),
    lastCheckedAt: null,
    lastTriggeredAt: null,
    lastValue: null,
    armed: true,
  }
  assert.match(pendingBaselineReasonFor(rule), /Waiting for first positive liquidity reading/)

  const mkReading = (liquidityUsd, at) => ({
    at,
    priceUsd: 0.02,
    liquidityUsd,
    xrayAt: at,
    top10Pct: 100,
    sellPct: 50,
    verdict: 'DANGER',
    complete: true,
    summary: 'Thin pool.',
  })

  // Step 1: null -> still waiting, no useless write
  const s1 = evaluateReading(rule, mkReading(null, t0 + 3 * 3600_000), t0 + 3 * 3600_000)
  assert.equal(s1.event, null)
  assert.equal(s1.change, null)
  assert.ok(pendingBaselineReasonFor(rule))

  // Step 2: 0 -> still waiting (0 is not a positive baseline), no useless write
  const s2 = evaluateReading(rule, mkReading(0, t0 + 6 * 3600_000), t0 + 6 * 3600_000)
  assert.equal(s2.event, null)
  assert.equal(s2.change, null)
  assert.ok(pendingBaselineReasonFor(rule))

  // Step 3: 100 -> first positive reading establishes baseline and clears pendingBaselineReason
  const s3 = evaluateReading(rule, mkReading(100, t0 + 9 * 3600_000), t0 + 9 * 3600_000)
  assert.equal(s3.event, null)
  assert.equal(s3.change.baseline.liquidityUsd, 100)
  rule = { ...rule, ...s3.change }
  assert.equal(pendingBaselineReasonFor(rule), null, 'active once positive baseline arrives')

  // Step 4: 70 -> 30% drop >= 25% threshold fires
  const s4 = evaluateReading(rule, mkReading(70, t0 + 12 * 3600_000), t0 + 12 * 3600_000)
  assert.ok(s4.event)
  assert.equal(s4.value, 30)
  assert.equal(s4.change.baseline.liquidityUsd, 70)

  // End-to-end API listAlerts exposes pendingBaselineReason and lastSuccessfulCheckAt
  const noLiqMint = '3R2wDx5iE2y6R2z4A8P9c3D4e5F6g7H8j9K1m2Rqfzp3'
  const fetchFn = mockFetch({
    cg: (c) => {
      if (c.path.endsWith(`/tokens/${noLiqMint}`)) {
        const token = fixture('fx_skr_token.json')
        token.data.attributes.address = noLiqMint
        token.data.attributes.total_reserve_in_usd = null
        token.data.attributes.price_usd = '0.02'
        return jsonResponse(token)
      }
      if (c.path.endsWith(`/tokens/${noLiqMint}/info`)) return jsonResponse(fixture('fx_skr_info.json'))
      if (c.path.endsWith(`/tokens/${noLiqMint}/pools`)) return jsonResponse(fixture('fx_skr_pools.json'))
      return undefined
    },
  })
  const wallet = await makeWallet()
  const { token } = await (await signIn(DEMO, fetchFn, wallet)).json()
  const created = await call(DEMO, fetchFn, 'POST', '/v1/alerts', { token, body: { mint: noLiqMint, type: 'LIQUIDITY_DROP_PCT', threshold: 25 } })
  assert.equal(created.status, 201)
  const listed = await created.json()
  assert.match(listed.alerts[0].pendingBaselineReason, /Waiting for first positive liquidity reading/)
  assert.equal(listed.schedule.sharedDeepScanBudget, true)
  assert.ok(listed.schedule.lastSuccessfulCheckAt !== null, 'reading from creation populates lastSuccessfulCheckAt')
})

test('eventsSince includes equal-timestamp events (>= cutoff) so overlap polling never drops same-millisecond alerts', async () => {
  const fetchFn = mockFetch()
  const wallet = await makeWallet()
  const { token } = await (await signIn(DEMO, fetchFn, wallet)).json()
  const sent = await (await call(DEMO, fetchFn, 'POST', '/v1/alerts/test', { token, body: { mint: SKR } })).json()
  const at = sent.events[0].at

  const exact = await (await call(DEMO, fetchFn, 'GET', `/v1/alerts/events?since=${encodeURIComponent(at)}`, { token })).json()
  assert.equal(exact.events.length, 1)
  assert.equal(exact.events[0].id, sent.events[0].id)

  const later = new Date(Date.parse(at) + 1000).toISOString()
  const after = await (await call(DEMO, fetchFn, 'GET', `/v1/alerts/events?since=${encodeURIComponent(later)}`, { token })).json()
  assert.equal(after.events.length, 0)
})
