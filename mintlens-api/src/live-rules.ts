// MintLens Live: pure functions over CoinGecko's WebSocket stream (wss://stream.coingecko.com/v1).
// Parsing, the upstream subscription book and the alarm rules. No I/O and no clock reads: the hub
// (live.ts) passes `now` in, so every rule is testable from recorded frames.
//
// Channels used (ActionCable protocol, measured against the live stream on 2026-12-09):
//   G1 OnchainSimpleTokenPrice  keyed by TOKEN  `solana:<mint>`  set_tokens / unset_tokens
//                               price, top-pool reserve `r`, total reserve `tr`, top pool `pa`
//   G5 OnchainPoolStats         keyed by POOL   `solana:<pool>`  set_pools / unset_pools
//                               rolling m5…h24 buys/sells/buyers/sellers/USD, ~7 s after a swap;
//                               one snapshot arrives right after set_pools
//   G2 OnchainTrade             keyed by POOL   every swap, with the sender `txf`; the last trade is
//                               replayed right after set_pools (it can be minutes old)
// G5 and G2 count buys and sells from the pool's BASE token. When the watched mint is the quote
// token, both are flipped here so "sell" always means someone sold the watched token.
// set_* is additive: re-sending a pool already set answers code 4006, so the book sends only changes.

import { fmtUsd, shortAddress } from './util.ts'

export const LIVE_CHANNELS = { G1: 'OnchainSimpleTokenPrice', G2: 'OnchainTrade', G5: 'OnchainPoolStats' } as const
export type ChannelCode = keyof typeof LIVE_CHANNELS
const CODES = Object.keys(LIVE_CHANNELS) as ChannelCode[]
const CODE_OF = new Map<string, ChannelCode>(CODES.map((code) => [LIVE_CHANNELS[code], code]))

/** CoinGecko's per-socket limit: 100 token or pool subscriptions per channel. */
export const UPSTREAM_SUBSCRIPTIONS_PER_CHANNEL = 100

export const LIVE_RULES = {
  /** Liquidity alarms fire once per level crossed, measured from the watch's first reading. */
  liquidityDropLevels: [30, 50, 70, 90],
  /** Sell flood: m5 sell USD at least this multiple of buy USD… */
  sellFloodRatio: 3,
  /** …above this USD floor… */
  sellFloodMinUsd: 1_500,
  /** …with at least this many sell trades (one whale sell is not a flood). */
  sellFloodMinSells: 3,
  /** Re-armed once the ratio falls back under this, and never sooner than the cooldown. */
  sellFloodRearmRatio: 2,
  sellFloodCooldownMs: 5 * 60_000,
  /** Insider sells under this are tagged on the tape but raise no alarm. */
  insiderMinUsd: 25,
  /** One alarm per insider address per this long; further sells add to the running total. */
  insiderCooldownMs: 30_000,
  /** Trades older than this before the watch began (the replayed last trade) never alarm. */
  staleTradeMs: 30_000,
  /** Transactions remembered per watch to drop duplicates. */
  seenTxMax: 300,
  /** Holders matched per watch: the X-Ray's top 10. */
  maxHolders: 10,
} as const

// ── Upstream frames ───────────────────────────────────────────────────────────────────────────

export interface PriceUpdate {
  token: string
  topPool: string | null
  priceUsd: number | null
  reserveUsd: number | null
  totalReserveUsd: number | null
  /** Unix seconds. */
  t: number | null
}

export interface FlowWindow {
  buys: number
  sells: number
  buyers: number
  sellers: number
  buyUsd: number
  sellUsd: number
}

export interface StatsUpdate {
  pool: string
  m5: FlowWindow | null
  h1: FlowWindow | null
  /** Unix seconds. */
  t: number | null
}

export interface TradeUpdate {
  pool: string
  tx: string
  from: string | null
  /** As reported, from the pool's base token. */
  side: 'b' | 's'
  usd: number
  /** Base token price in USD. */
  priceUsd: number | null
  /** Unix milliseconds. */
  t: number | null
}

export type Upstream =
  | { kind: 'welcome' }
  | { kind: 'ping' }
  | { kind: 'confirm'; channel: ChannelCode }
  | { kind: 'reject'; channel: ChannelCode }
  | { kind: 'disconnect'; reason: string; reconnect: boolean }
  | { kind: 'status'; code: number; message: string }
  | { kind: 'price'; update: PriceUpdate }
  | { kind: 'stats'; update: StatsUpdate }
  | { kind: 'trade'; update: TradeUpdate }

const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const str = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : null)

function windowOf(raw: unknown): FlowWindow | null {
  if (!raw || typeof raw !== 'object') return null
  const w = raw as Record<string, unknown>
  const buys = finite(w.b)
  const sells = finite(w.s)
  if (buys === null || sells === null) return null
  return { buys, sells, buyers: finite(w.by) ?? 0, sellers: finite(w.sl) ?? 0, buyUsd: finite(w.bvo) ?? 0, sellUsd: finite(w.svo) ?? 0 }
}

function channelOf(identifier: unknown): ChannelCode | null {
  if (typeof identifier !== 'string') return null
  try {
    const parsed = JSON.parse(identifier) as { channel?: unknown }
    return typeof parsed.channel === 'string' ? (CODE_OF.get(parsed.channel) ?? null) : null
  } catch {
    return null
  }
}

/** One upstream frame, or null for anything unrecognised (never throws). */
export function parseUpstream(raw: unknown): Upstream | null {
  if (typeof raw !== 'string' || raw.length > 64_000) return null
  let m: Record<string, unknown>
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    m = parsed
  } catch {
    return null
  }
  if (m.c === 'G1') {
    const token = str(m.ta)
    if (!token) return null
    return {
      kind: 'price',
      update: { token, topPool: str(m.pa), priceUsd: finite(m.p), reserveUsd: finite(m.r), totalReserveUsd: finite(m.tr), t: finite(m.t) },
    }
  }
  if (m.c === 'G5') {
    const pool = str(m.pa)
    if (!pool) return null
    return { kind: 'stats', update: { pool, m5: windowOf(m.m5), h1: windowOf(m.h1), t: finite(m.t) } }
  }
  if (m.c === 'G2') {
    const pool = str(m.pa)
    const tx = str(m.tx)
    const usd = finite(m.vo)
    if (!pool || !tx || usd === null || (m.ty !== 'b' && m.ty !== 's')) return null
    return { kind: 'trade', update: { pool, tx, from: str(m.txf), side: m.ty, usd, priceUsd: finite(m.pu), t: finite(m.t) } }
  }
  switch (m.type) {
    case 'welcome':
      return { kind: 'welcome' }
    case 'ping':
      return { kind: 'ping' }
    case 'confirm_subscription':
    case 'reject_subscription': {
      const channel = channelOf(m.identifier)
      if (!channel) return null
      return { kind: m.type === 'confirm_subscription' ? 'confirm' : 'reject', channel }
    }
    case 'disconnect':
      return { kind: 'disconnect', reason: typeof m.reason === 'string' ? m.reason.slice(0, 80) : 'unknown', reconnect: m.reconnect !== false }
  }
  const code = finite(m.code)
  if (code !== null) return { kind: 'status', code, message: typeof m.message === 'string' ? m.message.slice(0, 200) : '' }
  return null
}

// ── Upstream commands and the subscription book ───────────────────────────────────────────────

const identifier = (code: ChannelCode) => JSON.stringify({ channel: LIVE_CHANNELS[code] })

export function subscribeFrame(code: ChannelCode): string {
  return JSON.stringify({ command: 'subscribe', identifier: identifier(code) })
}

export function setFrame(code: ChannelCode, action: 'set' | 'unset', addresses: string[]): string {
  const key = code === 'G1' ? 'network_id:token_addresses' : 'network_id:pool_addresses'
  const verb = code === 'G1' ? `${action}_tokens` : `${action}_pools`
  const data = JSON.stringify({ [key]: addresses.map((a) => `solana:${a}`), action: verb })
  return JSON.stringify({ command: 'message', identifier: identifier(code), data })
}

type ChannelState = 'none' | 'pending' | 'confirmed' | 'rejected'

/**
 * What is subscribed upstream versus what the watches need. `want()` replaces a channel's desired
 * set; `plan()` returns the frames that move the socket there and assumes they will be applied.
 * After a reconnect, `reset()` and everything is sent again once the server welcomes us.
 */
export class SubscriptionBook {
  private readonly desired = new Map<ChannelCode, Set<string>>(CODES.map((c) => [c, new Set()]))
  private readonly applied = new Map<ChannelCode, Set<string>>(CODES.map((c) => [c, new Set()]))
  private readonly state = new Map<ChannelCode, ChannelState>(CODES.map((c) => [c, 'none']))

  want(code: ChannelCode, addresses: Iterable<string>): void {
    const next = new Set<string>()
    for (const a of addresses) if (next.size < UPSTREAM_SUBSCRIPTIONS_PER_CHANNEL) next.add(a)
    this.desired.set(code, next)
  }

  wanted(code: ChannelCode): ReadonlySet<string> {
    return this.desired.get(code)!
  }

  subscribed(code: ChannelCode): ReadonlySet<string> {
    return this.applied.get(code)!
  }

  channelState(code: ChannelCode): ChannelState {
    return this.state.get(code)!
  }

  confirm(code: ChannelCode): void {
    this.state.set(code, 'confirmed')
  }

  reject(code: ChannelCode): void {
    this.state.set(code, 'rejected')
    this.applied.get(code)!.clear()
  }

  reset(): void {
    for (const code of CODES) {
      this.state.set(code, 'none')
      this.applied.get(code)!.clear()
    }
  }

  /** True when every channel with something wanted is confirmed and holds exactly that. */
  settled(): boolean {
    return CODES.every((code) => {
      const want = this.desired.get(code)!
      if (want.size === 0) return true
      const have = this.applied.get(code)!
      return this.state.get(code) === 'confirmed' && have.size === want.size && [...want].every((a) => have.has(a))
    })
  }

  plan(): string[] {
    const frames: string[] = []
    for (const code of CODES) {
      const want = this.desired.get(code)!
      const have = this.applied.get(code)!
      const state = this.state.get(code)!
      if (state === 'none') {
        if (want.size > 0) {
          frames.push(subscribeFrame(code))
          this.state.set(code, 'pending')
        }
        continue
      }
      if (state !== 'confirmed') continue
      const removes = [...have].filter((a) => !want.has(a))
      const adds = [...want].filter((a) => !have.has(a))
      if (removes.length > 0) {
        frames.push(setFrame(code, 'unset', removes))
        for (const a of removes) have.delete(a)
      }
      if (adds.length > 0) {
        frames.push(setFrame(code, 'set', adds))
        for (const a of adds) have.add(a)
      }
    }
    return frames
  }
}

// ── Events sent to phones ─────────────────────────────────────────────────────────────────────

export interface TickFlow {
  /** Buy and sell trades, buy and sell USD, from the watched token's side. */
  b: number
  s: number
  bv: number
  sv: number
  /** Unique buyers plus unique sellers (a wallet that did both counts twice). */
  traders: number
}

export interface TickEvent {
  type: 'tick'
  t: number
  price: number | null
  price0: number | null
  liq: number | null
  liq0: number | null
  totalLiq: number | null
  m5: TickFlow | null
  h1: TickFlow | null
  /** Trades seen but not forwarded since the last tick (busy pool). */
  skipped?: number
}

export type TradeTag = 'dev' | 'top'

export interface TradeEvent {
  type: 'trade'
  t: number
  side: 'buy' | 'sell'
  usd: number
  /** Sender, shortened. */
  from: string | null
  tags: TradeTag[]
  /** Holder rank (1 = largest) when tagged `top`. */
  rank?: number
  tx: string
}

export type AlarmReason = 'liquidity_drop' | 'sell_flood' | 'insider_sell'

export interface AlarmEvent {
  type: 'alarm'
  t: number
  reason: AlarmReason
  /** One sentence, ready to show. */
  text: string
  numbers: Record<string, number | string | null>
}

// ── Rules ─────────────────────────────────────────────────────────────────────────────────────

export interface WatchConfig {
  mint: string
  pool: string
  /** True when the mint is the pool's base token. */
  base: boolean
}

export interface Insiders {
  dev: string | null
  /** Largest first. */
  holders: string[]
}

export interface WatchState {
  cfg: WatchConfig
  startedAt: number
  price: number | null
  price0: number | null
  liq: number | null
  liq0: number | null
  totalLiq: number | null
  m5: FlowWindow | null
  h1: FlowWindow | null
  /** Highest index of `liquidityDropLevels` already alarmed, -1 for none. */
  liqLevel: number
  floodArmed: boolean
  floodAt: number
  seenTx: string[]
  insiderRuns: Map<string, { at: number; totalUsd: number; count: number }>
}

export function newWatch(cfg: WatchConfig, now: number): WatchState {
  return {
    cfg,
    startedAt: now,
    price: null,
    price0: null,
    liq: null,
    liq0: null,
    totalLiq: null,
    m5: null,
    h1: null,
    liqLevel: -1,
    floodArmed: true,
    floodAt: 0,
    seenTx: [],
    insiderRuns: new Map(),
  }
}

/** Buys and sells as the watched token sees them. */
function orient(w: FlowWindow | null, base: boolean): FlowWindow | null {
  if (!w || base) return w
  return { buys: w.sells, sells: w.buys, buyers: w.sellers, sellers: w.buyers, buyUsd: w.sellUsd, sellUsd: w.buyUsd }
}

const pct = (value: number) => Math.round(value * 10) / 10

export function applyPrice(s: WatchState, u: PriceUpdate, now: number): AlarmEvent[] {
  if (u.token !== s.cfg.mint) return []
  if (u.priceUsd !== null && u.priceUsd > 0) {
    s.price = u.priceUsd
    s.price0 ??= u.priceUsd
  }
  if (u.totalReserveUsd !== null) s.totalLiq = u.totalReserveUsd
  if (u.reserveUsd === null || u.reserveUsd < 0) return []
  s.liq = u.reserveUsd
  if (s.liq0 === null) {
    s.liq0 = u.reserveUsd
    return []
  }
  if (s.liq0 <= 0) return []
  const dropPct = ((s.liq0 - s.liq) / s.liq0) * 100
  const levels = LIVE_RULES.liquidityDropLevels
  let level = -1
  for (let i = 0; i < levels.length; i++) if (dropPct >= levels[i]) level = i
  if (level <= s.liqLevel) return []
  s.liqLevel = level
  return [
    {
      type: 'alarm',
      t: now,
      reason: 'liquidity_drop',
      text: `Liquidity down ${Math.round(dropPct)}% since you started watching (${fmtUsd(s.liq0)} → ${fmtUsd(s.liq)}).`,
      numbers: { dropPct: pct(dropPct), fromUsd: Math.round(s.liq0), toUsd: Math.round(s.liq), level: levels[level] },
    },
  ]
}

export function applyStats(s: WatchState, u: StatsUpdate, now: number): AlarmEvent[] {
  if (u.pool !== s.cfg.pool) return []
  const m5 = orient(u.m5, s.cfg.base)
  s.m5 = m5 ?? s.m5
  s.h1 = orient(u.h1, s.cfg.base) ?? s.h1
  if (!m5) return []
  const r = LIVE_RULES
  const ratio = m5.buyUsd > 0 ? m5.sellUsd / m5.buyUsd : m5.sellUsd > 0 ? Infinity : 0
  if (!s.floodArmed) {
    if (ratio < r.sellFloodRearmRatio && now - s.floodAt >= r.sellFloodCooldownMs) s.floodArmed = true
    return []
  }
  if (ratio < r.sellFloodRatio || m5.sellUsd < r.sellFloodMinUsd || m5.sells < r.sellFloodMinSells) return []
  s.floodArmed = false
  s.floodAt = now
  const shown = Number.isFinite(ratio) ? `${ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1)}×` : 'with no'
  return [
    {
      type: 'alarm',
      t: now,
      reason: 'sell_flood',
      text: Number.isFinite(ratio)
        ? `Sell flood: ${fmtUsd(m5.sellUsd)} sold in 5 minutes, ${shown} the buying.`
        : `Sell flood: ${fmtUsd(m5.sellUsd)} sold in 5 minutes with no buying.`,
      numbers: {
        ratio: Number.isFinite(ratio) ? pct(ratio) : null,
        sellUsd: Math.round(m5.sellUsd),
        buyUsd: Math.round(m5.buyUsd),
        sells: m5.sells,
        buys: m5.buys,
        sellers: m5.sellers,
      },
    },
  ]
}

/** Valid insiders for a watch: base58-shaped, deduplicated, top 10 only. */
export function cleanInsiders(input: unknown): Insiders {
  const ok = (v: unknown): v is string => typeof v === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v)
  const raw = (input && typeof input === 'object' ? input : {}) as { dev?: unknown; holders?: unknown }
  const holders = Array.isArray(raw.holders) ? [...new Set(raw.holders.filter(ok))].slice(0, LIVE_RULES.maxHolders) : []
  return { dev: ok(raw.dev) ? raw.dev : null, holders }
}

/** Merges several phones' insider lists for one watch (the dev from the first that has one). */
export function mergeInsiders(lists: Insiders[]): Insiders {
  const holders: string[] = []
  let dev: string | null = null
  for (const list of lists) {
    dev ??= list.dev
    for (const h of list.holders) if (!holders.includes(h) && holders.length < LIVE_RULES.maxHolders * 2) holders.push(h)
  }
  return { dev, holders }
}

export function applyTrade(s: WatchState, u: TradeUpdate, insiders: Insiders, now: number): { trade: TradeEvent | null; alarms: AlarmEvent[] } {
  if (u.pool !== s.cfg.pool) return { trade: null, alarms: [] }
  const key = `${u.tx}:${u.side}:${Math.round(u.usd * 100)}`
  if (s.seenTx.includes(key)) return { trade: null, alarms: [] }
  s.seenTx.push(key)
  if (s.seenTx.length > LIVE_RULES.seenTxMax) s.seenTx.splice(0, s.seenTx.length - LIVE_RULES.seenTxMax)

  const side: 'buy' | 'sell' = (u.side === 's') === s.cfg.base ? 'sell' : 'buy'
  const t = u.t ?? now
  if (s.cfg.base && u.priceUsd !== null && u.priceUsd > 0 && t >= s.startedAt - LIVE_RULES.staleTradeMs) s.price = u.priceUsd

  const tags: TradeTag[] = []
  let rank: number | undefined
  if (u.from && insiders.dev === u.from) tags.push('dev')
  const idx = u.from ? insiders.holders.indexOf(u.from) : -1
  if (idx >= 0) {
    tags.push('top')
    rank = idx + 1
  }
  const trade: TradeEvent = {
    type: 'trade',
    t,
    side,
    usd: Math.round(u.usd * 100) / 100,
    from: u.from ? shortAddress(u.from) : null,
    tags,
    ...(rank !== undefined ? { rank } : {}),
    tx: u.tx,
  }

  const alarms: AlarmEvent[] = []
  const fresh = t >= s.startedAt - LIVE_RULES.staleTradeMs
  if (side === 'sell' && tags.length > 0 && u.from && fresh) {
    const run = s.insiderRuns.get(u.from)
    if (run && now - run.at < LIVE_RULES.insiderCooldownMs) {
      run.totalUsd += u.usd
      run.count += 1
    } else if (u.usd >= LIVE_RULES.insiderMinUsd) {
      const totalUsd = (run?.totalUsd ?? 0) + u.usd
      const count = (run?.count ?? 0) + 1
      s.insiderRuns.set(u.from, { at: now, totalUsd, count })
      const who = tags.includes('dev') ? 'The deployer' : `Top-${rank} holder`
      const running = count > 1 ? ` (${fmtUsd(totalUsd)} over ${count} sells while you watched)` : ''
      alarms.push({
        type: 'alarm',
        t: now,
        reason: 'insider_sell',
        text: `${who} ${shortAddress(u.from)} just sold ${fmtUsd(u.usd)}${running}.`,
        numbers: { usd: Math.round(u.usd), totalUsd: Math.round(totalUsd), count, who: tags.includes('dev') ? 'dev' : 'top', rank: rank ?? null, from: u.from, tx: u.tx },
      })
    }
  }
  return { trade, alarms }
}

function tickFlow(w: FlowWindow | null): TickFlow | null {
  if (!w) return null
  return { b: w.buys, s: w.sells, bv: Math.round(w.buyUsd), sv: Math.round(w.sellUsd), traders: w.buyers + w.sellers }
}

export function tickOf(s: WatchState, now: number, skipped = 0): TickEvent {
  return {
    type: 'tick',
    t: now,
    price: s.price,
    price0: s.price0,
    liq: s.liq === null ? null : Math.round(s.liq),
    liq0: s.liq0 === null ? null : Math.round(s.liq0),
    totalLiq: s.totalLiq === null ? null : Math.round(s.totalLiq),
    m5: tickFlow(s.m5),
    h1: tickFlow(s.h1),
    ...(skipped > 0 ? { skipped } : {}),
  }
}
