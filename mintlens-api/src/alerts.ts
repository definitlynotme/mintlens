import type { AlertCheckResponse, AlertEvent, AlertRule, AlertType, AlertsResponse, RiskVerdict, XRayResponse } from './contract.ts'
import { recall, remember, type Ctx } from './ctx.ts'
import { VERDICT_RANK } from './scoring.ts'
import { seekerAlertLimit } from './seeker.ts'
import { SKR_MINT, isSolanaAddress } from './solana.ts'
import { getStore, type Store } from './store.ts'
import { HttpError, fmtPrice, fmtUsd, num, randomId, round, shortAddress } from './util.ts'
import { recentXRay } from './xray.ts'

/*
 * Watchdogs, sized for the Workers KV free tier (1,000 writes and 1,000 list calls a day):
 *  - Rules are stored per wallet and written only when the user edits them or a rule's state really
 *    changes (it fires, re-arms or takes a new baseline). The latest readings (price, last check time)
 *    are not written per rule: they live in the isolate and in one shared snapshot that the cron saves
 *    at most every 15 minutes.
 *  - Price and liquidity come from one batched CoinGecko call per 30 tokens. Holder, sell-pressure and
 *    verdict rules need a full X-Ray, so each token is scanned at most once per 15 minutes.
 *  - A rule alerts once per crossing (edge-triggered, with a hysteresis band), not on every check.
 */

type Json = Record<string, any>

export const FREE_ALERT_LIMIT = 5
export const SKR_ALERT_LIMIT = 25
const MAX_EVENTS = 50
const EVENTS_TTL_SECONDS = 30 * 24 * 3600
const NET = '/onchain/networks/solana'

/** Rules that stay armed after firing (liquidity, verdict) fire at most this often. */
const COOLDOWN_MS = 30 * 60_000
/** A level rule (price, holders, sells) re-arms no sooner than this after it fired, once its condition has clearly cleared. */
const REARM_AFTER_MS = 60 * 60_000
/** A verdict rule moves its baseline back to a better verdict no sooner than this after it fired. */
const VERDICT_RECOVERY_MS = 2 * 3_600_000
/** How far back past the threshold a level rule's value must go before it re-arms. */
const PRICE_BAND = 0.02
const TOP10_BAND_PTS = 2
const SELL_BAND_PTS = 5
/** Liquidity-drop rules move their baseline up once liquidity has grown by a quarter. */
const LIQUIDITY_RATCHET = 1.25

const CRON_INTERVAL_MS = 5 * 60_000
/** Every third cron round (15 minutes) also scans tokens whose rules need a full X-Ray. */
const SCAN_EVERY_ROUNDS = 3
/** Fresh X-Rays per scan round: each one costs about a dozen subrequests. */
const CRON_SCANS_PER_ROUND = 2
/** A token is X-Rayed for the watchdog at most this often, whichever path asks. */
const SCAN_INTERVAL_MS = 15 * 60_000
/** Readings older than these are not acted on. */
const MARKET_FRESH_MS = 6 * 60_000
const SCAN_FRESH_MS = 20 * 60_000
const MULTI_CHUNK = 30
const CRON_MULTI_CALLS = 3
const CRON_WALLET_CAP = 150
/** Wallets that have not checked in for this long are paused (their rules are kept) until they come back. */
const IDLE_PAUSE_DAYS = 14
const SNAPSHOT_KEY = 'watch:snapshot'
const SNAPSHOT_KEEP_MS = 2 * 3_600_000
const SNAPSHOT_MAX_MINTS = 400
const SNAPSHOT_TTL_SECONDS = 6 * 3600

const ALERT_TYPES: AlertType[] = ['PRICE_ABOVE', 'PRICE_BELOW', 'LIQUIDITY_DROP_PCT', 'TOP10_ABOVE_PCT', 'SELL_PRESSURE_ABOVE_PCT', 'VERDICT_WORSENS']
/** Rule types that need a full X-Ray; the others run on batched price and liquidity. */
const SCAN_TYPES = new Set<AlertType>(['TOP10_ABOVE_PCT', 'SELL_PRESSURE_ABOVE_PCT', 'VERDICT_WORSENS'])

const rulesKey = (wallet: string) => `alerts:${wallet}`
const eventsKey = (wallet: string) => `events:${wallet}`
const pendingKey = (wallet: string) => `watch-pending:${wallet}`
const readingKey = (mint: string) => `watch-reading:${mint}`
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const unique = <T>(items: T[]): T[] => [...new Set(items)]
const newestFirst = (a: AlertEvent, b: AlertEvent) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)

// ── Storage ──────────────────────────────────────────────────────────────────

/** Stored next to each wallet's rules (KV metadata), so the cron can skip idle wallets without reading them. */
type WalletMeta = {
  /** Last day (UTC) the wallet's owner checked in. */
  seen?: string
  /** Enabled rules. */
  n?: number
}

interface StoredRules {
  rules: AlertRule[]
  meta: WalletMeta | null
  exists: boolean
}

function storageDown(): HttpError {
  return new HttpError(503, 'Watchdog storage is temporarily unavailable. Try again shortly.', 'storage_unavailable')
}

function logStorage(what: string, error: unknown): void {
  console.error(`mintlens-api watchdog storage: ${what} failed:`, error instanceof Error ? error.message : 'unknown')
}

/** Storage work on a user's request: a failure becomes a clear 503, never a 500. */
async function guarded<T>(what: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof HttpError) throw error
    logStorage(what, error)
    throw storageDown()
  }
}

function parseList<T>(raw: string | null): T[] {
  if (raw === null) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

async function readRules(store: Store, wallet: string): Promise<StoredRules> {
  const { value, metadata } = await store.getWithMetadata<WalletMeta>(rulesKey(wallet))
  return { rules: parseList<AlertRule>(value), meta: metadata, exists: value !== null }
}

function metaFor(rules: AlertRule[], seen: string | undefined): WalletMeta {
  return { ...(seen ? { seen } : {}), n: rules.filter((rule) => rule.enabled).length }
}

/** A user's own change: KV replaces metadata on every put, so it is written again each time. */
async function writeRules(store: Store, wallet: string, rules: AlertRule[]): Promise<void> {
  const today = dayOf(Date.now())
  if (rules.length === 0) await store.delete(rulesKey(wallet))
  else await store.put(rulesKey(wallet), JSON.stringify(rules), undefined, metaFor(rules, today))
  remember(`seen:${wallet}`, today, 12 * 3_600_000)
}

/** Marks the wallet as active today, at most one write a day, so the cron keeps checking its rules. */
async function touchSeen(store: Store, wallet: string, stored: StoredRules): Promise<void> {
  const today = dayOf(Date.now())
  if (!stored.exists || stored.meta?.seen === today || recall<string>(`seen:${wallet}`) === today) return
  remember(`seen:${wallet}`, today, 12 * 3_600_000)
  try {
    // Re-read right before writing, so a change made a moment ago elsewhere is not overwritten.
    const fresh = await readRules(store, wallet)
    if (fresh.rules.length === 0 || fresh.meta?.seen === today) return
    await store.put(rulesKey(wallet), JSON.stringify(fresh.rules), undefined, metaFor(fresh.rules, today))
  } catch (error) {
    logStorage('activity marker', error)
  }
}

/** Stored events, plus any this isolate raised while storage refused writes. */
async function loadEvents(store: Store, wallet: string): Promise<AlertEvent[]> {
  const pending = recall<AlertEvent[]>(pendingKey(wallet)) ?? []
  let stored: AlertEvent[]
  try {
    stored = parseList<AlertEvent>(await store.get(eventsKey(wallet)))
  } catch (error) {
    logStorage('event read', error)
    if (pending.length > 0) return pending
    throw storageDown()
  }
  if (pending.length === 0) return stored
  const ids = new Set(stored.map((event) => event.id))
  return [...pending.filter((event) => !ids.has(event.id)), ...stored].sort(newestFirst).slice(0, MAX_EVENTS)
}

async function appendEvents(store: Store, wallet: string, fresh: AlertEvent[]): Promise<void> {
  if (fresh.length === 0) return
  try {
    // Re-read right before writing, so events another check stored meanwhile are kept.
    const current = parseList<AlertEvent>(await store.get(eventsKey(wallet)))
    const ids = new Set(current.map((event) => event.id))
    const merged = [...fresh.filter((event) => !ids.has(event.id)), ...current].sort(newestFirst).slice(0, MAX_EVENTS)
    await store.put(eventsKey(wallet), JSON.stringify(merged), EVENTS_TTL_SECONDS)
  } catch (error) {
    // Storage refused (for example the daily write limit): the phone can still collect them from this isolate.
    logStorage('event write', error)
    const pending = recall<AlertEvent[]>(pendingKey(wallet)) ?? []
    remember(pendingKey(wallet), [...fresh, ...pending].sort(newestFirst).slice(0, MAX_EVENTS), 6 * 3_600_000)
  }
}

// ── Readings ─────────────────────────────────────────────────────────────────

/** What the watchdog knows about one token. Market fields and X-Ray fields are timed separately. */
export interface Reading {
  /** When price and liquidity were read (ms); null when they were not. */
  at: number | null
  priceUsd: number | null
  liquidityUsd: number | null
  /** When the X-Ray fields were read (ms); null when the token was not scanned. */
  xrayAt: number | null
  top10Pct: number | null
  sellPct: number | null
  verdict: RiskVerdict | null
  /** False when the scan had gaps: verdict rules then act on a red flag (DANGER) only. */
  complete: boolean
  summary: string | null
}

const EMPTY_READING: Reading = { at: null, priceUsd: null, liquidityUsd: null, xrayAt: null, top10Pct: null, sellPct: null, verdict: null, complete: false, summary: null }

interface Snapshot {
  v: 1
  at: number
  readings: Record<string, Reading>
}

export function readingFromXRay(xray: XRayResponse, now = Date.now()): Reading {
  const fetched = Date.parse(xray.fetchedAt)
  const at = Number.isFinite(fetched) ? fetched : now
  const sell = xray.flow?.sellPressure
  return {
    at,
    priceUsd: xray.market?.priceUsd ?? null,
    liquidityUsd: xray.market?.liquidityUsd ?? null,
    xrayAt: at,
    top10Pct: xray.holders?.top10Pct ?? null,
    sellPct: typeof sell === 'number' ? round(sell * 100, 1) : null,
    verdict: xray.risk?.verdict ?? null,
    complete: xray.risk?.incomplete !== true,
    summary: typeof xray.risk?.summary === 'string' ? xray.risk.summary.slice(0, 240) : null,
  }
}

/** Newer halves win: the market half and the X-Ray half are merged independently. */
function mergeReading(a: Reading | null | undefined, b: Reading | null | undefined): Reading | null {
  if (!a) return b ?? null
  if (!b) return a
  const market = (b.at ?? -1) >= (a.at ?? -1) ? b : a
  const scan = (b.xrayAt ?? -1) >= (a.xrayAt ?? -1) ? b : a
  return {
    at: market.at,
    priceUsd: market.priceUsd,
    liquidityUsd: market.liquidityUsd,
    xrayAt: scan.xrayAt,
    top10Pct: scan.top10Pct,
    sellPct: scan.sellPct,
    verdict: scan.verdict,
    complete: scan.complete,
    summary: scan.summary,
  }
}

function rememberReading(mint: string, reading: Reading): void {
  remember(readingKey(mint), mergeReading(recall<Reading>(readingKey(mint)), reading), SNAPSHOT_KEEP_MS)
}

function latestReading(mint: string, snapshot: Snapshot | null): Reading | null {
  return mergeReading(snapshot?.readings[mint], recall<Reading>(readingKey(mint)))
}

async function loadSnapshot(store: Store): Promise<Snapshot | null> {
  const cached = recall<Snapshot>(SNAPSHOT_KEY)
  if (cached) return cached
  try {
    const raw = await store.get(SNAPSHOT_KEY)
    const parsed = raw ? (JSON.parse(raw) as Partial<Snapshot>) : null
    const snapshot: Snapshot = parsed?.v === 1 && parsed.readings && typeof parsed.readings === 'object' ? (parsed as Snapshot) : { v: 1, at: 0, readings: {} }
    remember(SNAPSHOT_KEY, snapshot, 60_000)
    return snapshot
  } catch (error) {
    logStorage('snapshot read', error)
    return null
  }
}

/** The cron's one shared write: the latest readings, so any isolate can show when each rule was last checked. */
async function saveSnapshot(store: Store, previous: Snapshot | null, mints: string[], now: number): Promise<void> {
  const merged: Record<string, Reading> = { ...(previous?.readings ?? {}) }
  for (const mint of mints) {
    const latest = latestReading(mint, previous)
    if (latest) merged[mint] = latest
  }
  const newest = (r: Reading) => Math.max(r.at ?? 0, r.xrayAt ?? 0)
  const kept = Object.entries(merged)
    .filter(([, reading]) => now - newest(reading) <= SNAPSHOT_KEEP_MS)
    .sort(([, a], [, b]) => newest(b) - newest(a))
    .slice(0, SNAPSHOT_MAX_MINTS)
  if (kept.length === 0) return
  const snapshot: Snapshot = { v: 1, at: now, readings: Object.fromEntries(kept) }
  try {
    await store.put(SNAPSHOT_KEY, JSON.stringify(snapshot), SNAPSHOT_TTL_SECONDS)
    remember(SNAPSHOT_KEY, snapshot, 60_000)
  } catch (error) {
    logStorage('snapshot write', error)
  }
}

/** Price and liquidity for many tokens: one call per 30 addresses, rotating when there are more than `maxCalls` calls' worth. */
async function readMarkets(ctx: Ctx, mints: string[], maxCalls: number, offset: number): Promise<Map<string, Reading>> {
  const sorted = [...mints].sort()
  const chunks: string[][] = []
  for (let k = 0; k < sorted.length; k += MULTI_CHUNK) chunks.push(sorted.slice(k, k + MULTI_CHUNK))
  const picked = chunks.length <= maxCalls ? chunks : Array.from({ length: maxCalls }, (_, i) => chunks[(offset + i) % chunks.length])
  const results = await Promise.all(picked.map((chunk) => ctx.cg.get<Json>(`${NET}/tokens/multi/${chunk.join(',')}`, { ttl: 60 }).catch(() => null)))
  const now = Date.now()
  const out = new Map<string, Reading>()
  for (const res of results) {
    // A copy served from cache because CoinGecko failed may be many minutes old: nothing is decided on it.
    if (!res || !res.ok || res.stale) continue
    for (const row of (Array.isArray(res.data?.data) ? res.data.data : []) as Json[]) {
      const a = row?.attributes
      if (typeof a?.address !== 'string') continue
      out.set(a.address, { ...EMPTY_READING, at: now, priceUsd: num(a.price_usd), liquidityUsd: num(a.total_reserve_in_usd) })
    }
  }
  return out
}

async function scanReading(ctx: Ctx, mint: string): Promise<void> {
  try {
    const xray = await recentXRay(ctx, mint)
    if (xray) rememberReading(mint, readingFromXRay(xray))
  } catch {
    // A token that cannot be scanned right now is simply skipped this round.
  }
}

interface Budget {
  /** Batched price/liquidity calls, and the rotating offset that spreads them when there are more tokens. */
  marketCalls: number
  marketOffset: number
  /** Fresh X-Rays allowed (tokens scanned in the last 15 minutes are never rescanned). */
  scans: number
}

/** Readings recent enough to act on, for the tokens these rules watch. */
async function gatherReadings(ctx: Ctx, rules: AlertRule[], snapshot: Snapshot | null, budget: Budget): Promise<Map<string, Reading>> {
  const marketMints = unique(rules.filter((rule) => !SCAN_TYPES.has(rule.type)).map((rule) => rule.mint))
  const scanMints = unique(rules.filter((rule) => SCAN_TYPES.has(rule.type)).map((rule) => rule.mint))

  if (marketMints.length > 0 && budget.marketCalls > 0) {
    for (const [mint, reading] of await readMarkets(ctx, marketMints, budget.marketCalls, budget.marketOffset)) rememberReading(mint, reading)
  }
  if (budget.scans > 0 && scanMints.length > 0) {
    const started = Date.now()
    const lastScan = (mint: string) => latestReading(mint, snapshot)?.xrayAt ?? 0
    const due = scanMints.filter((mint) => started - lastScan(mint) >= SCAN_INTERVAL_MS).sort((a, b) => lastScan(a) - lastScan(b))
    await Promise.all(due.slice(0, budget.scans).map((mint) => scanReading(ctx, mint)))
  }

  const now = Date.now()
  const readings = new Map<string, Reading>()
  for (const mint of unique([...marketMints, ...scanMints])) {
    const latest = latestReading(mint, snapshot)
    if (!latest) continue
    const marketOk = latest.at !== null && now - latest.at <= MARKET_FRESH_MS
    const scanOk = latest.xrayAt !== null && now - latest.xrayAt <= SCAN_FRESH_MS
    if (!marketOk && !scanOk) continue
    readings.set(mint, {
      ...latest,
      ...(marketOk ? {} : { at: null, priceUsd: null, liquidityUsd: null }),
      ...(scanOk ? {} : { xrayAt: null, top10Pct: null, sellPct: null, verdict: null, complete: false, summary: null }),
    })
  }
  return readings
}

// ── Evaluation ───────────────────────────────────────────────────────────────

type RuntimeFields = Partial<Pick<AlertRule, 'armed' | 'baseline' | 'lastTriggeredAt' | 'lastCheckedAt' | 'lastValue'>>

export interface Evaluation {
  value: number | null
  event: Omit<AlertEvent, 'id'> | null
  /** New stored state when it differs from the rule's: it fired, re-armed or took a new baseline. */
  change: RuntimeFields | null
}

const VERDICT_LABEL: Record<RiskVerdict, string> = { SAFE: 'Low risk', CAUTION: 'Caution', DANGER: 'High risk', UNKNOWN: 'Unknown' }

/** Rules saved before re-arming existed carry no `armed` flag: one that already fired waits for its condition to clear. */
export function isArmed(rule: AlertRule): boolean {
  return rule.armed ?? rule.lastTriggeredAt === null
}

/** Pure rule evaluation against a reading. Exported for tests. */
export function evaluateReading(rule: AlertRule, reading: Reading, now: number): Evaluation {
  const armed = isArmed(rule)
  const triggered = rule.lastTriggeredAt ? Date.parse(rule.lastTriggeredAt) : Number.NaN
  const sinceTrigger = Number.isFinite(triggered) ? now - triggered : Number.POSITIVE_INFINITY
  const sym = rule.symbol
  const tokenTag = `${sym} (${shortAddress(rule.mint)})`
  const quiet = (value: number | null, change: RuntimeFields | null = null): Evaluation => ({ value, event: null, change })
  const fire = (value: number, title: string, body: string, change: RuntimeFields): Evaluation => {
    const at = new Date(now).toISOString()
    return {
      value,
      event: { ruleId: rule.id, wallet: rule.wallet, mint: rule.mint, symbol: sym, type: rule.type, title, body, value, verdict: reading.verdict, at },
      change: { ...change, lastTriggeredAt: at },
    }
  }
  /** Level rules alert once when the value reaches the threshold, and re-arm once it has clearly gone back. */
  const level = (value: number | null, reached: (v: number) => boolean, cleared: (v: number) => boolean, title: (v: number) => string, body: (v: number) => string): Evaluation => {
    if (value === null) return quiet(null)
    if (armed) return reached(value) ? fire(value, title(value), body(value), { armed: false }) : quiet(value)
    return cleared(value) && sinceTrigger >= REARM_AFTER_MS ? quiet(value, { armed: true }) : quiet(value)
  }
  const price = reading.at !== null ? reading.priceUsd : null
  const t = rule.threshold

  switch (rule.type) {
    case 'PRICE_ABOVE':
      return level(price, (v) => v >= t, (v) => v < t * (1 - PRICE_BAND), () => `${sym} above ${fmtPrice(t)}`, (v) => `${tokenTag} is trading at ${fmtPrice(v)}.`)
    case 'PRICE_BELOW':
      return level(price, (v) => v <= t, (v) => v > t * (1 + PRICE_BAND), () => `${sym} below ${fmtPrice(t)}`, (v) => `${tokenTag} is trading at ${fmtPrice(v)}.`)
    case 'TOP10_ABOVE_PCT':
      return level(
        reading.xrayAt !== null ? reading.top10Pct : null,
        (v) => v >= t,
        (v) => v < t - TOP10_BAND_PTS,
        (v) => `${sym} whales now hold ${round(v, 1)}%`,
        () => `${tokenTag}: top 10 wallets crossed your ${t}% concentration limit.`,
      )
    case 'SELL_PRESSURE_ABOVE_PCT':
      return level(
        reading.xrayAt !== null ? reading.sellPct : null,
        (v) => v >= t,
        (v) => v < t - SELL_BAND_PTS,
        () => `${sym} is being dumped`,
        (v) => `${tokenTag}: ${Math.round(v)}% of recent trades are sells (your limit: ${t}%).`,
      )
    case 'LIQUIDITY_DROP_PCT': {
      const liquidity = reading.at !== null ? reading.liquidityUsd : null
      if (liquidity === null) return quiet(null)
      const base = rule.baseline.liquidityUsd
      if (base === null || base <= 0) {
        // Wait for the first positive liquidity reading before arming a valid baseline.
        if (liquidity <= 0) return quiet(null)
        return quiet(0, { baseline: { ...rule.baseline, liquidityUsd: liquidity }, armed: true })
      }
      const rebase: RuntimeFields = { baseline: { ...rule.baseline, liquidityUsd: liquidity }, armed: true }
      // A rule that fired before re-arming existed: measure from here.
      if (!armed) return quiet(0, rebase)
      const drop = round(((base - liquidity) / base) * 100, 2)
      if (drop >= t) {
        if (sinceTrigger < COOLDOWN_MS) return quiet(drop)
        // The new level is the baseline: the same drop is reported once, a further drop again.
        return fire(drop, `${sym} liquidity down ${Math.round(drop)}%`, `${tokenTag} liquidity fell from ${fmtUsd(base)} to ${fmtUsd(liquidity)}. This is how rug pulls start.`, rebase)
      }
      // Liquidity that grew is the level to defend now: a later pull is measured from the top.
      if (liquidity >= base * LIQUIDITY_RATCHET) return quiet(drop, rebase)
      return quiet(drop)
    }
    case 'VERDICT_WORSENS': {
      const verdict = reading.xrayAt !== null ? reading.verdict : null
      if (verdict === null || verdict === 'UNKNOWN') return quiet(null)
      const value = VERDICT_RANK[verdict]
      // A scan with gaps is capped at Caution: that is missing data, not a worse token. A red flag still counts.
      if (!reading.complete && verdict !== 'DANGER') return quiet(value)
      const base = rule.baseline.verdict
      const rebase: RuntimeFields = { baseline: { ...rule.baseline, verdict }, armed: true }
      if (base === null || base === 'UNKNOWN' || !armed) return quiet(value, rebase)
      if (value > VERDICT_RANK[base]) {
        if (sinceTrigger < COOLDOWN_MS) return quiet(value)
        const summary = reading.summary ? ` ${reading.summary}` : ''
        return fire(value, `${sym} risk got worse`, `${tokenTag} verdict moved from ${VERDICT_LABEL[base]} to ${VERDICT_LABEL[verdict]}.${summary}`, rebase)
      }
      // Recovered on a complete scan after the recovery window (measured from last trigger, or from creation for
      // legacy High-risk rules that never fired): rebase lower so a later turn for the worse will alert.
      const refAt = rule.lastTriggeredAt ? Date.parse(rule.lastTriggeredAt) : Date.parse(rule.createdAt)
      const sinceRef = Number.isFinite(refAt) ? now - refAt : Number.POSITIVE_INFINITY
      if (value < VERDICT_RANK[base] && reading.complete && sinceRef >= VERDICT_RECOVERY_MS) return quiet(value, rebase)
      return quiet(value)
    }
  }
  return quiet(null)
}

/** Evaluates a rule against an X-Ray. Exported for tests. */
export function evaluateRule(rule: AlertRule, xray: XRayResponse, now: number): Evaluation {
  return evaluateReading(rule, readingFromXRay(xray, now), now)
}

/** The value and time of the newest reading any path has taken since the rule was last stored. */
function withLatest(rule: AlertRule, reading: Reading | null): AlertRule {
  if (!reading || !rule.enabled) return rule
  const at = SCAN_TYPES.has(rule.type) ? reading.xrayAt : reading.at
  if (at === null) return rule
  const stored = rule.lastCheckedAt ? Date.parse(rule.lastCheckedAt) : Number.NaN
  if (Number.isFinite(stored) && stored >= at) return rule
  return { ...rule, lastCheckedAt: new Date(at).toISOString(), lastValue: evaluateReading(rule, reading, at).value }
}

/**
 * Evaluates one wallet's rules. Writes only when a rule's state changed, after reading the rules again
 * and merging by id, so a rule added, paused or deleted meanwhile is kept as the user left it.
 */
async function settleWallet(store: Store, wallet: string, rules: AlertRule[], readings: Map<string, Reading>, now: number): Promise<{ checked: number; events: AlertEvent[] }> {
  const updates = new Map<string, RuntimeFields>()
  let events: AlertEvent[] = []
  let checked = 0
  let changed = false
  for (const rule of rules) {
    if (!rule.enabled) continue
    const reading = readings.get(rule.mint)
    const at = reading ? (SCAN_TYPES.has(rule.type) ? reading.xrayAt : reading.at) : null
    if (!reading || at === null) continue
    checked++
    const result = evaluateReading(rule, reading, now)
    if (result.event) events.push({ ...result.event, id: randomId() })
    if (result.change) changed = true
    updates.set(rule.id, { ...(result.change ?? {}), lastCheckedAt: new Date(at).toISOString(), lastValue: result.value })
  }
  if (changed) {
    try {
      const fresh = await readRules(store, wallet)
      const live = new Map(fresh.rules.map((rule) => [rule.id, rule]))
      events = events.filter((event) => live.get(event.ruleId)?.enabled === true)
      if (fresh.rules.length > 0) {
        const merged = fresh.rules.map((rule) => (updates.has(rule.id) ? { ...rule, ...updates.get(rule.id) } : rule))
        await store.put(rulesKey(wallet), JSON.stringify(merged), undefined, metaFor(merged, fresh.meta?.seen ?? dayOf(now)))
      }
    } catch (error) {
      // The alert still goes out; at worst it repeats once the condition is seen again.
      logStorage('rule state write', error)
    }
  }
  await appendEvents(store, wallet, events)
  return { checked, events }
}

// ── API ──────────────────────────────────────────────────────────────────────

/**
 * The Seeker tier raises the watchdog limit: a Seeker Genesis Token, or enough SKR, both checked on
 * the server for the signed-in wallet (see seeker.ts).
 * Throws a 503 when neither can be read: an RPC outage must never look like "no perk".
 */
export async function alertLimit(ctx: Ctx, wallet: string): Promise<number> {
  const limit = (await seekerAlertLimit(ctx, wallet)) >= SKR_ALERT_LIMIT ? SKR_ALERT_LIMIT : FREE_ALERT_LIMIT
  remember(`alert-limit:${wallet}`, limit, 24 * 3_600_000)
  return limit
}

/** Flags a stored rule that cannot currently fire (e.g. a legacy VERDICT_WORSENS rule starting at High risk). */
export function ineffectiveReasonFor(rule: Pick<AlertRule, 'type' | 'baseline' | 'lastTriggeredAt'>): string | null {
  if (rule.type === 'VERDICT_WORSENS' && rule.baseline.verdict === 'DANGER' && rule.lastTriggeredAt === null) {
    return 'Already rated High risk — "Verdict gets worse" cannot trigger unless risk improves first. Replace with a liquidity or price alert.'
  }
  return null
}

/** Flags an enabled rule waiting for its first valid baseline reading before it can protect. */
export function pendingBaselineReasonFor(rule: Pick<AlertRule, 'type' | 'baseline'>): string | null {
  if (rule.type === 'LIQUIDITY_DROP_PCT' && (rule.baseline.liquidityUsd === null || rule.baseline.liquidityUsd <= 0)) {
    return 'Waiting for first positive liquidity reading — not protecting yet. Use a price alert for immediate coverage.'
  }
  return null
}

export async function listAlerts(ctx: Ctx, wallet: string): Promise<AlertsResponse> {
  const store = getStore(ctx.env)
  const [stored, events, known] = await Promise.all([guarded('rule read', () => readRules(store, wallet)), loadEvents(store, wallet), alertLimit(ctx, wallet).catch(() => null)])
  await touchSeen(store, wallet, stored)
  const snapshot = await loadSnapshot(store)
  const alerts = stored.rules.map((rule) => {
    const merged = withLatest(rule, latestReading(rule.mint, snapshot))
    const reason = ineffectiveReasonFor(merged)
    const pending = pendingBaselineReasonFor(merged)
    return {
      ...merged,
      ...(reason ? { ineffectiveReason: reason } : {}),
      ...(pending ? { pendingBaselineReason: pending } : {}),
    }
  })
  // Display only: when the chain cannot be read, show the last limit seen, or what the stored watchdogs imply.
  const limit = known ?? recall<number>(`alert-limit:${wallet}`) ?? (alerts.length > FREE_ALERT_LIMIT ? SKR_ALERT_LIMIT : FREE_ALERT_LIMIT)
  const marketCheckMinutes = Math.round(CRON_INTERVAL_MS / 60_000)
  const deepScanMinutes = Math.round((CRON_INTERVAL_MS * SCAN_EVERY_ROUNDS) / 60_000)
  const enabledAlerts = alerts.filter((rule) => rule.enabled)
  const queuedDeepScanMints = unique(enabledAlerts.filter((rule) => SCAN_TYPES.has(rule.type)).map((rule) => rule.mint)).length
  const latestCheckedMs = enabledAlerts.reduce<number | null>((latest, rule) => {
    const t = rule.lastCheckedAt ? Date.parse(rule.lastCheckedAt) : Number.NaN
    if (!Number.isFinite(t)) return latest
    return latest === null || t > latest ? t : latest
  }, null)
  const schedule = {
    marketCheckMinutes,
    deepScanMinutes,
    deepScansPerRound: CRON_SCANS_PER_ROUND,
    queuedDeepScanMints,
    estimatedDeepScanMinutes: queuedDeepScanMints === 0 ? 0 : Math.ceil(queuedDeepScanMints / CRON_SCANS_PER_ROUND) * deepScanMinutes,
    sharedDeepScanBudget: true,
    lastSuccessfulCheckAt: latestCheckedMs !== null ? new Date(latestCheckedMs).toISOString() : null,
  }
  return { wallet, limit, alerts, events, schedule }
}

function validateThreshold(type: AlertType, threshold: unknown): number {
  if (type === 'VERDICT_WORSENS') return 0
  const value = Number(threshold)
  if (!Number.isFinite(value) || value <= 0) throw new HttpError(400, 'threshold must be a positive number', 'bad_threshold')
  if (type !== 'PRICE_ABOVE' && type !== 'PRICE_BELOW' && value > 100) throw new HttpError(400, 'Percentage thresholds must be 100 or less', 'bad_threshold')
  return value
}

/** A watchdog whose condition already holds would fire at once or never trigger: say so instead. */
function alreadyMet(type: AlertType, threshold: number, reading: Reading, sym: string, mint: string): string | null {
  const { priceUsd: price, top10Pct: top10, sellPct: sells, verdict } = reading
  if (type === 'VERDICT_WORSENS' && verdict === 'DANGER') {
    return `${sym} (${shortAddress(mint)}) is already rated High risk, so "Verdict gets worse" cannot trigger. Monitor liquidity drops or price instead.`
  }
  if (type === 'PRICE_ABOVE' && price !== null && price >= threshold) return `${sym} is already above ${fmtPrice(threshold)} (now ${fmtPrice(price)}). Pick a higher price.`
  if (type === 'PRICE_BELOW' && price !== null && price <= threshold) return `${sym} is already below ${fmtPrice(threshold)} (now ${fmtPrice(price)}). Pick a lower price.`
  if (type === 'TOP10_ABOVE_PCT' && top10 !== null && top10 >= threshold) return `The top 10 wallets already hold ${round(top10, 1)}% of ${sym}. Pick a limit above that.`
  if (type === 'SELL_PRESSURE_ABOVE_PCT' && sells !== null && sells >= threshold) return `Sells are already ${Math.round(sells)}% of ${sym} trades. Pick a limit above that.`
  return null
}

export async function createAlert(ctx: Ctx, wallet: string, body: { mint?: unknown; type?: unknown; threshold?: unknown }): Promise<AlertsResponse> {
  if (!isSolanaAddress(body.mint)) throw new HttpError(400, 'mint must be a Solana token address', 'bad_mint')
  if (typeof body.type !== 'string' || !ALERT_TYPES.includes(body.type as AlertType)) throw new HttpError(400, 'Unknown alert type', 'bad_type')
  const mint = body.mint
  const type = body.type as AlertType
  const threshold = validateThreshold(type, body.threshold)

  const store = getStore(ctx.env)
  const { rules } = await guarded('rule read', () => readRules(store, wallet))
  // The free allowance needs no chain read. Past it, an unreadable SKR balance is a 503, never a false "limit reached".
  const limit = rules.length < FREE_ALERT_LIMIT ? FREE_ALERT_LIMIT : await alertLimit(ctx, wallet)
  if (rules.length >= limit) {
    throw new HttpError(409, limit === FREE_ALERT_LIMIT ? `Free limit of ${FREE_ALERT_LIMIT} watchdogs reached. Hold SKR or a Seeker Genesis Token to unlock ${SKR_ALERT_LIMIT}.` : `Limit of ${limit} watchdogs reached.`, 'alert_limit')
  }
  if (rules.some((rule) => rule.mint === mint && rule.type === type && rule.threshold === threshold)) {
    throw new HttpError(409, 'This watchdog already exists', 'duplicate_alert')
  }

  const xray = await recentXRay(ctx, mint)
  if (!xray) throw new HttpError(404, 'Token not found', 'not_found')
  const reading = readingFromXRay(xray)
  rememberReading(mint, reading)
  const met = alreadyMet(type, threshold, reading, xray.token.symbol, mint)
  if (met) throw new HttpError(409, met, 'condition_already_met')

  const now = Date.now()
  const rule: AlertRule = {
    id: randomId(),
    wallet,
    mint,
    symbol: xray.token.symbol,
    imageUrl: xray.token.imageUrl,
    type,
    threshold,
    baseline: { priceUsd: xray.market.priceUsd, liquidityUsd: xray.market.liquidityUsd, verdict: xray.risk.verdict },
    enabled: true,
    createdAt: new Date(now).toISOString(),
    lastCheckedAt: null,
    lastTriggeredAt: null,
    lastValue: null,
    armed: true,
  }
  rule.lastValue = evaluateReading(rule, reading, now).value
  await guarded('rule write', async () => {
    // Read again right before writing, so a watchdog saved from another device a moment ago is kept.
    const fresh = await readRules(store, wallet)
    await writeRules(store, wallet, [rule, ...fresh.rules.filter((item) => item.id !== rule.id)])
  })
  return listAlerts(ctx, wallet)
}

export async function updateAlert(ctx: Ctx, wallet: string, id: string, body: { enabled?: unknown }): Promise<AlertsResponse> {
  const store = getStore(ctx.env)
  await guarded('rule write', async () => {
    const { rules } = await readRules(store, wallet)
    const rule = rules.find((item) => item.id === id)
    if (!rule) throw new HttpError(404, 'Watchdog not found', 'not_found')
    if (typeof body.enabled === 'boolean' && body.enabled !== rule.enabled) {
      rule.enabled = body.enabled
      await writeRules(store, wallet, rules)
    }
  })
  return listAlerts(ctx, wallet)
}

export async function deleteAlert(ctx: Ctx, wallet: string, id: string): Promise<AlertsResponse> {
  const store = getStore(ctx.env)
  await guarded('rule write', async () => {
    const { rules } = await readRules(store, wallet)
    const next = rules.filter((rule) => rule.id !== id)
    if (next.length === rules.length) throw new HttpError(404, 'Watchdog not found', 'not_found')
    await writeRules(store, wallet, next)
  })
  return listAlerts(ctx, wallet)
}

/** The phone's check-in: evaluates this wallet's rules now. Writes nothing unless a rule's state changed. */
export async function checkAlerts(ctx: Ctx, wallet: string): Promise<AlertCheckResponse> {
  const store = getStore(ctx.env)
  const stored = await guarded('rule read', () => readRules(store, wallet))
  await touchSeen(store, wallet, stored)
  const active = stored.rules.filter((rule) => rule.enabled)
  if (active.length === 0) return { checkedAt: new Date().toISOString(), checked: 0, events: [] }
  const snapshot = await loadSnapshot(store)
  // One batched market call and at most one fresh X-Ray per check; the rest come from recent readings.
  const readings = await gatherReadings(ctx, active, snapshot, { marketCalls: 1, marketOffset: 0, scans: 1 })
  const settled = await settleWallet(store, wallet, stored.rules, readings, Date.now())
  return { checkedAt: new Date().toISOString(), checked: settled.checked, events: settled.events }
}

/** Events raised at or after `since` (ISO) — polled by the app's background task with an overlap window and deduplicated by ID. */
export async function eventsSince(ctx: Ctx, wallet: string, since: string | null): Promise<AlertCheckResponse> {
  const events = await loadEvents(getStore(ctx.env), wallet)
  const cutoff = since ? Date.parse(since) : Number.NaN
  return {
    checkedAt: new Date().toISOString(),
    checked: 0,
    events: Number.isFinite(cutoff) ? events.filter((e) => Date.parse(e.at) >= cutoff) : events,
  }
}

/** Raises a clearly-labelled test event so the whole notification path can be verified on demand. */
export async function sendTestAlert(ctx: Ctx, wallet: string, body: { mint?: unknown }): Promise<AlertCheckResponse> {
  const mint = isSolanaAddress(body.mint) ? body.mint : SKR_MINT
  const store = getStore(ctx.env)
  // A watchdog on this token already knows its symbol: the test alert then needs no upstream call at all.
  const rule = await readRules(store, wallet)
    .then((stored) => stored.rules.find((item) => item.mint === mint))
    .catch(() => undefined)
  let symbol = rule?.symbol ?? 'SKR'
  let verdict: RiskVerdict | null = rule?.baseline.verdict ?? null
  if (!rule) {
    try {
      const xray = await recentXRay(ctx, mint)
      if (xray) {
        symbol = xray.token.symbol
        verdict = xray.risk.verdict
      }
    } catch {
      // The test alert still goes out without live data.
    }
  }
  const event: AlertEvent = {
    id: randomId(),
    ruleId: 'test',
    wallet,
    mint,
    symbol,
    type: 'LIQUIDITY_DROP_PCT',
    title: `Test alert: ${symbol} watchdog`,
    body: `${symbol} (${shortAddress(mint)}) — This is what a MintLens rug-watch alert looks like. Tap to open the X-Ray.`,
    value: null,
    verdict,
    at: new Date().toISOString(),
    test: true,
  }
  await appendEvents(store, wallet, [event])
  return { checkedAt: event.at, checked: 0, events: [event] }
}

export interface CronReport {
  wallets: number
  paused: number
  checked: number
  events: number
  scanRound: boolean
}

/**
 * Cron entry point (every 5 minutes). Price and liquidity rules are checked every round with batched
 * calls; X-Ray rules every third round. Reads one list, one snapshot and each active wallet's rules;
 * writes only the snapshot (on scan rounds) and whatever really changed.
 */
export async function runScheduledChecks(ctx: Ctx): Promise<CronReport> {
  const store = getStore(ctx.env)
  const started = Date.now()
  const round = Math.floor(started / CRON_INTERVAL_MS)
  const scanRound = round % SCAN_EVERY_ROUNDS === 0
  const report: CronReport = { wallets: 0, paused: 0, checked: 0, events: 0, scanRound }
  // Nobody waits on the cron: slow optional sources get time to answer, so scans come back complete.
  const cron: Ctx = { ...ctx, sourceTimeoutMs: Math.max(ctx.sourceTimeoutMs, 8000) }

  let listed: Array<{ name: string; metadata: WalletMeta | null }>
  try {
    listed = await store.listWithMetadata<WalletMeta>('alerts:', 1000)
  } catch (error) {
    logStorage('wallet list', error)
    return report
  }
  const today = dayOf(started)
  const idleSince = dayOf(started - IDLE_PAUSE_DAYS * 86_400_000)
  const active: Array<{ wallet: string; legacy: boolean }> = []
  for (const entry of listed) {
    const wallet = entry.name.slice('alerts:'.length)
    if (!isSolanaAddress(wallet)) continue
    const meta = entry.metadata
    if (meta?.n === 0) continue
    if (typeof meta?.seen === 'string' && meta.seen < idleSince) {
      report.paused++
      continue
    }
    active.push({ wallet, legacy: typeof meta?.seen !== 'string' })
  }
  const start = active.length > CRON_WALLET_CAP ? (round * CRON_WALLET_CAP) % active.length : 0
  const batch = [...active.slice(start), ...active.slice(0, start)].slice(0, CRON_WALLET_CAP)

  const loaded = (
    await Promise.all(
      batch.map(async ({ wallet, legacy }) => {
        try {
          const stored = await readRules(store, wallet)
          if (legacy && stored.rules.length > 0) {
            // Once: rules saved before activity tracking get a starting date, so idle wallets can be paused later.
            await store.put(rulesKey(wallet), JSON.stringify(stored.rules), undefined, metaFor(stored.rules, today))
            stored.meta = metaFor(stored.rules, today)
          }
          return { wallet, stored }
        } catch (error) {
          logStorage('rule read', error)
          return null
        }
      }),
    )
  ).filter((item) => item !== null)
  report.wallets = loaded.length

  const enabled = loaded.flatMap(({ stored }) => stored.rules.filter((rule) => rule.enabled))
  if (enabled.length === 0) return report
  const snapshot = await loadSnapshot(store)
  const readings = await gatherReadings(cron, enabled, snapshot, { marketCalls: CRON_MULTI_CALLS, marketOffset: round * CRON_MULTI_CALLS, scans: scanRound ? CRON_SCANS_PER_ROUND : 0 })
  for (const { wallet, stored } of loaded) {
    try {
      const settled = await settleWallet(store, wallet, stored.rules, readings, Date.now())
      report.checked += settled.checked
      report.events += settled.events.length
    } catch (error) {
      // One wallet's failure must not starve the others.
      logStorage('wallet check', error)
    }
  }
  if (scanRound) await saveSnapshot(store, snapshot, unique(enabled.map((rule) => rule.mint)), Date.now())
  return report
}
