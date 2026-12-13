// MintLens Live hub: subscription bookkeeping against the upstream, fan-out to phones, caps, the daily
// budget, reconnects and idle shutdown. Fake sockets, storage and clock; no network.
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { LIVE_CLOSE, LIVE_LIMITS, LiveHub, openLive } from '../src/live.ts'
import { createCtx } from '../src/ctx.ts'
import { BONK, SKR, SKR_POOL, TEST_KEY, fixture, mockFetch, resetAll } from './helpers.mjs'

const F = fixture('live_frames.json')
const BONK_POOL = '5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9'
const DEV = 'FWSrgN416cyPsCDKCyiUrmWiVwDAz5ac5Y9MCtidQKsW'
const ENV = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'analyst' }
const START = Date.UTC(2026, 11, 9, 12, 0, 0)

class FakeSocket {
  constructor(name) {
    this.name = name
    this.sent = []
    this.closed = null
    this.listeners = {}
    this.attachment = null
  }
  send(data) {
    if (this.closed) throw new Error('closed')
    this.sent.push(data)
  }
  close(code, reason) {
    this.closed ??= { code, reason }
  }
  accept() {}
  addEventListener(type, fn) {
    ;(this.listeners[type] ??= []).push(fn)
  }
  emit(type, data) {
    for (const fn of this.listeners[type] ?? []) fn({ data })
  }
  serializeAttachment(v) {
    this.attachment = structuredClone(v)
  }
  deserializeAttachment() {
    return this.attachment
  }
  frames() {
    return this.sent.filter((s) => s !== 'pong').map((s) => JSON.parse(s))
  }
  types() {
    return this.frames().map((f) => f.type)
  }
}

function harness({ env = ENV, stored = undefined, connectFails = 0 } = {}) {
  let now = START
  const timers = []
  const accepted = []
  const store = new Map(stored ? [['budget', stored]] : [])
  const alarms = []
  const upstreams = []
  const keysUsed = []
  let failures = connectFails
  const state = {
    acceptWebSocket(ws, tags) {
      ws.tags = tags
      accepted.push(ws)
    },
    getWebSockets: () => accepted.filter((ws) => !ws.closed),
    storage: {
      get: async (k) => structuredClone(store.get(k)),
      put: async (k, v) => void store.set(k, structuredClone(v)),
      setAlarm: async (t) => void alarms.push(t),
    },
  }
  const deps = {
    now: () => now,
    random: () => 0.5,
    setTimer: (fn, ms) => {
      const t = { fn, at: now + ms, done: false }
      timers.push(t)
      return t
    },
    clearTimer: (t) => {
      t.done = true
    },
    pair: () => [new FakeSocket('client'), new FakeSocket('server')],
    upgrade: (client) => {
      const res = new Response(null, { status: 200, headers: { 'x-upgraded': 'websocket' } })
      res.client = client
      return res
    },
    connectUpstream: async (key) => {
      keysUsed.push(key)
      if (failures > 0) {
        failures--
        throw new Error('refused')
      }
      const ws = new FakeSocket(`upstream${upstreams.length}`)
      upstreams.push(ws)
      return ws
    },
  }
  const hub = new LiveHub(state, env, deps)
  const h = {
    hub,
    state,
    store,
    alarms,
    upstreams,
    keysUsed,
    get up() {
      return upstreams.at(-1)
    },
    advance(ms) {
      now += ms
      for (const t of timers) if (!t.done && t.at <= now) {
        t.done = true
        t.fn()
      }
    },
    now: () => now,
    async connect({ mint = BONK, pool = BONK_POOL, base = '1', ip = '1.1.1.1' } = {}) {
      const before = accepted.length
      const pairCount = { server: null }
      const origPair = deps.pair
      deps.pair = () => {
        const p = origPair()
        pairCount.server = p[1]
        return p
      }
      const res = await hub.fetch(
        new Request(`https://live-hub/connect?mint=${mint}&pool=${pool}&base=${base}`, { headers: { Upgrade: 'websocket', 'X-Live-Client': ip } }),
      )
      deps.pair = origPair
      await settle()
      assert.equal(res.headers.get('x-upgraded'), 'websocket')
      return { phone: pairCount.server, accepted: accepted.length > before }
    },
    /** Upstream handshake: welcome, then every channel the hub subscribed to is confirmed. */
    async handshake() {
      await settle()
      h.up.emit('message', F.welcome)
      for (const frame of [...h.up.sent]) {
        const m = JSON.parse(frame)
        if (m.command === 'subscribe') h.up.emit('message', JSON.stringify({ type: 'confirm_subscription', identifier: m.identifier }))
      }
    },
  }
  return h
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

/** Upstream frames as readable lines: `subscribe OnchainTrade`, `set_pools 5zpy`. */
function upstreamLog(ws) {
  return ws.sent.map((f) => {
    const m = JSON.parse(f)
    const channel = JSON.parse(m.identifier).channel
    if (m.command !== 'message') return `${m.command} ${channel}`
    const d = JSON.parse(m.data)
    return `${d.action} ${(d['network_id:token_addresses'] ?? d['network_id:pool_addresses']).map((a) => a.slice(7, 11)).join(',')}`
  })
}

const ping = (h) => h.up.emit('message', F.ping)

beforeEach(() => resetAll())

test('a phone gets hello and status; the hub subscribes G1, G5 and G2 once the server welcomes it', async () => {
  const h = harness()
  const { phone, accepted } = await h.connect()
  assert.equal(accepted, true)
  assert.deepEqual(phone.tags, [BONK_POOL])
  const [hello, status] = phone.frames()
  assert.equal(hello.type, 'hello')
  assert.equal(hello.pool, BONK_POOL)
  assert.equal(hello.attribution, 'Live data from CoinGecko')
  assert.equal(hello.sessionEndsAt - hello.since, LIVE_LIMITS.sessionMs)
  assert.deepEqual(status, { type: 'status', state: 'connecting', trades: 'on' })
  assert.deepEqual(h.keysUsed, [TEST_KEY])

  assert.deepEqual(h.up.sent, [], 'nothing before the welcome')
  await h.handshake()
  assert.deepEqual(upstreamLog(h.up), [
    'subscribe OnchainSimpleTokenPrice',
    'subscribe OnchainTrade',
    'subscribe OnchainPoolStats',
    'set_tokens DezX',
    'set_pools 5zpy',
    'set_pools 5zpy',
  ])
  assert.deepEqual(phone.frames().at(-1), { type: 'status', state: 'live', trades: 'on' })
})

test('stream frames reach the phone as ticks, trades and an insider alarm', async () => {
  const h = harness()
  const { phone } = await h.connect()
  await h.handshake()
  phone.sent.length = 0
  h.hub.webSocketMessage(phone, JSON.stringify({ type: 'watch', dev: DEV, holders: [] }))
  await settle()
  assert.deepEqual(phone.attachment.insiders, { dev: DEV, holders: [] }, 'kept across hibernation')

  h.up.emit('message', F.g1Bonk)
  const tick = phone.frames().find((f) => f.type === 'tick')
  assert.equal(tick.liq0, 188298)
  h.up.emit('message', F.g5Bonk)
  assert.equal(phone.frames().filter((f) => f.type === 'tick').length, 1, 'ticks are at most one a second')
  h.advance(LIVE_LIMITS.tickMs)
  const second = phone.frames().filter((f) => f.type === 'tick')[1]
  assert.deepEqual(second.m5, { b: 3, s: 6, bv: 123, sv: 107, traders: 8 }, 'the trailing tick carries the stats')

  // The recorded sell came from DEV; give it a fresh timestamp so it is not the stale replay.
  h.up.emit('message', F.g2BonkSell.replace('1796838955000', String(h.now())).replace('8.390270947738365', '640.5'))
  const alarm = phone.frames().find((f) => f.type === 'alarm')
  assert.equal(alarm.reason, 'insider_sell')
  assert.equal(alarm.numbers.who, 'dev')
  const trade = phone.frames().find((f) => f.type === 'trade')
  assert.deepEqual(trade.tags, ['dev'])
  assert.equal(phone.sent.includes('pong'), false)
  h.hub.webSocketMessage(phone, 'ping')
  await settle()
  assert.equal(phone.sent.at(-1), 'pong')
})

test('the last phone leaving drops G2 at once, G1/G5 after the grace, then closes the upstream', async () => {
  const h = harness()
  const { phone } = await h.connect()
  await h.handshake()
  h.up.sent.length = 0
  await h.hub.webSocketClose(phone, 1000)
  assert.deepEqual(upstreamLog(h.up), ['unset_pools 5zpy'], 'trades stop the moment nobody watches')

  h.advance(10_000)
  ping(h)
  assert.deepEqual(upstreamLog(h.up), ['unset_pools 5zpy'], 'price and stats stay through the grace')

  // A phone coming back inside the grace keeps the session baseline and turns trades back on.
  const back = await h.connect()
  assert.deepEqual(upstreamLog(h.up).at(-1), 'set_pools 5zpy')
  await h.hub.webSocketClose(back.phone, 1000)

  h.advance(LIVE_LIMITS.watchGraceMs)
  ping(h)
  assert.deepEqual(upstreamLog(h.up).slice(-2), ['unset_tokens DezX', 'unset_pools 5zpy'])
  assert.equal(h.up.closed, null)
  h.advance(LIVE_LIMITS.upstreamIdleMs)
  ping(h)
  assert.deepEqual(h.up.closed, { code: 1000, reason: 'idle' })
  assert.equal(h.hub.stats().upstream, 'closed')
})

test('two phones on one token share the watch; insiders from both are matched', async () => {
  const h = harness()
  const a = await h.connect({ ip: '1.1.1.1' })
  const b = await h.connect({ ip: '2.2.2.2' })
  await h.handshake()
  assert.equal(upstreamLog(h.up).filter((l) => l.startsWith('set_pools')).length, 2, 'one G5 and one G2 set, not per phone')
  h.hub.webSocketMessage(b.phone, JSON.stringify({ type: 'watch', dev: null, holders: [DEV] }))
  await settle()
  h.up.emit('message', F.g2BonkSell.replace('1796838955000', String(h.now())).replace('8.390270947738365', '99'))
  for (const p of [a.phone, b.phone]) assert.equal(p.frames().find((f) => f.type === 'trade').rank, 1)
  h.up.sent.length = 0
  await h.hub.webSocketClose(a.phone, 1000)
  assert.deepEqual(h.up.sent, [], 'G2 stays while one phone remains')
})

test('admission caps: bad address, per-IP limit, per-watch limit and watch limit', async () => {
  const h = harness()
  const bad = await h.connect({ mint: 'nope' })
  assert.equal(bad.accepted, false)
  assert.deepEqual(bad.phone.frames()[0].reason, 'bad_request')
  assert.equal(bad.phone.closed.code, LIVE_CLOSE.bad_request)

  for (let i = 0; i < LIVE_LIMITS.maxPhonesPerIp; i++) assert.equal((await h.connect({ ip: '9.9.9.9' })).accepted, true)
  const extra = await h.connect({ ip: '9.9.9.9' })
  assert.equal(extra.accepted, false)
  assert.equal(extra.phone.closed.code, LIVE_CLOSE.too_many)

  for (let i = LIVE_LIMITS.maxPhonesPerIp; i < LIVE_LIMITS.maxPhonesPerWatch; i++) await h.connect({ ip: `10.0.0.${i}` })
  const full = await h.connect({ ip: '10.0.1.1' })
  assert.equal(full.phone.closed.code, LIVE_CLOSE.busy)
})

test('a full hub makes room by ending the longest-idle watch, and refuses when none is idle', async () => {
  const h = harness()
  const mints = Array.from({ length: LIVE_LIMITS.maxWatches }, (_, i) => `${'1'.repeat(31)}${'ABCDEFGHJKLMNPQRSTUVWXYZabcdefgh'[i]}`)
  const phones = []
  for (const [i, mint] of mints.entries()) phones.push((await h.connect({ mint, pool: mint, ip: `10.1.${i}.1` })).phone)
  const refused = await h.connect({ mint: SKR, pool: SKR_POOL, ip: '10.9.9.9' })
  assert.equal(refused.phone.closed.code, LIVE_CLOSE.busy)
  await h.hub.webSocketClose(phones[3], 1000)
  assert.equal((await h.connect({ mint: SKR, pool: SKR_POOL, ip: '10.9.9.9' })).accepted, true)
  assert.equal(h.hub.stats().watches, LIVE_LIMITS.maxWatches)
})

test('live is refused without a key, on a Demo key, or when switched off', async () => {
  for (const env of [{}, { ...ENV, COINGECKO_API_TIER: 'demo' }, { ...ENV, LIVE: 'off' }]) {
    const h = harness({ env })
    const { phone, accepted } = await h.connect()
    assert.equal(accepted, false)
    assert.equal(phone.frames()[0].reason, 'live_unavailable')
    assert.equal(phone.closed.code, LIVE_CLOSE.live_unavailable)
    assert.deepEqual(h.keysUsed, [])
  }
})

test("the daily duration budget refuses new phones and ends open ones; it resets at 00:00 UTC", async () => {
  const day = new Date(START).toISOString().slice(0, 10)
  const spent = harness({ stored: { day, upstreamSeconds: LIVE_LIMITS.dailyUpstreamSeconds, messages: 0, dataMessages: 0 } })
  const refused = await spent.connect()
  assert.equal(refused.phone.frames()[0].reason, 'live_budget')

  const h = harness({ env: { ...ENV, LIVE_DAILY_UPSTREAM_SECONDS: '120' } })
  const { phone } = await h.connect()
  await h.handshake()
  h.advance(60_000)
  ping(h)
  assert.equal(phone.closed, null)
  assert.equal(h.store.get('budget').upstreamSeconds, 60, 'saved at most once a minute')
  h.advance(60_000)
  ping(h)
  assert.equal(phone.closed.code, LIVE_CLOSE.live_budget)

  const yesterday = harness({ stored: { day: '2026-12-08', upstreamSeconds: 1e9, messages: 0, dataMessages: 0 } })
  assert.equal((await yesterday.connect()).accepted, true)
})

test('the daily message budget turns G2 off but keeps price and stats', async () => {
  const h = harness({ env: { ...ENV, LIVE_DAILY_DATA_MESSAGES: '3' } })
  const { phone } = await h.connect()
  await h.handshake()
  h.up.sent.length = 0
  h.up.emit('message', F.g1Bonk)
  h.up.emit('message', F.g5Bonk)
  h.up.emit('message', F.g1Bonk)
  assert.deepEqual(upstreamLog(h.up), ['unset_pools 5zpy'])
  assert.deepEqual(phone.frames().at(-1), { type: 'status', state: 'live', trades: 'off' })

  // Twice the allowance is a hard stop for the day.
  for (let i = 0; i < 3; i++) h.up.emit('message', F.g5Bonk)
  assert.equal(phone.closed.code, LIVE_CLOSE.live_budget)
  assert.deepEqual(h.up.closed, { code: 1000, reason: 'idle' })
  assert.equal((await h.connect({ ip: '7.7.7.7' })).phone.frames()[0].reason, 'live_budget')
})

test('a phone sending too much is cut off; a session ends after 30 minutes', async () => {
  const h = harness()
  const { phone } = await h.connect()
  for (let i = 0; i < LIVE_LIMITS.phoneFramesPer10s + 1; i++) await h.hub.webSocketMessage(phone, 'ping')
  assert.equal(phone.closed.code, LIVE_CLOSE.rate_limited)

  const other = await h.connect({ ip: '3.3.3.3' })
  await h.handshake()
  h.advance(LIVE_LIMITS.sessionMs)
  ping(h)
  assert.equal(other.phone.frames().at(-1).reason, 'session_limit')
  assert.equal(other.phone.closed.code, LIVE_CLOSE.session_limit)
})

test('a busy pool forwards a few trades a second plus every large one, and counts the rest', async () => {
  const h = harness()
  const { phone } = await h.connect()
  await h.handshake()
  phone.sent.length = 0
  const fresh = String(h.now())
  for (let i = 0; i < 20; i++) h.up.emit('message', F.g2BonkBuy.replace('1796838963000', fresh).replace('63JGw6', `t${i}x`))
  h.up.emit('message', F.g2BonkBuy.replace('1796838963000', fresh).replace('63JGw6', 'whale').replace('0.061748916669262036', '25000'))
  const trades = phone.frames().filter((f) => f.type === 'trade')
  assert.equal(trades.length, LIVE_LIMITS.tradesBurst + 1)
  assert.equal(trades.at(-1).usd, 25000)
  h.up.emit('message', F.g1Bonk)
  assert.equal(phone.frames().find((f) => f.type === 'tick').skipped, 20 - LIVE_LIMITS.tradesBurst)
})

test('a pool streaming too many trades loses G2 for a while (credit guard)', async () => {
  const h = harness()
  const { phone } = await h.connect()
  await h.handshake()
  h.up.sent.length = 0
  for (let i = 0; i <= LIVE_LIMITS.g2PerMinute; i++) h.up.emit('message', F.g2BonkBuy.replace('63JGw6', `t${i}x`))
  assert.deepEqual(upstreamLog(h.up), ['unset_pools 5zpy'])
  assert.equal(phone.frames().filter((f) => f.type === 'status').at(-1).trades, 'paused')
  h.advance(LIVE_LIMITS.g2PauseMs)
  ping(h)
  assert.deepEqual(upstreamLog(h.up).at(-1), 'set_pools 5zpy')
})

test('an upstream drop reconnects with backoff and subscribes everything again', async () => {
  const h = harness()
  const { phone } = await h.connect()
  await h.handshake()
  const first = h.up
  first.emit('close')
  assert.deepEqual(phone.frames().at(-1), { type: 'status', state: 'reconnecting', trades: 'on' })
  assert.equal(h.alarms.at(-1) - h.now(), 1000, 'first retry after about a second')
  await h.hub.alarm()
  await settle()
  assert.notEqual(h.up, first)
  await h.handshake()
  assert.deepEqual(upstreamLog(h.up).filter((l) => l.startsWith('set_')), ['set_tokens DezX', 'set_pools 5zpy', 'set_pools 5zpy'])
  assert.equal(phone.frames().at(-1).state, 'live')
})

test('after repeated connect failures phones are told the stream is down', async () => {
  const h = harness({ connectFails: 99 })
  const { phone } = await h.connect()
  await settle()
  for (let i = 0; i < LIVE_LIMITS.maxReconnects; i++) {
    await h.hub.alarm()
    await settle()
  }
  assert.equal(phone.frames().at(-1).reason, 'upstream_down')
  assert.equal(phone.closed.code, LIVE_CLOSE.upstream_down)
  const gaps = h.alarms.map((t) => t - h.now())
  assert.deepEqual(gaps, [1000, 2000, 4000, 8000, 16000, 32000])
})

test('a refusal by CoinGecko ends every phone and keeps new ones out for a while', async () => {
  const h = harness()
  const { phone } = await h.connect()
  await h.handshake()
  h.up.emit('message', JSON.stringify({ type: 'disconnect', reason: 'unauthorized', reconnect: false }))
  assert.equal(phone.closed.code, LIVE_CLOSE.live_unavailable)
  assert.equal((await h.connect({ ip: '4.4.4.4' })).accepted, false)
  h.advance(LIVE_LIMITS.unavailableMs)
  assert.equal((await h.connect({ ip: '4.4.4.4' })).accepted, true)
})

test('after hibernation the hub rebuilds its watches from the phone attachments', async () => {
  const h = harness()
  const { phone } = await h.connect()
  await h.hub.webSocketMessage(phone, JSON.stringify({ type: 'watch', dev: DEV, holders: [] }))
  const revived = new LiveHub(h.state, ENV, { ...h.hub.deps, connectUpstream: async () => new FakeSocket('revived') })
  assert.equal(revived.stats().watches, 1)
  assert.equal(revived.stats().phones, 1)
})

test('the API key is only ever handed to the upstream connect, never sent or reported', async () => {
  const h = harness()
  const { phone } = await h.connect()
  await h.handshake()
  h.up.emit('message', F.g1Bonk)
  h.up.emit('message', F.g2BonkSell)
  const everything = [...phone.sent, ...h.up.sent, JSON.stringify(h.hub.stats()), JSON.stringify([...h.store.values()])].join('\n')
  assert.equal(everything.includes(TEST_KEY), false)
  assert.deepEqual(h.keysUsed, [TEST_KEY])
})

test('openLive resolves the main pool and hands the upgrade to the hub', async () => {
  const forwarded = []
  const env = {
    ...ENV,
    LIVE_HUB: {
      idFromName: (name) => name,
      get: (id) => ({ fetch: async (req) => (forwarded.push({ id, url: req.url, upgrade: req.headers.get('Upgrade'), ip: req.headers.get('X-Live-Client') }), new Response('ok')) }),
    },
  }
  const fetchFn = mockFetch()
  const ctx = createCtx(env, fetchFn)
  const upgrade = new Request(`https://api/v1/live/${SKR}`, { headers: { Upgrade: 'websocket' } })
  assert.equal((await openLive(upgrade, ctx, SKR, '5.5.5.5')).status, 200)
  const [call] = forwarded
  assert.equal(call.id, 'hub')
  assert.equal(call.upgrade, 'websocket')
  assert.equal(call.ip, '5.5.5.5')
  const url = new URL(call.url)
  assert.equal(url.searchParams.get('mint'), SKR)
  assert.equal(url.searchParams.get('pool'), SKR_POOL)
  assert.equal(url.searchParams.get('base'), '1')

  assert.equal((await openLive(new Request('https://api/x'), ctx, SKR, 'x')).status, 426)
  assert.equal((await openLive(upgrade, ctx, 'bad', 'x')).status, 400)
  assert.equal((await openLive(upgrade, createCtx(ENV, fetchFn), SKR, 'x')).status, 503)
})
