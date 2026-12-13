// MintLens Live: one Durable Object (`LiveHub`, SQLite-backed, a single instance named "hub") holds ONE
// upstream socket to CoinGecko's WebSocket and fans a token's main pool out to phones.
//
//   phone ──ws──▶ Worker GET /v1/live/:mint ──▶ LiveHub ──wss──▶ stream.coingecko.com/v1
//
// - Phones connect through the Hibernation API (`acceptWebSocket`), so idle phone sockets cost nothing.
// - The upstream socket is outbound and keeps the object awake, so it is open only while someone watches:
//   a watch keeps G1 (price, liquidity) and G5 (pool stats) for WATCH_GRACE_MS after its last phone leaves,
//   G2 (trades, the expensive channel) only while a phone is on it, and the socket closes UPSTREAM_IDLE_MS
//   after the last watch ends. Upstream pings (every 10 s) drive the housekeeping, so it needs no alarms
//   while open; an alarm is used only to reconnect.
// - Caps: watches, phones per watch / per IP / in total, phone→hub and hub→phone message rates, trades per
//   second per watch, G2 messages per minute per pool, a 30-minute session limit, and a daily budget of
//   upstream-open seconds (Workers Free: 13,000 GB-s of Durable Object duration a day) and of streamed
//   messages (CoinGecko charges 0.1 credit per message).
// - The key travels only in the `x-cg-pro-api-key` header of the upstream request; it is never logged.

import type { Ctx } from './ctx.ts'
import type { Env } from './env.ts'
import {
  applyPrice,
  applyStats,
  applyTrade,
  cleanInsiders,
  mergeInsiders,
  newWatch,
  parseUpstream,
  SubscriptionBook,
  tickOf,
  type AlarmEvent,
  type Insiders,
  type TickEvent,
  type TradeEvent,
  type WatchConfig,
  type WatchState,
} from './live-rules.ts'
import { isBaseOf } from './pools.ts'
import { errorJson, json } from './util.ts'
import { loadPools, pickTopPool } from './xray.ts'

export const LIVE_UPSTREAM_URL = 'https://stream.coingecko.com/v1'

export const LIVE_LIMITS = {
  maxWatches: 25,
  maxPhones: 60,
  maxPhonesPerWatch: 20,
  maxPhonesPerIp: 3,
  /** Phone → hub frames per 10 s (a watch message plus keep-alive pings fit easily). */
  phoneFramesPer10s: 12,
  /** Hub → phone: a token bucket per phone; alarms, status and end frames bypass it. */
  phoneSendPerSec: 10,
  phoneSendBurst: 30,
  /** Trades forwarded per watch: a bucket; beyond it only tagged or large trades go out. */
  tradesPerSec: 4,
  tradesBurst: 8,
  bigTradeUsd: 1_000,
  /** A pool streaming more G2 messages than this per minute loses G2 for G2_PAUSE_MS (credits). */
  g2PerMinute: 240,
  g2PauseMs: 10 * 60_000,
  tickMs: 1_000,
  sessionMs: 30 * 60_000,
  watchGraceMs: 45_000,
  upstreamIdleMs: 10_000,
  maxReconnects: 6,
  /** Upstream-open seconds per UTC day: 18 h = 8,100 GB-s at 128 MB, of the free 13,000. */
  dailyUpstreamSeconds: 64_800,
  /**
   * Streamed data messages per UTC day (50,000 = 5,000 credits): past it G2 stays off until 00:00 UTC; at twice it
   * live view stops for the day (a hard ceiling of about 10,000 credits a day).
   */
  dailyDataMessages: 50_000,
  /** How long a refusal by CoinGecko (bad key, plan) keeps new phones out. */
  unavailableMs: 10 * 60_000,
} as const

/** Close codes phones see; the app does not retry 4002/4003/4004/4009/4400 on its own. */
export const LIVE_CLOSE = {
  busy: 4001,
  live_budget: 4002,
  live_unavailable: 4003,
  session_limit: 4004,
  rate_limited: 4008,
  too_many: 4009,
  upstream_down: 4010,
  bad_request: 4400,
} as const
type EndReason = keyof typeof LIVE_CLOSE

// ── Minimal runtime surface (the Worker builds without @cloudflare/workers-types) ─────────────

export interface LiveSocket {
  send(data: string): void
  close(code?: number, reason?: string): void
  accept?(): void
  addEventListener?(type: string, listener: (event: { data?: unknown }) => void): void
  serializeAttachment?(value: unknown): void
  deserializeAttachment?(): unknown
}

export interface LiveStorage {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  setAlarm(scheduledTime: number): Promise<void>
}

export interface LiveState {
  acceptWebSocket(ws: LiveSocket, tags?: string[]): void
  getWebSockets(tag?: string): LiveSocket[]
  setWebSocketAutoResponse?(pair: unknown): void
  storage: LiveStorage
}

export interface LiveDeps {
  now(): number
  random(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
  /** [client, server] of a new WebSocketPair. */
  pair(): [LiveSocket, LiveSocket]
  /** The 101 response that hands `client` to the caller. */
  upgrade(client: LiveSocket): Response
  /** Opens and accepts the upstream socket. */
  connectUpstream(key: string): Promise<LiveSocket>
}

interface DurableObjectStubLike {
  fetch(request: Request): Promise<Response>
}
export interface LiveHubNamespace {
  idFromName(name: string): unknown
  get(id: unknown): DurableObjectStubLike
}

export interface LiveEnv extends Env {
  LIVE_HUB?: LiveHubNamespace
  /** `off` refuses new live sessions. */
  LIVE?: string
  LIVE_DAILY_UPSTREAM_SECONDS?: string
  LIVE_DAILY_DATA_MESSAGES?: string
}

const g = globalThis as unknown as {
  WebSocketPair?: new () => Record<0 | 1, LiveSocket>
  WebSocketRequestResponsePair?: new (request: string, response: string) => unknown
}

export const workerdDeps: LiveDeps = {
  now: () => Date.now(),
  random: () => Math.random(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  pair() {
    if (!g.WebSocketPair) throw new Error('WebSocketPair is not available in this runtime')
    const pair = new g.WebSocketPair()
    return [pair[0], pair[1]]
  },
  upgrade(client) {
    return new Response(null, { status: 101, webSocket: client } as ResponseInit)
  },
  async connectUpstream(key) {
    const response = await fetch(LIVE_UPSTREAM_URL, { headers: { Upgrade: 'websocket', 'x-cg-pro-api-key': key, 'User-Agent': 'MintLens-Live/1.1' } })
    const ws = (response as unknown as { webSocket?: LiveSocket | null }).webSocket
    if (!ws) throw new Error(`upstream answered HTTP ${response.status}`)
    ws.accept?.()
    return ws
  },
}

// ── Hub ───────────────────────────────────────────────────────────────────────────────────────

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

interface Attachment {
  mint: string
  pool: string
  base: boolean
  ip: string
  joinedAt: number
  insiders: Insiders
}

interface Phone extends Attachment {
  framesIn: number
  framesWindowAt: number
  tokens: number
  refilledAt: number
  statusKey: string
}

interface Watch {
  rules: WatchState
  insiders: Insiders
  idleSince: number | null
  lastTick: TickEvent | null
  lastTickAt: number
  tickTimer: unknown
  skipped: number
  tradeTokens: number
  tradeRefilledAt: number
  g2WindowAt: number
  g2Count: number
  g2PausedUntil: number
}

interface Budget {
  day: string
  upstreamSeconds: number
  messages: number
  dataMessages: number
}

type UpstreamState = 'connecting' | 'live' | 'reconnecting'

export type LiveFrame =
  | { type: 'hello'; mint: string; pool: string; base: boolean; since: number; sessionEndsAt: number; attribution: string }
  | { type: 'status'; state: UpstreamState; trades: 'on' | 'paused' | 'off' }
  | { type: 'end'; reason: EndReason; message: string }
  | TickEvent
  | TradeEvent
  | AlarmEvent

function attachmentOf(p: Attachment): Attachment {
  return { mint: p.mint, pool: p.pool, base: p.base, ip: p.ip, joinedAt: p.joinedAt, insiders: p.insiders }
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const intOr = (raw: string | undefined, fallback: number) => {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

export class LiveHub {
  private readonly state: LiveState
  private readonly env: LiveEnv
  private readonly deps: LiveDeps
  private readonly book = new SubscriptionBook()
  private readonly watches = new Map<string, Watch>()
  private readonly phones = new Map<LiveSocket, Phone>()
  private upstream: LiveSocket | null = null
  private connecting = false
  private welcomed = false
  private upstreamState: UpstreamState = 'connecting'
  private attempts = 0
  private unavailableUntil = 0
  private emptySince: number | null = null
  private tradesRejected = false
  private budget: Budget | null = null
  private accountedAt = 0
  private savedAt = 0

  constructor(state: LiveState, env: LiveEnv, deps: LiveDeps = workerdDeps) {
    this.state = state
    this.env = env
    this.deps = deps
    if (g.WebSocketRequestResponsePair && state.setWebSocketAutoResponse) {
      // Keep-alive pings are answered without waking the object.
      state.setWebSocketAutoResponse(new g.WebSocketRequestResponsePair('ping', 'pong'))
    }
    // After hibernation, the phones are still connected: rebuild the watches from their attachments.
    const now = deps.now()
    for (const ws of state.getWebSockets()) {
      const att = ws.deserializeAttachment?.() as Attachment | null | undefined
      if (!att || typeof att.mint !== 'string') continue
      this.phones.set(ws, this.phoneOf(att, now))
      this.watchFor({ mint: att.mint, pool: att.pool, base: att.base }, now)
    }
    for (const mint of this.watches.keys()) this.refreshInsiders(mint)
  }

  // ── Durable Object handlers ──

  async fetch(request: Request): Promise<Response> {
    await this.loadBudget()
    const url = new URL(request.url)
    if (url.pathname === '/stats') return json(this.stats(), 200, { 'Cache-Control': 'no-store' })
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return errorJson(426, 'Connect with a WebSocket.', 'upgrade_required')

    const now = this.deps.now()
    const mint = url.searchParams.get('mint') ?? ''
    const pool = url.searchParams.get('pool') ?? ''
    const base = url.searchParams.get('base') !== '0'
    const ip = (request.headers.get('X-Live-Client') ?? 'unknown').slice(0, 64)
    const [client, server] = this.deps.pair()

    const refusal = this.admit(mint, pool, ip, now)
    if (refusal) {
      server.accept?.()
      this.sendRaw(server, { type: 'end', reason: refusal.reason, message: refusal.message })
      try {
        server.close(LIVE_CLOSE[refusal.reason], refusal.reason)
      } catch {
        // already closed
      }
      return this.deps.upgrade(client)
    }

    const existing = this.watches.get(mint)
    const cfg: WatchConfig = existing?.rules.cfg ?? { mint, pool, base }
    const att: Attachment = { mint, pool: cfg.pool, base: cfg.base, ip, joinedAt: now, insiders: { dev: null, holders: [] } }
    this.state.acceptWebSocket(server, [cfg.pool])
    server.serializeAttachment?.(att)
    const phone = this.phoneOf(att, now)
    this.phones.set(server, phone)
    const watch = this.watchFor(cfg, now)
    watch.idleSince = null
    this.emptySince = null

    this.sendRaw(server, {
      type: 'hello',
      mint,
      pool: cfg.pool,
      base: cfg.base,
      since: watch.rules.startedAt,
      sessionEndsAt: now + LIVE_LIMITS.sessionMs,
      attribution: 'Live data from CoinGecko',
    })
    this.syncSubscriptions(now)
    this.sendStatus(server, phone, true)
    if (watch.lastTick) this.sendRaw(server, watch.lastTick)
    this.ensureUpstream().catch(() => undefined)
    return this.deps.upgrade(client)
  }

  async webSocketMessage(ws: LiveSocket, message: unknown): Promise<void> {
    await this.loadBudget()
    const now = this.deps.now()
    const phone = this.phones.get(ws)
    if (!phone) {
      this.closeQuietly(ws, 1011, 'unknown')
      return
    }
    if (now - phone.framesWindowAt >= 10_000) {
      phone.framesWindowAt = now
      phone.framesIn = 0
    }
    if (++phone.framesIn > LIVE_LIMITS.phoneFramesPer10s) {
      this.endPhone(ws, 'rate_limited', 'Too many messages from this device.')
      return
    }
    if (typeof message !== 'string' || message.length > 4096) return
    if (message === 'ping') {
      this.sendRaw(ws, 'pong')
      return
    }
    let frame: { type?: unknown } | null = null
    try {
      frame = JSON.parse(message)
    } catch {
      return
    }
    if (frame?.type === 'watch') {
      phone.insiders = cleanInsiders(frame)
      ws.serializeAttachment?.(attachmentOf(phone))
      this.refreshInsiders(phone.mint)
    }
    if (!this.upstream && !this.connecting) await this.ensureUpstream()
  }

  async webSocketClose(ws: LiveSocket, code: number): Promise<void> {
    this.dropPhone(ws)
    this.closeQuietly(ws, 1000, `bye ${code}`)
  }

  async webSocketError(ws: LiveSocket): Promise<void> {
    this.dropPhone(ws)
  }

  async alarm(): Promise<void> {
    await this.loadBudget()
    this.housekeeping()
    if (!this.upstream && this.phones.size > 0) await this.ensureUpstream()
  }

  // ── Admission ──

  private admit(mint: string, pool: string, ip: string, now: number): { reason: EndReason; message: string } | null {
    if (!ADDRESS.test(mint) || !ADDRESS.test(pool)) return { reason: 'bad_request', message: 'Unknown token or pool.' }
    const key = this.env.COINGECKO_API_KEY?.trim()
    if (this.env.LIVE === 'off' || !key || this.env.COINGECKO_API_TIER === 'demo' || now < this.unavailableUntil) {
      return { reason: 'live_unavailable', message: 'Live data is not available on this server right now.' }
    }
    this.rollover(now)
    if (this.budgetSpent()) {
      return { reason: 'live_budget', message: "Today's live-data budget is used up. It resets at 00:00 UTC." }
    }
    if (this.phones.size >= LIVE_LIMITS.maxPhones) return { reason: 'busy', message: 'Live view is busy. Try again in a minute.' }
    let fromIp = 0
    let onWatch = 0
    for (const p of this.phones.values()) {
      if (p.ip === ip) fromIp++
      if (p.mint === mint) onWatch++
    }
    if (fromIp >= LIVE_LIMITS.maxPhonesPerIp) return { reason: 'too_many', message: 'Too many live views open on this device.' }
    if (onWatch >= LIVE_LIMITS.maxPhonesPerWatch) return { reason: 'busy', message: 'Live view is busy. Try again in a minute.' }
    if (!this.watches.has(mint) && this.watches.size >= LIVE_LIMITS.maxWatches) {
      // Make room by ending the longest-idle watch, if any.
      let idlest: string | null = null
      let since = Infinity
      for (const [m, w] of this.watches) if (w.idleSince !== null && w.idleSince < since) [idlest, since] = [m, w.idleSince]
      if (idlest === null) return { reason: 'busy', message: 'Live view is busy. Try again in a minute.' }
      this.endWatch(idlest)
    }
    return null
  }

  // ── Watches and subscriptions ──

  private phoneOf(att: Attachment, now: number): Phone {
    return { ...att, framesIn: 0, framesWindowAt: now, tokens: LIVE_LIMITS.phoneSendBurst, refilledAt: now, statusKey: '' }
  }

  private watchFor(cfg: WatchConfig, now: number): Watch {
    let watch = this.watches.get(cfg.mint)
    if (!watch) {
      watch = {
        rules: newWatch(cfg, now),
        insiders: { dev: null, holders: [] },
        idleSince: null,
        lastTick: null,
        lastTickAt: 0,
        tickTimer: null,
        skipped: 0,
        tradeTokens: LIVE_LIMITS.tradesBurst,
        tradeRefilledAt: now,
        g2WindowAt: now,
        g2Count: 0,
        g2PausedUntil: 0,
      }
      this.watches.set(cfg.mint, watch)
    }
    return watch
  }

  private endWatch(mint: string): void {
    const watch = this.watches.get(mint)
    if (!watch) return
    if (watch.tickTimer !== null) this.deps.clearTimer(watch.tickTimer)
    this.watches.delete(mint)
  }

  private phonesOn(mint: string): Array<[LiveSocket, Phone]> {
    return [...this.phones].filter(([, p]) => p.mint === mint)
  }

  private refreshInsiders(mint: string): void {
    const watch = this.watches.get(mint)
    if (watch) watch.insiders = mergeInsiders(this.phonesOn(mint).map(([, p]) => p.insiders))
  }

  private tradesState(mint: string, now: number): 'on' | 'paused' | 'off' {
    const watch = this.watches.get(mint)
    if (!watch || this.tradesRejected || this.budget!.dataMessages >= this.dailyMessages()) return 'off'
    return watch.g2PausedUntil > now ? 'paused' : 'on'
  }

  private syncSubscriptions(now: number): void {
    const tokens: string[] = []
    const pools = new Set<string>()
    const tradePools = new Set<string>()
    for (const [mint, watch] of this.watches) {
      tokens.push(mint)
      pools.add(watch.rules.cfg.pool)
      if (watch.idleSince === null && this.tradesState(mint, now) === 'on') tradePools.add(watch.rules.cfg.pool)
    }
    this.book.want('G1', tokens)
    this.book.want('G5', pools)
    this.book.want('G2', tradePools)
    this.flush()
  }

  private flush(): void {
    if (!this.upstream || !this.welcomed) return
    for (const frame of this.book.plan()) {
      try {
        this.upstream.send(frame)
      } catch {
        // the close event follows
      }
    }
  }

  // ── Upstream ──

  private async ensureUpstream(): Promise<void> {
    if (this.upstream || this.connecting || this.watches.size === 0 || this.phones.size === 0) return
    const key = this.env.COINGECKO_API_KEY?.trim()
    if (!key) return
    this.connecting = true
    this.setUpstreamState(this.attempts > 0 ? 'reconnecting' : 'connecting')
    let ws: LiveSocket
    try {
      ws = await this.deps.connectUpstream(key)
    } catch {
      this.connecting = false
      this.onUpstreamDown(null)
      return
    }
    this.connecting = false
    this.upstream = ws
    this.welcomed = false
    this.book.reset()
    this.accountedAt = this.deps.now()
    ws.addEventListener?.('message', (event) => this.onUpstream(typeof event.data === 'string' ? event.data : null))
    ws.addEventListener?.('close', () => this.onUpstreamDown(ws))
    ws.addEventListener?.('error', () => this.onUpstreamDown(ws))
  }

  private onUpstream(raw: string | null): void {
    const now = this.deps.now()
    const m = parseUpstream(raw)
    this.count(m !== null && (m.kind === 'price' || m.kind === 'stats' || m.kind === 'trade'), now)
    if (!m) return
    switch (m.kind) {
      case 'welcome':
        this.welcomed = true
        this.attempts = 0
        this.syncSubscriptions(now)
        return
      case 'ping':
        this.housekeeping()
        return
      case 'confirm':
        this.book.confirm(m.channel)
        this.flush()
        if (this.book.settled()) this.setUpstreamState('live')
        return
      case 'reject':
        this.book.reject(m.channel)
        if (m.channel === 'G2') {
          this.tradesRejected = true
          this.syncSubscriptions(now)
          this.broadcastStatus()
          return
        }
        this.refuseAll(now)
        return
      case 'disconnect':
        if (!m.reconnect) this.refuseAll(now)
        return
      case 'status':
        return
      case 'price':
        for (const [mint, watch] of this.watches) {
          if (mint !== m.update.token) continue
          this.emitAlarms(mint, applyPrice(watch.rules, m.update, now))
          this.markDirty(mint, watch, now)
        }
        this.goLive()
        return
      case 'stats':
        for (const [mint, watch] of this.watches) {
          if (watch.rules.cfg.pool !== m.update.pool) continue
          this.emitAlarms(mint, applyStats(watch.rules, m.update, now))
          this.markDirty(mint, watch, now)
        }
        this.goLive()
        return
      case 'trade':
        for (const [mint, watch] of this.watches) {
          if (watch.rules.cfg.pool !== m.update.pool) continue
          this.onTrade(mint, watch, m.update, now)
        }
        this.goLive()
        return
    }
  }

  private onTrade(mint: string, watch: Watch, update: Parameters<typeof applyTrade>[1], now: number): void {
    // Credit guard: a pool this busy costs more than it tells a phone.
    if (now - watch.g2WindowAt >= 60_000) {
      watch.g2WindowAt = now
      watch.g2Count = 0
    }
    if (++watch.g2Count > LIVE_LIMITS.g2PerMinute && watch.g2PausedUntil <= now) {
      watch.g2PausedUntil = now + LIVE_LIMITS.g2PauseMs
      this.syncSubscriptions(now)
      this.broadcastStatus()
    }
    const { trade, alarms } = applyTrade(watch.rules, update, watch.insiders, now)
    this.emitAlarms(mint, alarms)
    if (!trade) return
    const elapsed = (now - watch.tradeRefilledAt) / 1000
    watch.tradeTokens = Math.min(LIVE_LIMITS.tradesBurst, watch.tradeTokens + elapsed * LIVE_LIMITS.tradesPerSec)
    watch.tradeRefilledAt = now
    const important = trade.tags.length > 0 || trade.usd >= LIVE_LIMITS.bigTradeUsd
    if (watch.tradeTokens >= 1) watch.tradeTokens -= 1
    else if (!important) {
      watch.skipped++
      return
    }
    for (const [ws, phone] of this.phonesOn(mint)) this.send(ws, phone, trade, important)
  }

  private onUpstreamDown(ws: LiveSocket | null): void {
    if (ws && ws !== this.upstream) return
    if (this.upstream) this.account(this.deps.now())
    this.upstream = null
    this.welcomed = false
    this.book.reset()
    if (this.phones.size === 0) {
      for (const mint of [...this.watches.keys()]) this.endWatch(mint)
      return
    }
    this.attempts++
    if (this.attempts > LIVE_LIMITS.maxReconnects) {
      this.attempts = 0
      this.endAll('upstream_down', "CoinGecko's live stream is not answering. Try again in a few minutes.")
      return
    }
    this.setUpstreamState('reconnecting')
    const delay = Math.min(60_000, 1000 * 2 ** (this.attempts - 1)) * (0.75 + this.deps.random() * 0.5)
    this.state.storage.setAlarm(this.deps.now() + Math.round(delay)).catch(() => undefined)
  }

  private closeUpstream(): void {
    const ws = this.upstream
    if (!ws) return
    this.account(this.deps.now())
    this.upstream = null
    this.welcomed = false
    this.book.reset()
    this.upstreamState = 'connecting'
    this.closeQuietly(ws, 1000, 'idle')
  }

  private refuseAll(now: number): void {
    this.unavailableUntil = now + LIVE_LIMITS.unavailableMs
    this.endAll('live_unavailable', 'Live data is not available on this server right now.')
    this.closeUpstream()
  }

  // ── Housekeeping (every upstream ping, about every 10 s, and on alarms) ──

  private housekeeping(): void {
    const now = this.deps.now()
    this.account(now)
    for (const [ws, phone] of [...this.phones]) {
      if (now - phone.joinedAt >= LIVE_LIMITS.sessionMs) this.endPhone(ws, 'session_limit', 'Live view paused after 30 minutes. Tap to resume.')
    }
    if (this.budgetSpent()) {
      this.endAll('live_budget', "Today's live-data budget is used up. It resets at 00:00 UTC.")
      this.closeUpstream()
    }
    for (const [mint, watch] of [...this.watches]) {
      if (watch.idleSince !== null && now - watch.idleSince >= LIVE_LIMITS.watchGraceMs) this.endWatch(mint)
    }
    this.syncSubscriptions(now)
    this.broadcastStatus()
    if (this.upstream && this.watches.size === 0) {
      this.emptySince ??= now
      if (now - this.emptySince >= LIVE_LIMITS.upstreamIdleMs) this.closeUpstream()
    } else {
      this.emptySince = null
    }
  }

  // ── Phones ──

  private dropPhone(ws: LiveSocket): void {
    const phone = this.phones.get(ws)
    if (!phone) return
    this.phones.delete(ws)
    const now = this.deps.now()
    const watch = this.watches.get(phone.mint)
    if (watch && this.phonesOn(phone.mint).length === 0) watch.idleSince = now
    this.refreshInsiders(phone.mint)
    if (this.phones.size === 0 && !this.upstream) {
      for (const mint of [...this.watches.keys()]) this.endWatch(mint)
    }
    this.syncSubscriptions(now)
  }

  private endPhone(ws: LiveSocket, reason: EndReason, message: string): void {
    this.sendRaw(ws, { type: 'end', reason, message })
    this.dropPhone(ws)
    this.closeQuietly(ws, LIVE_CLOSE[reason], reason)
  }

  private endAll(reason: EndReason, message: string): void {
    for (const ws of [...this.phones.keys()]) this.endPhone(ws, reason, message)
  }

  private emitAlarms(mint: string, alarms: AlarmEvent[]): void {
    for (const alarm of alarms) for (const [ws, phone] of this.phonesOn(mint)) this.send(ws, phone, alarm, true)
  }

  private markDirty(mint: string, watch: Watch, now: number): void {
    const wait = LIVE_LIMITS.tickMs - (now - watch.lastTickAt)
    if (wait <= 0) {
      this.sendTick(mint, watch)
      return
    }
    if (watch.tickTimer !== null) return
    watch.tickTimer = this.deps.setTimer(() => {
      watch.tickTimer = null
      if (this.watches.get(mint) === watch) this.sendTick(mint, watch)
    }, wait)
  }

  private sendTick(mint: string, watch: Watch): void {
    const now = this.deps.now()
    const tick = tickOf(watch.rules, now, watch.skipped)
    watch.skipped = 0
    watch.lastTick = tick
    watch.lastTickAt = now
    for (const [ws, phone] of this.phonesOn(mint)) this.send(ws, phone, tick, false)
  }

  private goLive(): void {
    if (this.upstreamState !== 'live') this.setUpstreamState('live')
  }

  private setUpstreamState(state: UpstreamState): void {
    this.upstreamState = state
    this.broadcastStatus()
  }

  private broadcastStatus(): void {
    for (const [ws, phone] of this.phones) this.sendStatus(ws, phone, false)
  }

  private sendStatus(ws: LiveSocket, phone: Phone, force: boolean): void {
    const frame: LiveFrame = { type: 'status', state: this.upstreamState, trades: this.tradesState(phone.mint, this.deps.now()) }
    const key = `${frame.state}:${frame.trades}`
    if (!force && key === phone.statusKey) return
    phone.statusKey = key
    this.sendRaw(ws, frame)
  }

  /** Rate-limited send: `priority` frames (alarms, insider trades) always go out. */
  private send(ws: LiveSocket, phone: Phone, frame: LiveFrame, priority: boolean): void {
    const now = this.deps.now()
    phone.tokens = Math.min(LIVE_LIMITS.phoneSendBurst, phone.tokens + ((now - phone.refilledAt) / 1000) * LIVE_LIMITS.phoneSendPerSec)
    phone.refilledAt = now
    if (phone.tokens >= 1) phone.tokens -= 1
    else if (!priority) return
    this.sendRaw(ws, frame)
  }

  private sendRaw(ws: LiveSocket, frame: LiveFrame | string): void {
    try {
      ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame))
    } catch {
      // A dead socket: its close event drops the phone.
    }
  }

  private closeQuietly(ws: LiveSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason)
    } catch {
      // already closed
    }
  }

  // ── Budget ──

  private dailySeconds(): number {
    return intOr(this.env.LIVE_DAILY_UPSTREAM_SECONDS, LIVE_LIMITS.dailyUpstreamSeconds)
  }

  private dailyMessages(): number {
    return intOr(this.env.LIVE_DAILY_DATA_MESSAGES, LIVE_LIMITS.dailyDataMessages)
  }

  /** Out of upstream-open time, or past twice the message allowance: no live view until 00:00 UTC. */
  private budgetSpent(): boolean {
    return this.budget!.upstreamSeconds >= this.dailySeconds() || this.budget!.dataMessages >= 2 * this.dailyMessages()
  }

  private async loadBudget(): Promise<void> {
    if (!this.budget) {
      const stored = await this.state.storage.get<Budget>('budget').catch(() => undefined)
      this.budget = stored && typeof stored.day === 'string' ? stored : { day: utcDay(this.deps.now()), upstreamSeconds: 0, messages: 0, dataMessages: 0 }
    }
    this.rollover(this.deps.now())
  }

  private rollover(now: number): void {
    const day = utcDay(now)
    if (this.budget && this.budget.day !== day) this.budget = { day, upstreamSeconds: 0, messages: 0, dataMessages: 0 }
  }

  private count(data: boolean, now: number): void {
    this.rollover(now)
    if (!this.budget) return
    this.budget.messages++
    if (data) this.budget.dataMessages++
    if (data && this.budget.dataMessages === this.dailyMessages()) {
      this.syncSubscriptions(now)
      this.broadcastStatus()
    }
    if (data && this.budget.dataMessages === 2 * this.dailyMessages()) this.housekeeping()
  }

  /** Adds upstream-open time and saves the budget at most once a minute (Free: 100K rows written a day). */
  private account(now: number): void {
    if (!this.budget) return
    if (this.upstream && this.accountedAt > 0) this.budget.upstreamSeconds += Math.max(0, now - this.accountedAt) / 1000
    this.accountedAt = this.upstream ? now : 0
    this.rollover(now)
    if (now - this.savedAt >= 60_000) {
      this.savedAt = now
      this.state.storage.put('budget', this.budget).catch(() => undefined)
    }
  }

  stats(): Record<string, unknown> {
    const b = this.budget
    return {
      upstream: this.upstream ? (this.welcomed ? this.upstreamState : 'connecting') : 'closed',
      watches: this.watches.size,
      phones: this.phones.size,
      subscriptions: { G1: this.book.subscribed('G1').size, G2: this.book.subscribed('G2').size, G5: this.book.subscribed('G5').size },
      today: b
        ? {
            day: b.day,
            upstreamSeconds: Math.round(b.upstreamSeconds),
            durationGbSeconds: Math.round(b.upstreamSeconds * 0.125),
            dataMessages: b.dataMessages,
            estimatedCredits: Math.round(b.dataMessages * 0.1),
          }
        : null,
      caps: { dailyUpstreamSeconds: this.dailySeconds(), dailyDataMessages: this.dailyMessages(), sessionMinutes: LIVE_LIMITS.sessionMs / 60_000 },
    }
  }
}

// ── Worker side (phase 2 wires these into worker.ts) ─────────────────────────────────────────

function hub(env: LiveEnv): DurableObjectStubLike | null {
  return env.LIVE_HUB ? env.LIVE_HUB.get(env.LIVE_HUB.idFromName('hub')) : null
}

/** GET /v1/live/:mint (WebSocket upgrade): resolves the main pool and hands the socket to the hub. */
export async function openLive(request: Request, ctx: Ctx, mint: string, client: string): Promise<Response> {
  const stub = hub(ctx.env as LiveEnv)
  if (!stub) return errorJson(503, 'Live data is not enabled on this server.', 'live_unavailable')
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return errorJson(426, 'Connect with a WebSocket.', 'upgrade_required')
  if (!ADDRESS.test(mint)) return errorJson(400, 'Not a Solana token address.', 'invalid_address')
  const { pools } = await loadPools(ctx, mint)
  const top = pickTopPool(pools, mint)
  if (!top) return errorJson(404, 'No pool found for this token', 'not_found')
  const target = new URL('https://live-hub/connect')
  target.searchParams.set('mint', mint)
  target.searchParams.set('pool', top.address)
  target.searchParams.set('base', isBaseOf(top, mint) ? '1' : '0')
  return stub.fetch(new Request(target.toString(), { headers: { Upgrade: 'websocket', 'X-Live-Client': client } }))
}

/** GET /v1/live/status: the hub's counters (no addresses, no secrets). */
export async function liveStatus(ctx: Ctx): Promise<Response> {
  const stub = hub(ctx.env as LiveEnv)
  if (!stub) return errorJson(503, 'Live data is not enabled on this server.', 'live_unavailable')
  return stub.fetch(new Request('https://live-hub/stats'))
}
