// node --test scripts/notifications.test.mjs (Node 24). Tests lookalike short-address notifications, 6-event batch summary, and disabled permissions.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const LISTED_SKR = 'SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3'
const FAKE_SKR = '2Q1vCw4hD1x5Q1y3z7N8b9C2d3E4f5G6h7J8k9Qpeyo2'
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

function load(path, modules) {
  const source = readFileSync(new URL('../src/' + path + '.ts', import.meta.url), 'utf8')
  const exports = {}
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  runInNewContext(outputText, { exports, require: (id) => modules[id], Date, Set, Map })
  return exports
}

function setup({
  granted = true,
  events = [],
  onSchedule = null,
  permissionState = null,
  walletRef = null,
  onStorageSet = null,
  initialStorage = null,
  presentedNotifications = null,
  scheduledNotifications = null,
  delayEventsMs = 0,
} = {}) {
  const scheduled = []
  const sinceCalls = []
  let cursor = ''
  let cursors = {}
  const mem = new Map(initialStorage ? Object.entries(initialStorage) : [])
  const Notifications = {
    AndroidImportance: { HIGH: 4, MAX: 5 },
    AndroidNotificationVisibility: { PUBLIC: 1 },
    setNotificationHandler: () => undefined,
    setNotificationChannelAsync: async () => undefined,
    setNotificationCategoryAsync: async () => undefined,
    getPermissionsAsync: async () => {
      if (permissionState) return permissionState()
      return { granted, canAskAgain: !granted }
    },
    requestPermissionsAsync: async () => ({ granted }),
    getPresentedNotificationsAsync: async () => (presentedNotifications ? presentedNotifications() : []),
    getAllScheduledNotificationsAsync: async () => (scheduledNotifications ? scheduledNotifications() : []),
    scheduleNotificationAsync: async (req) => {
      if (onSchedule) onSchedule(req)
      scheduled.push(req)
      return req.identifier ?? `id-${scheduled.length}`
    },
  }
  const modules = {
    'expo-background-task': {
      BackgroundTaskResult: { Success: 1, Failed: 2 },
      BackgroundTaskStatus: { Available: 2 },
      getStatusAsync: async () => 2,
      registerTaskAsync: async () => undefined,
      unregisterTaskAsync: async () => undefined,
    },
    'expo-notifications': Notifications,
    'expo-task-manager': {
      defineTask: () => undefined,
      isTaskRegisteredAsync: async () => false,
    },
    '@/lib/api/client': {
      api: {
        checkAlerts: async () => ({ checkedAt: new Date().toISOString(), checked: 1, events: [] }),
        alertEvents: async (_token, since) => {
          sinceCalls.push(since ?? null)
          if (delayEventsMs > 0) await new Promise((resolve) => setTimeout(resolve, delayEventsMs))
          return { checkedAt: new Date().toISOString(), checked: 0, events }
        },
      },
    },
    '@/lib/app-state': { runHeadless: (fn) => fn() },
    '@/lib/config': { USDC_MINT },
    '@/lib/home-surfaces': { refreshHomeSurfaces: async () => undefined },
    '@/lib/storage': {
      $alertCursor: { get: () => cursor, set: (v) => (cursor = v) },
      $alertCursors: { get: () => cursors, set: (v) => (cursors = v) },
      $alertWallet: walletRef ?? { get: () => 'wallet-1' },
      getSession: () => ({ token: 'tok', expiresAt: new Date(Date.now() + 3600_000).toISOString() }),
      storage: {
        getString: (k) => mem.get(k),
        set: (k, v) => {
          if (onStorageSet) onStorageSet(k, v)
          mem.set(k, v)
        },
      },
    },
  }
  modules['@/lib/format'] = load('lib/format', modules)
  const notif = load('lib/notifications', modules)
  return { ...notif, scheduled, sinceCalls, getCursor: () => cursor, storageSnapshot: () => Object.fromEntries(mem) }
}

function makeEvent(id, mint, symbol, type, at, extra = {}) {
  return {
    id,
    ruleId: `rule-${id}`,
    wallet: 'wallet-1',
    mint,
    symbol,
    type,
    title: `${symbol} alert ${id}`,
    body: `${symbol} changed`,
    value: 50,
    verdict: 'DANGER',
    at,
    ...extra,
  }
}

test('two same-ticker SKR events keep distinct short addresses, dual attribution, and exact return routes', () => {
  const n = setup()
  const listedEvt = makeEvent('1', LISTED_SKR, 'SKR', 'PRICE_BELOW', '2026-12-13T10:00:00.000Z')
  const fakeEvt = makeEvent('2', FAKE_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T10:01:00.000Z')

  const planned = n.planNotificationBatch([listedEvt, fakeEvt])
  assert.equal(planned.length, 2)
  assert.match(planned[0].title, /SKRb…ZhW3/)
  assert.match(planned[1].title, /2Q1v…eyo2/)
  assert.match(planned[0].body, /CoinGecko/)
  assert.match(planned[0].body, /GeckoTerminal/)
  assert.equal(planned[0].data.url, `mintlens://token/${LISTED_SKR}`)
  assert.equal(planned[1].data.url, `mintlens://token/${FAKE_SKR}`)

  const r1 = n.routeForResponse({
    actionIdentifier: 'open',
    notification: { request: { identifier: 'n1', content: { data: planned[0].data } } },
  })
  const r2 = n.routeForResponse({
    actionIdentifier: 'open',
    notification: { request: { identifier: 'n2', content: { data: planned[1].data } } },
  })
  assert.deepEqual({ ...r1 }, { kind: 'xray', mint: LISTED_SKR })
  assert.deepEqual({ ...r2 }, { kind: 'xray', mint: FAKE_SKR })
})

test('6 events arriving in one batch produce prioritized alerts plus a batch summary instead of dropping events', async () => {
  const batch = [
    makeEvent('e1', LISTED_SKR, 'SKR', 'PRICE_ABOVE', '2026-12-13T10:00:00.000Z', { verdict: 'SAFE' }),
    makeEvent('e2', FAKE_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T10:01:00.000Z', { verdict: 'DANGER' }),
    makeEvent('e3', 'Mint3333333333333333333333333333333333333333', 'AAA', 'PRICE_BELOW', '2026-12-13T10:02:00.000Z', {
      verdict: 'CAUTION',
    }),
    makeEvent(
      'e4',
      'Mint4444444444444444444444444444444444444444',
      'BBB',
      'VERDICT_WORSENS',
      '2026-12-13T10:03:00.000Z',
      { verdict: 'DANGER' },
    ),
    makeEvent(
      'e5',
      'Mint5555555555555555555555555555555555555555',
      'CCC',
      'SELL_PRESSURE_ABOVE_PCT',
      '2026-12-13T10:04:00.000Z',
      { verdict: 'CAUTION' },
    ),
    makeEvent(
      'e6',
      'Mint6666666666666666666666666666666666666666',
      'DDD',
      'TOP10_ABOVE_PCT',
      '2026-12-13T10:05:00.000Z',
      { verdict: 'CAUTION' },
    ),
  ]
  const n = setup({ granted: true, events: batch })
  const fresh = await n.pollAlerts({ evaluate: false })
  assert.equal(fresh.length, 6)
  assert.equal(n.getCursor(), '2026-12-13T10:05:00.000Z')
  // 3 prioritized individual notifications + 1 summary notification = 4 total
  assert.equal(n.scheduled.length, 4)

  // Both critical collapse events (e2 liquidity drop, e4 verdict DANGER) are in the highlighted 3.
  const individualIds = n.scheduled.slice(0, 3).map((item) => item.content.data.eventId)
  assert.ok(individualIds.includes('e2'), 'critical liquidity pull is highlighted')
  assert.ok(individualIds.includes('e4'), 'critical verdict drop is highlighted')

  const summary = n.scheduled[3]
  assert.equal(summary.content.title, '6 MintLens watchdog alerts')
  assert.match(summary.content.body, /SKR \(SKRb…ZhW3\)/)
  assert.match(summary.content.body, /SKR \(2Q1v…eyo2\)/)
  assert.match(summary.content.body, /3 more in Watchdogs/)
  assert.match(summary.content.body, /CoinGecko/)
  assert.match(summary.content.body, /GeckoTerminal/)
  assert.equal(summary.content.data.kind, 'summary')
  assert.equal(summary.trigger.channelId, n.CRITICAL_CHANNEL)

  // Tapping the summary routes straight to the Watchdogs tab.
  const route = n.routeForResponse({
    actionIdentifier: 'default',
    notification: { request: { identifier: 'sum', content: { data: summary.content.data } } },
  })
  assert.deepEqual({ ...route }, { kind: 'alerts' })
})

test('when system notifications are disabled, pollAlerts advances cursor and schedules zero notifications safely', async () => {
  const batch = [
    makeEvent('e1', FAKE_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T11:00:00.000Z'),
    makeEvent('e2', LISTED_SKR, 'SKR', 'PRICE_BELOW', '2026-12-13T11:01:00.000Z'),
  ]
  const n = setup({ granted: false, events: batch })
  const fresh = await n.pollAlerts({ evaluate: false })
  assert.equal(fresh.length, 2)
  assert.equal(n.getCursor(), '2026-12-13T11:01:00.000Z')
  assert.equal(n.scheduled.length, 0, 'no notification scheduled while permission is denied')
})

test('transient scheduling failure retries on later polls and delivers exactly once', async () => {
  let attempts = 0
  const evt = makeEvent('retry-1', LISTED_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T15:00:00.000Z')
  const n = setup({
    granted: true,
    events: [evt],
    onSchedule: () => {
      if (++attempts === 1) throw new Error('Transient Android scheduling error')
    },
  })

  // Pass 1: transient failure -> cursor advances, event remains pending by ID.
  const pass1 = await n.pollAlerts({ evaluate: false })
  assert.equal(pass1.length, 1)
  assert.equal(attempts, 1)
  assert.equal(n.scheduled.length, 0)
  assert.equal(n.getCursor(), '2026-12-13T15:00:00.000Z')

  // Pass 2: pending event retries and succeeds once.
  const pass2 = await n.pollAlerts({ evaluate: false })
  assert.equal(pass2.length, 0)
  assert.equal(attempts, 2)
  assert.equal(n.scheduled.length, 1)
  assert.equal(n.scheduled[0].content.data.eventId, 'retry-1')

  // Pass 3: already-delivered event is never re-sent.
  const pass3 = await n.pollAlerts({ evaluate: false })
  assert.equal(pass3.length, 0)
  assert.equal(attempts, 2)
  assert.equal(n.scheduled.length, 1)
})

test('partial batch failure retries only failed notifications and never duplicates delivered ones', async () => {
  const batch = [
    makeEvent('b1', LISTED_SKR, 'SKR', 'PRICE_BELOW', '2026-12-13T15:10:00.000Z'),
    makeEvent('b2', FAKE_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T15:11:00.000Z'),
    makeEvent('b3', 'Mint3333333333333333333333333333333333333333', 'AAA', 'PRICE_ABOVE', '2026-12-13T15:12:00.000Z'),
  ]
  let failSecondOnce = true
  const n = setup({
    granted: true,
    events: batch,
    onSchedule: (req) => {
      if (failSecondOnce && req.content.data.eventId === 'b2') {
        failSecondOnce = false
        throw new Error('Transient failure on b2 only')
      }
    },
  })

  await n.pollAlerts({ evaluate: false })
  assert.deepEqual(
    n.scheduled.map((s) => s.content.data.eventId),
    ['b1', 'b3'],
    'b1 and b3 succeeded on pass 1 while b2 failed transiently',
  )

  await n.pollAlerts({ evaluate: false })
  assert.deepEqual(
    n.scheduled.map((s) => s.content.data.eventId),
    ['b1', 'b3', 'b2'],
    'pass 2 retries only b2 without re-sending b1 or b3',
  )

  await n.pollAlerts({ evaluate: false })
  assert.equal(n.scheduled.length, 3, 'pass 3 sends nothing further')
})

test('muted mints are suppressed separately without later replay, while transient permission-check errors retry', async () => {
  const mutedEvt = makeEvent('m1', FAKE_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T15:20:00.000Z')
  const testEvt = makeEvent('m2', FAKE_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T15:21:00.000Z', { test: true })
  const n = setup({ granted: true, events: [mutedEvt, testEvt] })
  n.muteMint(FAKE_SKR)

  await n.pollAlerts({ evaluate: false })
  assert.deepEqual(
    n.scheduled.map((s) => s.content.data.eventId),
    ['m2'],
    'muted regular alert is suppressed while test alert still shows',
  )

  // Unmuting later must not replay the already-suppressed m1 event.
  n.unmuteMint(FAKE_SKR)
  await n.pollAlerts({ evaluate: false })
  assert.equal(n.scheduled.length, 1)

  // Transient permission-check exception keeps pending event queued for next poll.
  let permCalls = 0
  const permEvt = makeEvent('p1', LISTED_SKR, 'SKR', 'PRICE_BELOW', '2026-12-13T15:30:00.000Z')
  const n2 = setup({
    events: [permEvt],
    permissionState: () => {
      if (++permCalls === 1) throw new Error('OS notification service temporarily busy')
      return { granted: true, canAskAgain: false }
    },
  })
  await n2.pollAlerts({ evaluate: false })
  assert.equal(n2.scheduled.length, 0)
  await n2.pollAlerts({ evaluate: false })
  assert.deepEqual(
    n2.scheduled.map((s) => s.content.data.eventId),
    ['p1'],
    'delivered once OS permission check recovers',
  )
})

test('per-wallet progress, overlap window, and ID deduplication deliver early, late, same-timestamp, and wallet-switched events exactly once', async () => {
  // 1. Late-arriving event (19:00 arriving after 19:01) is queried via overlap window and delivered once.
  const lateFeed = [makeEvent('a', LISTED_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T19:01:00.000Z')]
  const nLate = setup({ events: lateFeed })
  await nLate.pollAlerts({ evaluate: false })
  assert.deepEqual(
    nLate.scheduled.map((s) => s.content.data.eventId),
    ['a'],
  )
  // Pass 2 queries with a 10-minute overlap (18:51) so 19:00 is returned and delivered.
  lateFeed.splice(0, lateFeed.length, makeEvent('b', FAKE_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T19:00:00.000Z'))
  const lateFresh = await nLate.pollAlerts({ evaluate: false })
  assert.equal(nLate.sinceCalls[1], '2026-12-13T18:51:00.000Z')
  assert.deepEqual([...lateFresh.map((e) => e.id)], ['b'])
  assert.deepEqual(
    nLate.scheduled.map((s) => s.content.data.eventId),
    ['a', 'b'],
  )
  // Pass 3: already-delivered IDs a and b are never re-sent even if server returns both.
  lateFeed.splice(
    0,
    lateFeed.length,
    makeEvent('a', LISTED_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T19:01:00.000Z'),
    makeEvent('b', FAKE_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T19:00:00.000Z'),
  )
  const repeatFresh = await nLate.pollAlerts({ evaluate: false })
  assert.equal(repeatFresh.length, 0)
  assert.equal(nLate.scheduled.length, 2)

  // 2. Same timestamp, different event ID (both 19:01): second event is delivered once.
  const sameFeed = [makeEvent('a', LISTED_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T19:01:00.000Z')]
  const nSame = setup({ events: sameFeed })
  await nSame.pollAlerts({ evaluate: false })
  sameFeed.splice(0, sameFeed.length, makeEvent('b', FAKE_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T19:01:00.000Z'))
  const sameFresh = await nSame.pollAlerts({ evaluate: false })
  assert.deepEqual([...sameFresh.map((e) => e.id)], ['b'])
  assert.deepEqual(
    nSame.scheduled.map((s) => s.content.data.eventId),
    ['a', 'b'],
  )

  // 3. Wallet switch: wallet-2 has its own cursor and delivered set, never blocked by wallet-1's timestamp.
  let activeWallet = 'wallet-1'
  const switchFeed = [
    makeEvent('a', LISTED_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T19:01:00.000Z', { wallet: 'wallet-1' }),
  ]
  const nSwitch = setup({ events: switchFeed, walletRef: { get: () => activeWallet } })
  await nSwitch.pollAlerts({ evaluate: false })
  assert.equal(nSwitch.getWalletCursor('wallet-1'), '2026-12-13T19:01:00.000Z')
  assert.equal(nSwitch.getWalletCursor('wallet-2'), '')

  activeWallet = 'wallet-2'
  switchFeed.splice(
    0,
    switchFeed.length,
    makeEvent('b', FAKE_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T19:00:00.000Z', { wallet: 'wallet-2' }),
  )
  const w2Fresh = await nSwitch.pollAlerts({ evaluate: false })
  assert.equal(nSwitch.sinceCalls[1], null, 'fresh wallet-2 starts without inheriting wallet-1 cursor')
  assert.deepEqual([...w2Fresh.map((e) => e.id)], ['b'])
  assert.deepEqual(
    nSwitch.scheduled.map((s) => s.content.data.eventId),
    ['a', 'b'],
  )
  assert.equal(nSwitch.getWalletCursor('wallet-2'), '2026-12-13T19:00:00.000Z')

  // Switching back to wallet-1 never replays wallet-1's already-delivered event 'a'.
  activeWallet = 'wallet-1'
  switchFeed.splice(
    0,
    switchFeed.length,
    makeEvent('a', LISTED_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T19:01:00.000Z', { wallet: 'wallet-1' }),
  )
  assert.equal((await nSwitch.pollAlerts({ evaluate: false })).length, 0)
  assert.equal(nSwitch.scheduled.length, 2)

  // 4. Persist-before-cursor: if pending queue fails to write to disk AND scheduling fails, cursor does not advance.
  let failStorage = true
  const diskFeed = [makeEvent('d1', LISTED_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-13T19:05:00.000Z')]
  const nDisk = setup({
    events: diskFeed,
    onStorageSet: (key) => {
      if (failStorage && key === 'watchdog-pending.v2') throw new Error('disk full')
    },
    onSchedule: () => {
      if (failStorage) throw new Error('transient os error')
    },
  })
  await nDisk.pollAlerts({ evaluate: false })
  assert.equal(nDisk.getWalletCursor('wallet-1'), '', 'cursor must not advance before pending queue persists')
  assert.equal(nDisk.scheduled.length, 0)

  failStorage = false
  await nDisk.pollAlerts({ evaluate: false })
  assert.equal(nDisk.getWalletCursor('wallet-1'), '2026-12-13T19:05:00.000Z')
  assert.deepEqual(
    nDisk.scheduled.map((s) => s.content.data.eventId),
    ['d1'],
  )
})

test('concurrent cross-wallet polls isolate per wallet, persist-write failures never duplicate, and power-loss recovery reconciles OS identifiers', async () => {
  // 1. Concurrent cross-wallet polls run independently while same-wallet overlaps still coalesce.
  let current = 'wallet-1'
  const feed = [
    makeEvent('one', LISTED_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-14T07:20:00.000Z', { wallet: 'wallet-1' }),
    makeEvent('two', FAKE_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-14T07:20:00.000Z', { wallet: 'wallet-2' }),
  ]
  const nConc = setup({ events: feed, walletRef: { get: () => current }, delayEventsMs: 15 })
  const p1 = nConc.pollAlerts({ evaluate: false })
  const p1Dup = nConc.pollAlerts({ evaluate: false })
  assert.equal(p1, p1Dup, 'same-wallet overlapping polls coalesce')
  current = 'wallet-2'
  const p2 = nConc.pollAlerts({ evaluate: false })
  assert.notEqual(p1, p2, 'switching wallet while poll is in flight starts an isolated poll')
  const [res1, res2] = await Promise.all([p1, p2])
  assert.deepEqual([...res1.map((e) => e.id)], ['one'])
  assert.deepEqual([...res2.map((e) => e.id)], ['two'])
  assert.equal(nConc.sinceCalls.length, 2, 'each wallet queried the server independently')
  assert.deepEqual(
    nConc.scheduled.map((s) => s.content.data.eventId).sort(),
    ['one', 'two'],
    'both wallets delivered on the first concurrent round',
  )
  assert.deepEqual(
    nConc.scheduled.map((s) => s.identifier).sort(),
    ['watchdog:wallet-1:one', 'watchdog:wallet-2:two'],
    'deterministic per-wallet OS notification identifiers are set',
  )

  // 2. Transient wallet-state write failure right after OS scheduling never duplicates and heals disk on next poll.
  let failOnce = true
  const evt = makeEvent('a', LISTED_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', '2026-12-14T07:20:00.000Z')
  const nWriteFail = setup({
    events: [evt],
    onStorageSet: (k) => {
      if (failOnce && k === 'watchdog-wallet-state.v2') {
        failOnce = false
        throw new Error('mock local state write interruption')
      }
    },
  })
  await nWriteFail.pollAlerts({ evaluate: false })
  await nWriteFail.pollAlerts({ evaluate: false })
  await nWriteFail.pollAlerts({ evaluate: false })
  assert.equal(failOnce, false)
  assert.deepEqual(
    nWriteFail.scheduled.map((s) => s.content.data.eventId),
    ['a'],
    'event is scheduled strictly once even when local wallet-state write fails after OS scheduling',
  )
  const healedState = JSON.parse(nWriteFail.storageSnapshot()['watchdog-wallet-state.v2'])
  assert.ok(healedState['wallet-1'].delivered.includes('a'), 'disk state heals on subsequent poll')

  // 3. Simulated power loss right after OS scheduling (before wallet-state persisted): cold restart reconciles via OS notification IDs.
  let crashBeforeWalletState = true
  const nCrash = setup({
    events: [evt],
    onStorageSet: (k) => {
      if (crashBeforeWalletState && k === 'watchdog-wallet-state.v2') {
        throw new Error('simulated power loss')
      }
    },
  })
  await nCrash.pollAlerts({ evaluate: false })
  assert.equal(nCrash.scheduled.length, 1)
  const snapshotAtCrash = nCrash.storageSnapshot()
  assert.equal(snapshotAtCrash['watchdog-wallet-state.v2'], undefined, 'wallet state was never persisted before crash')

  // Cold restart with fresh in-memory state, persisted snapshot from before crash, and OS tray still holding the scheduled notification.
  const osTray = nCrash.scheduled.map((req) => ({ request: req }))
  const nReboot = setup({
    events: [evt],
    initialStorage: snapshotAtCrash,
    presentedNotifications: () => osTray,
  })
  await nReboot.pollAlerts({ evaluate: false })
  assert.equal(nReboot.scheduled.length, 0, 'cold restart reconciles OS notification ID and does not re-send')
  const recovered = JSON.parse(nReboot.storageSnapshot()['watchdog-wallet-state.v2'])
  assert.ok(recovered['wallet-1'].delivered.includes('a'), 'reconciled event is persisted to wallet state')

  // 4. 10-minute lookback boundary: 10m lag is recovered; 11m lag is outside lookback window.
  const mk = (id, mm) => makeEvent(id, LISTED_SKR, 'SKR', 'LIQUIDITY_DROP_PCT', `2026-12-14T07:${mm}:00.000Z`)
  for (const [minute, expectDelayed] of [
    ['10', true],
    ['09', false],
  ]) {
    const boundaryFeed = [mk('first', '20')]
    const nBound = setup({
      events: boundaryFeed,
    })
    // Emulate inclusive server `since` filter by checking computed querySince.
    await nBound.pollAlerts({ evaluate: false })
    boundaryFeed.push(mk('delayed', minute))
    const querySince = nBound.computeQuerySince(nBound.getWalletCursor('wallet-1'), null)
    assert.equal(querySince, '2026-12-14T07:10:00.000Z')
    const visibleOnServer = boundaryFeed.filter((e) => Date.parse(e.at) >= Date.parse(querySince))
    assert.equal(
      visibleOnServer.some((e) => e.id === 'delayed'),
      expectDelayed,
    )
  }
})
