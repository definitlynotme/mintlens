import type { AlertCheckResponse, AlertEvent, AlertRule, AlertType, AlertsResponse, RiskVerdict, XRayResponse } from './contract.ts'
import type { Ctx } from './ctx.ts'
import { VERDICT_RANK } from './scoring.ts'
import { SKR_MINT, isSolanaAddress } from './solana.ts'
import { getJson, getStore, type Store } from './store.ts'
import { HttpError, fmtPrice, fmtUsd, randomId, round } from './util.ts'
import { fetchSkrBalance } from './wallet.ts'
import { buildXRay, recentXRay } from './xray.ts'

export const FREE_ALERT_LIMIT = 5
export const SKR_ALERT_LIMIT = 25
const MAX_EVENTS = 50
const COOLDOWN_MS = 30 * 60_000
const CRON_WALLET_CAP = 150

const ALERT_TYPES: AlertType[] = ['PRICE_ABOVE', 'PRICE_BELOW', 'LIQUIDITY_DROP_PCT', 'TOP10_ABOVE_PCT', 'SELL_PRESSURE_ABOVE_PCT', 'VERDICT_WORSENS']

const rulesKey = (wallet: string) => `alerts:${wallet}`
const eventsKey = (wallet: string) => `events:${wallet}`

async function loadRules(store: Store, wallet: string): Promise<AlertRule[]> {
  return getJson<AlertRule[]>(store, rulesKey(wallet), [])
}

async function saveRules(store: Store, wallet: string, rules: AlertRule[]): Promise<void> {
  if (rules.length === 0) await store.delete(rulesKey(wallet))
  else await store.put(rulesKey(wallet), JSON.stringify(rules))
}

async function loadEvents(store: Store, wallet: string): Promise<AlertEvent[]> {
  return getJson<AlertEvent[]>(store, eventsKey(wallet), [])
}

async function appendEvents(store: Store, wallet: string, fresh: AlertEvent[]): Promise<void> {
  if (fresh.length === 0) return
  const events = [...fresh, ...(await loadEvents(store, wallet))].slice(0, MAX_EVENTS)
  await store.put(eventsKey(wallet), JSON.stringify(events), 30 * 24 * 3600)
}

/** Holding SKR raises the watchdog limit — a small, real utility for the Seeker token. */
export async function alertLimit(ctx: Ctx, wallet: string): Promise<number> {
  const min = Number(ctx.env.SKR_PERK_MIN_BALANCE)
  const threshold = Number.isFinite(min) && min > 0 ? min : 100
  try {
    return (await fetchSkrBalance(ctx, wallet)) >= threshold ? SKR_ALERT_LIMIT : FREE_ALERT_LIMIT
  } catch {
    return FREE_ALERT_LIMIT
  }
}

export async function listAlerts(ctx: Ctx, wallet: string): Promise<AlertsResponse> {
  const store = getStore(ctx.env)
  const [alerts, events, limit] = await Promise.all([loadRules(store, wallet), loadEvents(store, wallet), alertLimit(ctx, wallet)])
  return { wallet, limit, alerts, events }
}

function validateThreshold(type: AlertType, threshold: unknown): number {
  if (type === 'VERDICT_WORSENS') return 0
  const value = Number(threshold)
  if (!Number.isFinite(value) || value <= 0) throw new HttpError(400, 'threshold must be a positive number', 'bad_threshold')
  if (type !== 'PRICE_ABOVE' && type !== 'PRICE_BELOW' && value > 100) throw new HttpError(400, 'Percentage thresholds must be 100 or less', 'bad_threshold')
  return value
}

export async function createAlert(ctx: Ctx, wallet: string, body: { mint?: unknown; type?: unknown; threshold?: unknown }): Promise<AlertsResponse> {
  if (!isSolanaAddress(body.mint)) throw new HttpError(400, 'mint must be a Solana token address', 'bad_mint')
  if (typeof body.type !== 'string' || !ALERT_TYPES.includes(body.type as AlertType)) throw new HttpError(400, 'Unknown alert type', 'bad_type')
  const type = body.type as AlertType
  const threshold = validateThreshold(type, body.threshold)

  const store = getStore(ctx.env)
  const [rules, limit] = await Promise.all([loadRules(store, wallet), alertLimit(ctx, wallet)])
  if (rules.length >= limit) {
    throw new HttpError(409, limit === FREE_ALERT_LIMIT ? `Free limit of ${FREE_ALERT_LIMIT} watchdogs reached. Hold SKR to unlock ${SKR_ALERT_LIMIT}.` : `Limit of ${limit} watchdogs reached.`, 'alert_limit')
  }
  if (rules.some((r) => r.mint === body.mint && r.type === type && r.threshold === threshold)) {
    throw new HttpError(409, 'This watchdog already exists', 'duplicate_alert')
  }

  const xray = await recentXRay(ctx, body.mint)
  if (!xray) throw new HttpError(404, 'Token not found', 'not_found')

  const rule: AlertRule = {
    id: randomId(),
    wallet,
    mint: body.mint,
    symbol: xray.token.symbol,
    imageUrl: xray.token.imageUrl,
    type,
    threshold,
    baseline: { priceUsd: xray.market.priceUsd, liquidityUsd: xray.market.liquidityUsd, verdict: xray.risk.verdict },
    enabled: true,
    createdAt: new Date().toISOString(),
    lastCheckedAt: null,
    lastTriggeredAt: null,
    lastValue: currentValue(type, xray, null),
  }
  await saveRules(store, wallet, [rule, ...rules])
  return listAlerts(ctx, wallet)
}

export async function updateAlert(ctx: Ctx, wallet: string, id: string, body: { enabled?: unknown }): Promise<AlertsResponse> {
  const store = getStore(ctx.env)
  const rules = await loadRules(store, wallet)
  const rule = rules.find((r) => r.id === id)
  if (!rule) throw new HttpError(404, 'Watchdog not found', 'not_found')
  if (typeof body.enabled === 'boolean') rule.enabled = body.enabled
  await saveRules(store, wallet, rules)
  return listAlerts(ctx, wallet)
}

export async function deleteAlert(ctx: Ctx, wallet: string, id: string): Promise<AlertsResponse> {
  const store = getStore(ctx.env)
  const rules = await loadRules(store, wallet)
  const next = rules.filter((r) => r.id !== id)
  if (next.length === rules.length) throw new HttpError(404, 'Watchdog not found', 'not_found')
  await saveRules(store, wallet, next)
  return listAlerts(ctx, wallet)
}

function currentValue(type: AlertType, xray: XRayResponse, baseline: AlertRule['baseline'] | null): number | null {
  switch (type) {
    case 'PRICE_ABOVE':
    case 'PRICE_BELOW':
      return xray.market.priceUsd
    case 'LIQUIDITY_DROP_PCT': {
      const base = baseline?.liquidityUsd ?? null
      const now = xray.market.liquidityUsd
      if (base === null || now === null || base <= 0) return baseline ? null : 0
      return round(((base - now) / base) * 100, 2)
    }
    case 'TOP10_ABOVE_PCT':
      return xray.holders.top10Pct
    case 'SELL_PRESSURE_ABOVE_PCT':
      return xray.flow.sellPressure === null ? null : round(xray.flow.sellPressure * 100, 1)
    case 'VERDICT_WORSENS':
      return VERDICT_RANK[xray.risk.verdict]
  }
}

const VERDICT_LABEL: Record<RiskVerdict, string> = { SAFE: 'Low risk', CAUTION: 'Caution', DANGER: 'High risk', UNKNOWN: 'Unknown' }

/** Pure rule evaluation: returns the event to raise, or null. Exported for tests. */
export function evaluateRule(rule: AlertRule, xray: XRayResponse, now: number): { value: number | null; event: Omit<AlertEvent, 'id'> | null } {
  const value = currentValue(rule.type, xray, rule.baseline)
  const sym = rule.symbol
  let hit: { title: string; body: string } | null = null

  if (value !== null) {
    switch (rule.type) {
      case 'PRICE_ABOVE':
        if (value >= rule.threshold) hit = { title: `${sym} above ${fmtPrice(rule.threshold)}`, body: `${sym} is trading at ${fmtPrice(value)}.` }
        break
      case 'PRICE_BELOW':
        if (value <= rule.threshold) hit = { title: `${sym} below ${fmtPrice(rule.threshold)}`, body: `${sym} is trading at ${fmtPrice(value)}.` }
        break
      case 'LIQUIDITY_DROP_PCT':
        if (value >= rule.threshold) hit = { title: `${sym} liquidity down ${Math.round(value)}%`, body: `Liquidity fell from ${fmtUsd(rule.baseline.liquidityUsd)} to ${fmtUsd(xray.market.liquidityUsd)}. This is how rug pulls start.` }
        break
      case 'TOP10_ABOVE_PCT':
        if (value >= rule.threshold) hit = { title: `${sym} whales now hold ${round(value, 1)}%`, body: `The top 10 wallets crossed your ${rule.threshold}% concentration limit.` }
        break
      case 'SELL_PRESSURE_ABOVE_PCT':
        if (value >= rule.threshold) hit = { title: `${sym} is being dumped`, body: `${Math.round(value)}% of recent trades are sells (your limit: ${rule.threshold}%).` }
        break
      case 'VERDICT_WORSENS': {
        const base = rule.baseline.verdict
        // A rate-limited scan is capped at Caution; that is missing data, not a worse token.
        if (base && !xray.risk.incomplete && value > VERDICT_RANK[base]) hit = { title: `${sym} risk got worse`, body: `MintLens verdict moved from ${VERDICT_LABEL[base]} to ${VERDICT_LABEL[xray.risk.verdict]}. ${xray.risk.summary}` }
        break
      }
    }
  }

  const coolingDown = rule.lastTriggeredAt !== null && now - Date.parse(rule.lastTriggeredAt) < COOLDOWN_MS
  if (!hit || coolingDown) return { value, event: null }
  return {
    value,
    event: {
      ruleId: rule.id,
      wallet: rule.wallet,
      mint: rule.mint,
      symbol: sym,
      type: rule.type,
      title: hit.title,
      body: hit.body,
      value,
      verdict: xray.risk.verdict,
      at: new Date(now).toISOString(),
    },
  }
}

async function evaluateWallet(ctx: Ctx, store: Store, wallet: string): Promise<{ checked: number; events: AlertEvent[] }> {
  const rules = await loadRules(store, wallet)
  const active = rules.filter((r) => r.enabled)
  if (active.length === 0) return { checked: 0, events: [] }

  const mints = [...new Set(active.map((r) => r.mint))]
  const xrays = new Map<string, XRayResponse>()
  await Promise.all(
    mints.map(async (mint) => {
      try {
        const xray = await buildXRay(ctx, mint)
        if (xray) xrays.set(mint, xray)
      } catch {
        // A token that cannot be read right now is simply skipped this round.
      }
    }),
  )

  const now = Date.now()
  const events: AlertEvent[] = []
  let checked = 0
  for (const rule of active) {
    const xray = xrays.get(rule.mint)
    if (!xray) continue
    checked++
    const { value, event } = evaluateRule(rule, xray, now)
    rule.lastCheckedAt = new Date(now).toISOString()
    rule.lastValue = value
    if (event) {
      rule.lastTriggeredAt = event.at
      events.push({ ...event, id: randomId() })
    }
  }
  if (checked > 0) await saveRules(store, wallet, rules)
  await appendEvents(store, wallet, events)
  return { checked, events }
}

export async function checkAlerts(ctx: Ctx, wallet: string): Promise<AlertCheckResponse> {
  const result = await evaluateWallet(ctx, getStore(ctx.env), wallet)
  return { checkedAt: new Date().toISOString(), checked: result.checked, events: result.events }
}

/** Events raised since `since` (ISO) — polled by the app's background task. */
export async function eventsSince(ctx: Ctx, wallet: string, since: string | null): Promise<AlertCheckResponse> {
  const events = await loadEvents(getStore(ctx.env), wallet)
  const cutoff = since ? Date.parse(since) : Number.NaN
  return {
    checkedAt: new Date().toISOString(),
    checked: 0,
    events: Number.isFinite(cutoff) ? events.filter((e) => Date.parse(e.at) > cutoff) : events,
  }
}

/** Raises a clearly-labelled test event so the whole notification path can be verified on demand. */
export async function sendTestAlert(ctx: Ctx, wallet: string, body: { mint?: unknown }): Promise<AlertCheckResponse> {
  const mint = isSolanaAddress(body.mint) ? body.mint : SKR_MINT
  const store = getStore(ctx.env)
  // A watchdog on this token already knows its symbol: the test alert then needs no upstream call at all.
  const rule = (await loadRules(store, wallet)).find((item) => item.mint === mint)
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
    body: 'This is what a MintLens rug-watch alert looks like. Tap to open the X-Ray.',
    value: null,
    verdict,
    at: new Date().toISOString(),
    test: true,
  }
  await appendEvents(store, wallet, [event])
  return { checkedAt: event.at, checked: 0, events: [event] }
}

/** Cron entry point: evaluates every wallet's watchdogs so events are waiting when the phone checks in. */
export async function runScheduledChecks(ctx: Ctx): Promise<{ wallets: number; events: number }> {
  const store = getStore(ctx.env)
  const keys = await store.list('alerts:', CRON_WALLET_CAP)
  let events = 0
  for (const key of keys) {
    const wallet = key.slice('alerts:'.length)
    if (!isSolanaAddress(wallet)) continue
    try {
      events += (await evaluateWallet(ctx, store, wallet)).events.length
    } catch {
      // Keep going: one wallet's failure must not starve the others.
    }
  }
  return { wallets: keys.length, events }
}
