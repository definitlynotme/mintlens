// MintLens Live: frame parsing, the upstream subscription book and the alarm rules, from frames
// recorded off CoinGecko's WebSocket (test/fixtures/live_frames.json). No network.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  LIVE_RULES,
  SubscriptionBook,
  applyPrice,
  applyStats,
  applyTrade,
  cleanInsiders,
  mergeInsiders,
  newWatch,
  parseUpstream,
  setFrame,
  subscribeFrame,
  tickOf,
} from '../src/live-rules.ts'
import { BONK, SKR, SKR_POOL, fixture } from './helpers.mjs'

const F = fixture('live_frames.json')
const BONK_POOL = '5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9'
const DEV = 'FWSrgN416cyPsCDKCyiUrmWiVwDAz5ac5Y9MCtidQKsW'
const HOLDER = '7WsZAeWGtr7U3k49czqzCwth1wAU8EBkTPJ2DNZwiKsq'
const NOW = 1796838960000

const price = (token, reserveUsd, priceUsd = 1) => ({ token, topPool: BONK_POOL, priceUsd, reserveUsd, totalReserveUsd: reserveUsd * 2, t: NOW / 1000 })
const win = (buys, sells, buyUsd, sellUsd) => ({ buys, sells, buyers: buys, sellers: sells, buyUsd, sellUsd })
const stats = (m5, pool = BONK_POOL) => ({ pool, m5, h1: m5, t: NOW / 1000 })
const trade = (over = {}) => ({ pool: BONK_POOL, tx: `tx${Math.random()}`, from: DEV, side: 's', usd: 500, priceUsd: 0.000002, t: NOW, ...over })

// ── parsing ──

test('parses every recorded frame kind', () => {
  assert.deepEqual(parseUpstream(F.welcome), { kind: 'welcome' })
  assert.deepEqual(parseUpstream(F.ping), { kind: 'ping' })
  assert.deepEqual(parseUpstream(F.confirmG1), { kind: 'confirm', channel: 'G1' })
  assert.deepEqual(parseUpstream(F.confirmG5), { kind: 'confirm', channel: 'G5' })
  assert.deepEqual(parseUpstream(F.confirmG2), { kind: 'confirm', channel: 'G2' })
  assert.equal(parseUpstream(F.established).kind, 'status')
  assert.equal(parseUpstream(F.alreadyExists).code, 4006)

  const g1 = parseUpstream(F.g1Bonk)
  assert.equal(g1.kind, 'price')
  assert.deepEqual(g1.update, {
    token: BONK,
    topPool: BONK_POOL,
    priceUsd: 0.0000019131922118740605,
    reserveUsd: 188298.4221,
    totalReserveUsd: 1315838.3312569994,
    t: 1796838869,
  })

  const g5 = parseUpstream(F.g5Skr)
  assert.equal(g5.kind, 'stats')
  assert.equal(g5.update.pool, SKR_POOL)
  assert.deepEqual(g5.update.h1, { buys: 4, sells: 37, buyers: 2, sellers: 21, buyUsd: 18.5804178518, sellUsd: 910.7652058629 })

  const g2 = parseUpstream(F.g2BonkSell)
  assert.equal(g2.kind, 'trade')
  assert.equal(g2.update.from, DEV)
  assert.equal(g2.update.side, 's')
  assert.equal(g2.update.t, 1796838955000)
})

test('never throws on junk and rejects incomplete frames', () => {
  for (const junk of [undefined, null, 42, '', 'not json', '[]', '{}', '"str"', 'x'.repeat(70_000)]) {
    assert.equal(parseUpstream(junk), null)
  }
  assert.equal(parseUpstream(JSON.stringify({ c: 'G2', pa: BONK_POOL, tx: 'a', vo: 1 })), null, 'no side')
  assert.equal(parseUpstream(JSON.stringify({ c: 'G2', pa: BONK_POOL, tx: 'a', ty: 'x', vo: 1 })), null, 'bad side')
  assert.equal(parseUpstream(JSON.stringify({ c: 'G1', p: 1 })), null, 'no token')
  assert.equal(parseUpstream(JSON.stringify({ type: 'confirm_subscription', identifier: '{"channel":"Other"}' })), null)
  const nulls = parseUpstream(JSON.stringify({ c: 'G1', ta: BONK, p: null, r: 'NaN' }))
  assert.equal(nulls.update.priceUsd, null)
  assert.equal(nulls.update.reserveUsd, null)
  assert.deepEqual(parseUpstream(JSON.stringify({ type: 'disconnect', reason: 'unauthorized', reconnect: false })), {
    kind: 'disconnect',
    reason: 'unauthorized',
    reconnect: false,
  })
})

test('builds commands exactly as the CoinGecko docs show them', () => {
  assert.equal(subscribeFrame('G1'), '{"command":"subscribe","identifier":"{\\"channel\\":\\"OnchainSimpleTokenPrice\\"}"}')
  const g1 = JSON.parse(setFrame('G1', 'set', [BONK]))
  assert.equal(g1.command, 'message')
  assert.deepEqual(JSON.parse(g1.data), { 'network_id:token_addresses': [`solana:${BONK}`], action: 'set_tokens' })
  const g5 = JSON.parse(setFrame('G5', 'unset', [BONK_POOL]))
  assert.equal(g5.identifier, '{"channel":"OnchainPoolStats"}')
  assert.deepEqual(JSON.parse(g5.data), { 'network_id:pool_addresses': [`solana:${BONK_POOL}`], action: 'unset_pools' })
  assert.deepEqual(JSON.parse(JSON.parse(setFrame('G2', 'set', [BONK_POOL])).data).action, 'set_pools')
})

// ── subscription book ──

const decode = (frames) =>
  frames.map((f) => {
    const m = JSON.parse(f)
    const channel = JSON.parse(m.identifier).channel
    if (m.command === 'subscribe') return `subscribe ${channel}`
    const data = JSON.parse(m.data)
    const list = data['network_id:token_addresses'] ?? data['network_id:pool_addresses']
    return `${data.action} ${list.map((a) => a.slice(7, 11)).join(',')}`
  })

test('subscribes a channel once, then sends only additions and removals', () => {
  const book = new SubscriptionBook()
  book.want('G1', [BONK])
  book.want('G5', [BONK_POOL])
  assert.deepEqual(decode(book.plan()), ['subscribe OnchainSimpleTokenPrice', 'subscribe OnchainPoolStats'])
  assert.deepEqual(book.plan(), [], 'nothing until the server confirms')
  book.confirm('G1')
  assert.deepEqual(decode(book.plan()), ['set_tokens DezX'])
  book.confirm('G5')
  assert.deepEqual(decode(book.plan()), ['set_pools 5zpy'])
  assert.equal(book.settled(), true)
  assert.deepEqual(book.plan(), [], 'set_* is additive upstream: never re-sent (that answers 4006)')

  book.want('G1', [BONK, SKR])
  assert.deepEqual(decode(book.plan()), ['set_tokens SKRb'])
  book.want('G1', [SKR])
  book.want('G5', [])
  assert.deepEqual(decode(book.plan()), ['unset_tokens DezX', 'unset_pools 5zpy'])
  assert.deepEqual([...book.subscribed('G1')], [SKR])
})

test('re-sends everything after a reconnect and drops a rejected channel', () => {
  const book = new SubscriptionBook()
  book.want('G2', [BONK_POOL])
  book.plan()
  book.confirm('G2')
  book.plan()
  book.reset()
  assert.equal(book.settled(), false)
  assert.deepEqual(decode(book.plan()), ['subscribe OnchainTrade'])
  book.reject('G2')
  assert.deepEqual(book.plan(), [])
  assert.equal(book.channelState('G2'), 'rejected')
})

test('caps each channel at 100 subscriptions (CoinGecko per-socket limit)', () => {
  const book = new SubscriptionBook()
  book.want('G5', Array.from({ length: 140 }, (_, i) => `pool${i}`))
  assert.equal(book.wanted('G5').size, 100)
})

// ── liquidity ──

test('liquidity alarm fires once per level crossed from the first reading', () => {
  const s = newWatch({ mint: BONK, pool: BONK_POOL, base: true }, NOW)
  assert.deepEqual(applyPrice(s, price(BONK, 100_000), NOW), [])
  assert.equal(s.liq0, 100_000)
  assert.deepEqual(applyPrice(s, price(BONK, 75_000), NOW), [], '25% is under the first level')
  const [first] = applyPrice(s, price(BONK, 64_000), NOW)
  assert.equal(first.reason, 'liquidity_drop')
  assert.equal(first.numbers.level, 30)
  assert.equal(first.numbers.dropPct, 36)
  assert.equal(first.text, 'Liquidity down 36% since you started watching ($100.0K → $64.0K).')
  assert.deepEqual(applyPrice(s, price(BONK, 55_000), NOW), [], 'still in the 30% band')
  assert.deepEqual(applyPrice(s, price(BONK, 90_000), NOW), [], 'recovering never alarms')
  const [second] = applyPrice(s, price(BONK, 45_000), NOW)
  assert.equal(second.numbers.level, 50)
  const [drained] = applyPrice(s, price(BONK, 100), NOW)
  assert.equal(drained.numbers.level, 90, 'a pull straight to zero reports the deepest level')
  assert.deepEqual(applyPrice(s, price(SKR, 1), NOW), [], 'other tokens are ignored')
})

test('a missing or zero baseline never divides by zero', () => {
  const s = newWatch({ mint: BONK, pool: BONK_POOL, base: true }, NOW)
  applyPrice(s, { ...price(BONK, 0), reserveUsd: null }, NOW)
  assert.equal(s.liq0, null)
  applyPrice(s, price(BONK, 0), NOW)
  assert.deepEqual(applyPrice(s, price(BONK, 0), NOW), [])
})

// ── sell flood ──

test('sell flood needs the ratio, the USD floor and several sells', () => {
  const s = newWatch({ mint: BONK, pool: BONK_POOL, base: true }, NOW)
  assert.deepEqual(applyStats(s, stats(win(2, 9, 400, 1_100)), NOW), [], 'under the $1,500 floor')
  assert.deepEqual(applyStats(s, stats(win(2, 2, 400, 5_000)), NOW), [], 'one or two whale sells are not a flood')
  assert.deepEqual(applyStats(s, stats(win(5, 9, 1_000, 2_900)), NOW), [], '2.9× is under 3×')
  const [alarm] = applyStats(s, stats(win(5, 12, 1_000, 3_200)), NOW)
  assert.equal(alarm.reason, 'sell_flood')
  assert.equal(alarm.numbers.ratio, 3.2)
  assert.match(alarm.text, /\$3\.20K sold in 5 minutes, 3\.2× the buying/)
})

test('sell flood re-arms only after the ratio calms and the cooldown passes', () => {
  const s = newWatch({ mint: BONK, pool: BONK_POOL, base: true }, NOW)
  assert.equal(applyStats(s, stats(win(0, 5, 0, 2_000)), NOW).length, 1)
  assert.equal(s.floodAt, NOW)
  assert.deepEqual(applyStats(s, stats(win(0, 9, 0, 9_000)), NOW + 60_000), [], 'still flooding: no repeat')
  assert.deepEqual(applyStats(s, stats(win(10, 1, 5_000, 100)), NOW + 2 * 60_000), [], 'calm, but inside the cooldown')
  assert.equal(s.floodArmed, false)
  applyStats(s, stats(win(10, 1, 5_000, 100)), NOW + LIVE_RULES.sellFloodCooldownMs + 1)
  assert.equal(s.floodArmed, true)
  assert.equal(applyStats(s, stats(win(1, 6, 100, 4_000)), NOW + LIVE_RULES.sellFloodCooldownMs + 2).length, 1)
})

test('stats are flipped when the watched mint is the pool quote token', () => {
  const s = newWatch({ mint: SKR, pool: BONK_POOL, base: false }, NOW)
  // Base-token BUYS of $9K are quote-token (SKR) SELLS.
  const [alarm] = applyStats(s, stats(win(8, 1, 9_000, 500)), NOW)
  assert.equal(alarm.reason, 'sell_flood')
  assert.equal(alarm.numbers.sellUsd, 9_000)
  assert.equal(s.m5.sells, 8)
  assert.deepEqual(applyStats(newWatch({ mint: BONK, pool: SKR_POOL, base: true }, NOW), stats(win(0, 9, 0, 9_000)), NOW), [], 'other pools are ignored')
})

test('the recorded SKR snapshot keeps quiet (no m5 activity)', () => {
  const s = newWatch({ mint: SKR, pool: SKR_POOL, base: true }, NOW)
  assert.deepEqual(applyStats(s, parseUpstream(F.g5Skr).update, NOW), [])
  assert.deepEqual(tickOf(s, NOW).m5, { b: 0, s: 0, bv: 0, sv: 0, traders: 0 })
  assert.deepEqual(tickOf(s, NOW).h1, { b: 4, s: 37, bv: 19, sv: 911, traders: 23 })
})

// ── insiders and trades ──

test('a deployer sell is tagged and alarms; a holder sell carries its rank', () => {
  const insiders = { dev: DEV, holders: ['11111111111111111111111111111111', HOLDER] }
  const s = newWatch({ mint: BONK, pool: BONK_POOL, base: true }, NOW)
  const dev = applyTrade(s, trade({ usd: 1234 }), insiders, NOW)
  assert.equal(dev.trade.side, 'sell')
  assert.deepEqual(dev.trade.tags, ['dev'])
  assert.equal(dev.trade.from, 'FWSr…QKsW')
  assert.equal(dev.alarms[0].reason, 'insider_sell')
  assert.equal(dev.alarms[0].text, 'The deployer FWSr…QKsW just sold $1.23K.')
  assert.equal(dev.alarms[0].numbers.who, 'dev')

  const top = applyTrade(s, trade({ from: HOLDER, usd: 80 }), insiders, NOW)
  assert.deepEqual(top.trade.tags, ['top'])
  assert.equal(top.trade.rank, 2)
  assert.match(top.alarms[0].text, /^Top-2 holder 7WsZ…iKsq just sold/)
})

test('insider buys, dust sells and the replayed old trade raise no alarm', () => {
  const insiders = { dev: DEV, holders: [] }
  const s = newWatch({ mint: BONK, pool: BONK_POOL, base: true }, NOW)
  assert.deepEqual(applyTrade(s, trade({ side: 'b' }), insiders, NOW).alarms, [])
  assert.deepEqual(applyTrade(s, trade({ usd: LIVE_RULES.insiderMinUsd - 1 }), insiders, NOW).alarms, [])
  const replay = applyTrade(s, trade({ t: NOW - 13 * 60_000 }), insiders, NOW)
  assert.ok(replay.trade, 'the replayed trade still shows on the tape')
  assert.deepEqual(replay.alarms, [])
})

test('repeated insider sells inside the cooldown add up into the next alarm', () => {
  const insiders = { dev: DEV, holders: [] }
  const s = newWatch({ mint: BONK, pool: BONK_POOL, base: true }, NOW)
  assert.equal(applyTrade(s, trade({ usd: 100 }), insiders, NOW).alarms.length, 1)
  assert.equal(applyTrade(s, trade({ usd: 200 }), insiders, NOW + 5_000).alarms.length, 0)
  assert.equal(applyTrade(s, trade({ usd: 300 }), insiders, NOW + 10_000).alarms.length, 0)
  const [next] = applyTrade(s, trade({ usd: 400 }), insiders, NOW + LIVE_RULES.insiderCooldownMs + 1).alarms
  assert.equal(next.numbers.totalUsd, 1000)
  assert.equal(next.numbers.count, 4)
  assert.match(next.text, /\(\$1\.00K over 4 sells while you watched\)/)
})

test('duplicate trades are dropped and sides flip for a quote-side mint', () => {
  const s = newWatch({ mint: SKR, pool: BONK_POOL, base: false }, NOW)
  const t = trade({ tx: 'same', side: 'b', from: HOLDER })
  const first = applyTrade(s, t, { dev: null, holders: [HOLDER] }, NOW)
  assert.equal(first.trade.side, 'sell', 'a base buy is a quote sell')
  assert.equal(first.alarms.length, 1)
  assert.deepEqual(applyTrade(s, t, { dev: null, holders: [HOLDER] }, NOW), { trade: null, alarms: [] })
  assert.equal(s.price, null, 'a base price never becomes the quote token price')
})

test('the recorded BONK trades parse into tape rows', () => {
  const s = newWatch({ mint: BONK, pool: BONK_POOL, base: true }, 1796838950000)
  const sell = applyTrade(s, parseUpstream(F.g2BonkSell).update, { dev: null, holders: [] }, 1796838956000).trade
  assert.deepEqual(
    { side: sell.side, usd: sell.usd, from: sell.from, tags: sell.tags },
    { side: 'sell', usd: 8.39, from: 'FWSr…QKsW', tags: [] },
  )
  assert.equal(s.price, 0.0000019127484207770123, 'a base-side trade moves the live price')
})

test('insider lists are validated, deduplicated and capped', () => {
  const holders = [HOLDER, HOLDER, 'bad', ...Array.from({ length: 15 }, (_, i) => `${'1'.repeat(31)}${'ABCDEFGHJKLMNPQRSTUV'[i]}`)]
  const clean = cleanInsiders({ dev: 'not an address', holders })
  assert.equal(clean.dev, null)
  assert.equal(clean.holders.length, LIVE_RULES.maxHolders)
  assert.equal(clean.holders[0], HOLDER)
  assert.deepEqual(cleanInsiders(null), { dev: null, holders: [] })
  assert.deepEqual(mergeInsiders([{ dev: null, holders: [HOLDER] }, { dev: DEV, holders: [HOLDER] }]), { dev: DEV, holders: [HOLDER] })
})

test('ticks are compact and keep the session baseline', () => {
  const s = newWatch({ mint: BONK, pool: BONK_POOL, base: true }, NOW)
  applyPrice(s, parseUpstream(F.g1Bonk).update, NOW)
  applyStats(s, parseUpstream(F.g5Bonk).update, NOW)
  applyPrice(s, price(BONK, 150_000.6, 0.000002), NOW)
  const tick = tickOf(s, NOW, 3)
  assert.deepEqual(tick, {
    type: 'tick',
    t: NOW,
    price: 0.000002,
    price0: 0.0000019131922118740605,
    liq: 150_001,
    liq0: 188_298,
    totalLiq: 300_001,
    m5: { b: 3, s: 6, bv: 123, sv: 107, traders: 8 },
    h1: { b: 576, s: 707, bv: 19_144, sv: 24_673, traders: 747 },
    skipped: 3,
  })
  assert.equal('skipped' in tickOf(s, NOW), false)
})
