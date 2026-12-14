import * as BackgroundTask from 'expo-background-task'
import * as Notifications from 'expo-notifications'
import { AndroidImportance, AndroidNotificationVisibility } from 'expo-notifications'
import * as TaskManager from 'expo-task-manager'

import { api } from '@/lib/api/client'
import type { AlertEvent, AlertType } from '@/lib/api/contract'
import { runHeadless } from '@/lib/app-state'
import { USDC_MINT } from '@/lib/config'
import { shortAddress } from '@/lib/format'
import { refreshHomeSurfaces } from '@/lib/home-surfaces'
import { $alertCursor, $alertCursors, $alertWallet, getSession, storage } from '@/lib/storage'

/**
 * Watchdog alerts are delivered as local notifications. The MintLens API evaluates
 * the rules (on a schedule and whenever the app asks); the app collects the
 * resulting events while it is open and from a periodic background task, so no
 * push service or device token ever leaves the phone.
 */

export const WATCHDOG_CHANNEL = 'watchdogs'
/** Collapse-class events (liquidity pulled, verdict turned High risk): maximum importance and a vibration of its own. */
export const CRITICAL_CHANNEL = 'watchdog-critical'
export const WATCHDOG_TASK = 'mintlens-watchdog-poll'

/** Every watchdog notification carries actions: Open X-Ray and Mute 24 h; drops and worsened verdicts add Exit to USDC. */
export const WATCHDOG_CATEGORY = 'watchdog'
export const WATCHDOG_EXIT_CATEGORY = 'watchdog-exit'

/** Action identifiers, as `NotificationResponse.actionIdentifier` reports them. */
export const ACTION_OPEN = 'open'
export const ACTION_EXIT = 'exit'
export const ACTION_MUTE = 'mute'

/** Events about a token losing value or getting riskier: the ones where leaving is a sensible next step. */
const EXIT_TYPES: ReadonlySet<AlertType> = new Set(['LIQUIDITY_DROP_PCT', 'PRICE_BELOW', 'VERDICT_WORSENS'])

export const MUTE_MS = 24 * 60 * 60 * 1000

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
})

let channelReady: Promise<unknown> | null = null

/**
 * The two channels and the action categories. Every action opens MintLens in the foreground: nothing is ever signed
 * or sent from a notification, and Exit only opens a prefilled guarded swap that the user still reviews.
 */
export function ensureChannel(): Promise<unknown> {
  channelReady ??= Promise.all([
    Notifications.setNotificationChannelAsync(WATCHDOG_CHANNEL, {
      name: 'Watchdog alerts',
      description: 'Price, liquidity, holder and verdict changes for the tokens you watch.',
      importance: AndroidImportance.HIGH,
      lightColor: '#3DF5B6',
      vibrationPattern: [0, 160, 110, 160],
      lockscreenVisibility: AndroidNotificationVisibility.PUBLIC,
    }),
    Notifications.setNotificationChannelAsync(CRITICAL_CHANNEL, {
      name: 'Critical watchdog alerts',
      description: 'Liquidity pulled from a token you watch, or its verdict turning High risk.',
      importance: AndroidImportance.MAX,
      lightColor: '#FF5A6E',
      // Three long pulses: tells a collapse apart from an ordinary alert without looking at the phone.
      vibrationPattern: [0, 420, 140, 420, 140, 420],
      lockscreenVisibility: AndroidNotificationVisibility.PUBLIC,
    }),
    Notifications.setNotificationCategoryAsync(WATCHDOG_CATEGORY, [
      { identifier: ACTION_OPEN, buttonTitle: 'Open X-Ray', options: { opensAppToForeground: true } },
      { identifier: ACTION_MUTE, buttonTitle: 'Mute 24 h', options: { opensAppToForeground: true } },
    ]),
    Notifications.setNotificationCategoryAsync(WATCHDOG_EXIT_CATEGORY, [
      { identifier: ACTION_OPEN, buttonTitle: 'Open X-Ray', options: { opensAppToForeground: true } },
      { identifier: ACTION_EXIT, buttonTitle: 'Exit to USDC', options: { opensAppToForeground: true } },
      { identifier: ACTION_MUTE, buttonTitle: 'Mute 24 h', options: { opensAppToForeground: true } },
    ]),
  ]).catch(() => {
    channelReady = null
  })
  return channelReady
}

// ── Mute 24 h ────────────────────────────────────────────────────────────────

const MUTES_KEY = 'watchdog-mutes.v1'
const PENDING_KEY = 'watchdog-pending.v2'
const WALLET_STATE_KEY = 'watchdog-wallet-state.v2'
const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000
const MAX_PENDING_EVENTS = 50
const MAX_DELIVERED_IDS_PER_WALLET = 250
/** Overlap lookback when querying server events so late-arriving or same-timestamp events are never skipped. */
export const ALERT_OVERLAP_WINDOW_MS = 10 * 60 * 1000

/**
 * In-memory delivered IDs per wallet, populated immediately after the OS accepts a notification.
 * Prevents duplicate delivery if persisting `watchdog-wallet-state.v2` fails transiently right after
 * `scheduleNotificationAsync` succeeds, and flushes back to disk on the next poll.
 */
const deliveredMemory = new Map<string, Set<string>>()
const dirtyWalletStates = new Set<string>()
const pollingByWallet = new Map<string, Promise<AlertEvent[]>>()

function rememberDeliveredInMemory(wallet: string, ids: Iterable<string>): void {
  if (!wallet) return
  let set = deliveredMemory.get(wallet)
  if (!set) {
    set = new Set<string>()
    deliveredMemory.set(wallet, set)
  }
  for (const id of ids) {
    if (id) set.add(id)
  }
  if (set.size > MAX_DELIVERED_IDS_PER_WALLET) {
    const trimmed = [...set].slice(set.size - MAX_DELIVERED_IDS_PER_WALLET)
    deliveredMemory.set(wallet, new Set(trimmed))
  }
}

function summaryFingerprint(ids: string[]): string {
  const text = [...ids].sort().join(',')
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

export function eventNotificationIdentifier(wallet: string, eventId: string): string {
  return `watchdog:${wallet || 'default'}:${eventId}`
}

export function summaryNotificationIdentifier(wallet: string, eventIds: string[]): string {
  return `watchdog-summary:${wallet || 'default'}:${summaryFingerprint(eventIds)}`
}

interface PendingNotificationRecord {
  wallet: string
  event: AlertEvent
  queuedAt: number
}

interface WalletNotificationState {
  cursor: string
  floor: string | null
  delivered: string[]
}

function pendingKey(wallet: string, eventId: string): string {
  return `${wallet}:${eventId}`
}

function maxIso(a: string, b: string): string {
  if (!a) return b
  if (!b) return a
  const aMs = Date.parse(a)
  const bMs = Date.parse(b)
  if (Number.isFinite(aMs) && Number.isFinite(bMs)) return bMs > aMs ? b : a
  return b > a ? b : a
}

function sortEventsAsc(events: AlertEvent[]): AlertEvent[] {
  return [...events].sort((a, b) => {
    const aMs = Date.parse(a.at)
    const bMs = Date.parse(b.at)
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs
    if (a.at !== b.at) return a.at < b.at ? -1 : 1
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

function readAllWalletStates(): Record<string, WalletNotificationState> {
  try {
    const raw = storage.getString(WALLET_STATE_KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : null
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, WalletNotificationState> = {}
    for (const [wallet, rec] of Object.entries(parsed as Record<string, Partial<WalletNotificationState>>)) {
      if (!rec || typeof rec !== 'object') continue
      out[wallet] = {
        cursor: typeof rec.cursor === 'string' ? rec.cursor : '',
        floor: typeof rec.floor === 'string' && rec.floor.length > 0 ? rec.floor : null,
        delivered: Array.isArray(rec.delivered)
          ? rec.delivered.filter((id): id is string => typeof id === 'string')
          : [],
      }
    }
    return out
  } catch {
    return {}
  }
}

function readWalletState(wallet: string): WalletNotificationState {
  const existing = readAllWalletStates()[wallet]
  const mem = deliveredMemory.get(wallet)
  if (existing) {
    if (!mem || mem.size === 0) return existing
    return { ...existing, delivered: [...new Set([...existing.delivered, ...mem])] }
  }
  const storedCursor = $alertCursors?.get?.()[wallet]
  return {
    cursor: typeof storedCursor === 'string' ? storedCursor : '',
    floor: null,
    delivered: mem ? [...mem] : [],
  }
}

function writeWalletState(wallet: string, state: WalletNotificationState): boolean {
  const mem = deliveredMemory.get(wallet)
  const unique = [...new Set([...state.delivered, ...(mem ?? [])])]
  const bounded =
    unique.length > MAX_DELIVERED_IDS_PER_WALLET ? unique.slice(unique.length - MAX_DELIVERED_IDS_PER_WALLET) : unique
  const normalized: WalletNotificationState = {
    cursor: state.cursor,
    floor: state.floor,
    delivered: bounded,
  }
  try {
    const all = readAllWalletStates()
    all[wallet] = normalized
    storage.set(WALLET_STATE_KEY, JSON.stringify(all))
    dirtyWalletStates.delete(wallet)
  } catch {
    dirtyWalletStates.add(wallet)
    return false
  }
  try {
    if ($alertCursors?.get && $alertCursors?.set) {
      $alertCursors.set({ ...$alertCursors.get(), [wallet]: normalized.cursor })
    }
    if ($alertWallet.get() === wallet) {
      $alertCursor.set(normalized.cursor)
    }
  } catch {
    // Best effort mirror; primary wallet state is already persisted in storage.
  }
  return true
}

/** Returns the persisted high-water cursor for a specific wallet (defaults to the active alert wallet). */
export function getWalletCursor(wallet = $alertWallet.get()): string {
  if (!wallet) return ''
  return readWalletState(wallet).cursor
}

/** Computes the server `since` query parameter with an overlap lookback, clamped to any sign-in floor. */
export function computeQuerySince(cursor: string, floor: string | null): string | null {
  const cursorMs = cursor ? Date.parse(cursor) : Number.NaN
  const floorMs = floor ? Date.parse(floor) : Number.NaN
  if (Number.isFinite(cursorMs)) {
    const lookbackMs = Math.max(0, cursorMs - ALERT_OVERLAP_WINDOW_MS)
    const sinceMs = Number.isFinite(floorMs) ? Math.max(floorMs, lookbackMs) : lookbackMs
    return new Date(sinceMs).toISOString()
  }
  return Number.isFinite(floorMs) ? new Date(floorMs).toISOString() : null
}

function readPending(now = Date.now()): Record<string, PendingNotificationRecord> {
  try {
    const raw = storage.getString(PENDING_KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : null
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, PendingNotificationRecord> = {}
    for (const [key, rec] of Object.entries(parsed as Record<string, PendingNotificationRecord>)) {
      if (rec?.event?.id && typeof rec.queuedAt === 'number' && now - rec.queuedAt <= PENDING_MAX_AGE_MS) {
        const owner = typeof rec.wallet === 'string' && rec.wallet ? rec.wallet : rec.event.wallet || ''
        out[key] = { ...rec, wallet: owner }
      }
    }
    return out
  } catch {
    return {}
  }
}

function writePending(records: Record<string, PendingNotificationRecord>): boolean {
  try {
    const trimmed = Object.values(records)
      .sort((a, b) => (a.event.at < b.event.at ? 1 : -1))
      .slice(0, MAX_PENDING_EVENTS)
    const next: Record<string, PendingNotificationRecord> = {}
    for (const item of trimmed) next[pendingKey(item.wallet, item.event.id)] = item
    storage.set(PENDING_KEY, JSON.stringify(next))
    return true
  } catch {
    return false
  }
}

function upsertPendingRecords(wallet: string, items: AlertEvent[], now: number): boolean {
  if (items.length === 0) return true
  const current = readPending(now)
  let changed = false
  for (const event of items) {
    const key = pendingKey(wallet, event.id)
    if (!(key in current)) {
      current[key] = { wallet, event, queuedAt: now }
      changed = true
    }
  }
  return changed ? writePending(current) : true
}

function removePendingRecords(wallet: string, ids: Iterable<string>, now = Date.now()): boolean {
  const list = [...ids]
  if (list.length === 0) return true
  const current = readPending(now)
  let changed = false
  for (const id of list) {
    const key = pendingKey(wallet, id)
    if (key in current) {
      delete current[key]
      changed = true
    }
  }
  return changed ? writePending(current) : true
}

function markDelivered(wallet: string, ids: string[]): void {
  if (!wallet || ids.length === 0) return
  rememberDeliveredInMemory(wallet, ids)
  const state = readWalletState(wallet)
  const delivered = [...state.delivered, ...ids]
  writeWalletState(wallet, { ...state, delivered })
  removePendingRecords(wallet, ids)
}

/**
 * Reconciles events already present in Android's presented/scheduled notification lists so a crash or
 * power loss between `scheduleNotificationAsync` and persisting local wallet state does not duplicate them.
 */
async function readOsDeliveredEventIds(wallet: string): Promise<string[]> {
  if (!wallet) return []
  const ids = new Set<string>()
  const prefix = `watchdog:${wallet}:`
  const inspectRequest = (request: { identifier?: unknown; content?: { data?: unknown } } | null | undefined) => {
    if (!request) return
    const identifier = typeof request.identifier === 'string' ? request.identifier : ''
    const data = request.content?.data as Record<string, unknown> | undefined
    const dataWallet = typeof data?.wallet === 'string' ? data.wallet : ''
    const belongsToWallet =
      dataWallet === wallet || identifier.startsWith(prefix) || identifier.startsWith(`watchdog-summary:${wallet}:`)
    if (!belongsToWallet) return
    if (identifier.startsWith(prefix)) {
      const parsedId = identifier.slice(prefix.length)
      if (parsedId) ids.add(parsedId)
    }
    if (typeof data?.eventId === 'string' && data.eventId) ids.add(data.eventId)
    if (Array.isArray(data?.eventIds)) {
      for (const item of data.eventIds) if (typeof item === 'string' && item) ids.add(item)
    }
  }

  const presentedFn = (
    Notifications as {
      getPresentedNotificationsAsync?: () => Promise<
        { request?: { identifier?: unknown; content?: { data?: unknown } } }[]
      >
    }
  ).getPresentedNotificationsAsync
  const scheduledFn = (
    Notifications as {
      getAllScheduledNotificationsAsync?: () => Promise<{ identifier?: unknown; content?: { data?: unknown } }[]>
    }
  ).getAllScheduledNotificationsAsync
  const [presented, scheduled] = await Promise.all([
    presentedFn ? presentedFn().catch(() => []) : Promise.resolve([]),
    scheduledFn ? scheduledFn().catch(() => []) : Promise.resolve([]),
  ])
  for (const item of presented) inspectRequest(item?.request)
  for (const req of scheduled) inspectRequest(req)
  return [...ids]
}

function readMutes(): Record<string, number> {
  try {
    const raw = storage.getString(MUTES_KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : null
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {}
  } catch {
    return {}
  }
}

/** When a token's alerts are muted until (ms since epoch), or null when they are not muted. */
export function mutedUntil(mint: string, now = Date.now()): number | null {
  const until = readMutes()[mint]
  return typeof until === 'number' && until > now ? until : null
}

/** Silences a token's watchdog notifications on this phone for 24 hours. Its rules keep running on the server. */
export function muteMint(mint: string, now = Date.now()): number {
  const until = now + MUTE_MS
  const next: Record<string, number> = {}
  for (const [key, value] of Object.entries(readMutes())) if (value > now) next[key] = value
  next[mint] = until
  try {
    storage.set(MUTES_KEY, JSON.stringify(next))
  } catch {
    // Best effort: the mute then lasts until the app restarts.
  }
  return until
}

export function unmuteMint(mint: string): void {
  const next = readMutes()
  delete next[mint]
  try {
    storage.set(MUTES_KEY, JSON.stringify(next))
  } catch {
    // Nothing else to do.
  }
}

async function notificationPermissionState(): Promise<'granted' | 'denied' | 'error'> {
  try {
    const status = await Notifications.getPermissionsAsync()
    return status.granted ? 'granted' : 'denied'
  } catch {
    return 'error'
  }
}

export async function notificationsAllowed(): Promise<boolean> {
  return (await notificationPermissionState()) === 'granted'
}

/** Asks for the Android 13+ notification permission. Returns whether alerts can be shown. */
export async function requestNotifications(): Promise<boolean> {
  try {
    await ensureChannel()
    const current = await Notifications.getPermissionsAsync()
    if (current.granted) return true
    if (!current.canAskAgain) return false
    const next = await Notifications.requestPermissionsAsync()
    return next.granted
  } catch {
    return false
  }
}

/** Whether an event offers Exit to USDC: a drop or a worsened verdict. */
export function offersExit(event: Pick<AlertEvent, 'type'>): boolean {
  return EXIT_TYPES.has(event.type)
}

/** Collapse-class events use the critical channel. A labelled test alert never does. */
export function isCritical(event: Pick<AlertEvent, 'type' | 'verdict' | 'test'>): boolean {
  if (event.test) return false
  return event.type === 'LIQUIDITY_DROP_PCT' || (event.type === 'VERDICT_WORSENS' && event.verdict === 'DANGER')
}

/** Attribution appended to every local watchdog notification (both CoinGecko & GeckoTerminal on-chain). */
export const NOTIFICATION_ATTRIBUTION = 'Data: CoinGecko · On-chain: GeckoTerminal'
/** Maximum individual notifications sent directly before collapsing the overflow into a summary notification. */
export const MAX_INDIVIDUAL_NOTIFICATIONS = 4

export interface PlannedNotification {
  identifier: string
  kind: 'single' | 'summary'
  eventIds: string[]
  title: string
  body: string
  channelId: string
  categoryIdentifier?: string
  data: Record<string, unknown>
}

/** Builds one local notification payload with deterministic OS identifier, short mint disambiguation, and dual data attribution. */
export function buildEventNotification(
  event: AlertEvent,
  wallet = event.wallet || $alertWallet.get(),
): PlannedNotification {
  const shortMint = shortAddress(event.mint, 4)
  const title = event.title.includes(shortMint) ? event.title : `${event.title} · ${shortMint}`
  const baseBody = event.body.includes(shortMint) ? event.body : `${event.symbol} (${shortMint}): ${event.body}`
  return {
    identifier: eventNotificationIdentifier(wallet, event.id),
    kind: 'single',
    eventIds: [event.id],
    title,
    body: `${baseBody} · ${NOTIFICATION_ATTRIBUTION}`,
    channelId: isCritical(event) ? CRITICAL_CHANNEL : WATCHDOG_CHANNEL,
    categoryIdentifier: offersExit(event) ? WATCHDOG_EXIT_CATEGORY : WATCHDOG_CATEGORY,
    data: {
      wallet,
      mint: event.mint,
      symbol: event.symbol,
      shortAddress: shortMint,
      eventId: event.id,
      eventIds: [event.id],
      type: event.type,
      url: `mintlens://token/${event.mint}`,
    },
  }
}

/**
 * Plans notifications for a batch of newly arrived events.
 * Up to 4 events are shown individually; 5+ events (e.g. 6 arriving together) deliver the 3 highest-priority
 * recent alerts individually plus 1 clear batch summary notification so nothing is silently dropped.
 */
export function planNotificationBatch(events: AlertEvent[], wallet?: string): PlannedNotification[] {
  if (events.length === 0) return []
  const owner = wallet || events[0].wallet || $alertWallet.get()
  if (events.length <= MAX_INDIVIDUAL_NOTIFICATIONS) {
    return events.map((event) => buildEventNotification(event, event.wallet || owner))
  }
  const keepCount = MAX_INDIVIDUAL_NOTIFICATIONS - 1
  // Prioritize critical collapse events, then newest first.
  const ranked = [...events].sort((a, b) => Number(isCritical(b)) - Number(isCritical(a)) || (a.at < b.at ? 1 : -1))
  const highlighted = ranked.slice(0, keepCount)
  const overflow = ranked.slice(keepCount)
  const overflowCount = overflow.length
  const overflowIds = overflow.map((event) => event.id)
  const tokenLabels = [...new Set(events.map((event) => `${event.symbol} (${shortAddress(event.mint, 4)})`))]
  const listedTokens =
    tokenLabels.length > 4
      ? `${tokenLabels.slice(0, 4).join(', ')} +${tokenLabels.length - 4} more`
      : tokenLabels.join(', ')
  const summary: PlannedNotification = {
    identifier: summaryNotificationIdentifier(owner, overflowIds),
    kind: 'summary',
    eventIds: overflowIds,
    title: `${events.length} MintLens watchdog alerts`,
    body: `${listedTokens} (${overflowCount} more in Watchdogs). Tap to review · ${NOTIFICATION_ATTRIBUTION}`,
    channelId: events.some(isCritical) ? CRITICAL_CHANNEL : WATCHDOG_CHANNEL,
    data: {
      wallet: owner,
      kind: 'summary',
      count: events.length,
      eventIds: overflowIds,
      mints: [...new Set(events.map((event) => event.mint))],
      url: 'mintlens://alerts',
    },
  }
  return [...highlighted.map((event) => buildEventNotification(event, event.wallet || owner)), summary]
}

async function schedulePlanned(item: PlannedNotification): Promise<void> {
  await ensureChannel()
  await Notifications.scheduleNotificationAsync({
    identifier: item.identifier,
    content: {
      title: item.title,
      body: item.body,
      ...(item.categoryIdentifier ? { categoryIdentifier: item.categoryIdentifier } : {}),
      data: item.data,
    },
    trigger: { channelId: item.channelId },
  })
}

export async function notifyEvent(event: AlertEvent): Promise<void> {
  const owner = event.wallet || $alertWallet.get()
  await schedulePlanned(buildEventNotification(event, owner))
  markDelivered(owner, [event.id])
}

/** Reads the token address a tapped notification points at. */
export function mintFromResponse(response: Notifications.NotificationResponse | null | undefined): string | null {
  const data = response?.notification.request.content.data as Record<string, unknown> | undefined
  return typeof data?.mint === 'string' ? data.mint : null
}

/** Where a tap on a watchdog notification, or on one of its buttons, leads. */
export type AlertRoute =
  | { kind: 'xray'; mint: string }
  | { kind: 'exit'; mint: string; href: { pathname: '/swap'; params: Record<string, string> } }
  | { kind: 'mute'; mint: string; symbol: string }
  | { kind: 'alerts' }

/**
 * Turns a notification response into a route. The body tap and Open X-Ray open the verdict; Exit opens the guarded
 * swap prefilled to sell the whole balance for USDC (still reviewed and signed by the user, on mainnet only); Mute
 * silences the token for 24 hours; tapping a batch summary opens the Watchdogs tab.
 */
export function routeForResponse(response: Notifications.NotificationResponse | null | undefined): AlertRoute | null {
  if (!response) return null
  const data = response.notification.request.content.data as Record<string, unknown> | undefined
  if (data?.kind === 'summary') return { kind: 'alerts' }
  const mint = mintFromResponse(response)
  if (!mint) return null
  const symbol = typeof data?.symbol === 'string' && data.symbol ? data.symbol : mint.slice(0, 4)
  if (response.actionIdentifier === ACTION_EXIT) {
    return {
      kind: 'exit',
      mint,
      href: { pathname: '/swap', params: { mint, side: 'sell', amount: 'max', out: USDC_MINT, from: 'alert' } },
    }
  }
  if (response.actionIdentifier === ACTION_MUTE) return { kind: 'mute', mint, symbol }
  return { kind: 'xray', mint }
}

/** A key for one response, so a cold-start response read twice (initial read and listener) is handled once. */
export function responseKey(response: Notifications.NotificationResponse): string {
  return `${response.notification.request.identifier}:${response.actionIdentifier}`
}

async function collect(wallet: string, evaluate: boolean): Promise<AlertEvent[]> {
  const session = getSession(wallet)
  if (!session) return []

  // Ask the server to evaluate this wallet's rules now, then query with a per-wallet 10-minute overlap window
  // and deduplicate strictly by event ID so late-arriving (within 10m), equal-timestamp, or wallet-switched
  // events are delivered without skipping or cross-wallet contention.
  if (evaluate) await api.checkAlerts(session.token).catch(() => undefined)
  const now = Date.now()

  // Reconcile against OS presented/scheduled notifications so power loss after scheduling never duplicates alerts.
  const osDelivered = await readOsDeliveredEventIds(wallet)
  if (osDelivered.length > 0) {
    rememberDeliveredInMemory(wallet, osDelivered)
    removePendingRecords(wallet, osDelivered, now)
  }

  const walletState = readWalletState(wallet)
  const querySince = computeQuerySince(walletState.cursor, walletState.floor)
  const { events } = await api.alertEvents(session.token, querySince)

  const floorMs = walletState.floor ? Date.parse(walletState.floor) : Number.NaN
  const delivered = new Set(walletState.delivered)
  const currentPending = readPending(now)
  const seenInResponse = new Set<string>()
  const fresh: AlertEvent[] = []

  for (const event of sortEventsAsc(events)) {
    if (event.wallet && event.wallet !== wallet) continue
    const eventMs = Date.parse(event.at)
    if (Number.isFinite(floorMs) && Number.isFinite(eventMs) && eventMs < floorMs) continue
    if (seenInResponse.has(event.id)) continue
    seenInResponse.add(event.id)

    const key = pendingKey(wallet, event.id)
    if (!delivered.has(event.id) && !(key in currentPending)) {
      fresh.push(event)
    }
  }

  // Persist newly queued events to disk BEFORE advancing the wallet cursor so nothing is lost on crash or transient failure.
  const pendingPersisted = upsertPendingRecords(wallet, fresh, now)

  let nextCursor = walletState.cursor
  if (pendingPersisted && fresh.length > 0) {
    for (const event of fresh) nextCursor = maxIso(nextCursor, event.at)
  }

  // Re-read fresh pending queue synchronously so concurrent polls for other wallets are never clobbered.
  const latestPending = readPending(now)
  const walletPending = sortEventsAsc(
    Object.values(latestPending)
      .filter((rec) => rec.wallet === wallet || (!rec.wallet && (!rec.event.wallet || rec.event.wallet === wallet)))
      .map((rec) => rec.event)
      .filter((event) => !delivered.has(event.id)),
  )

  const completedIds = new Set<string>(osDelivered)

  const persistWalletProgress = () => {
    const latestState = readWalletState(wallet)
    const mergedDelivered = [...new Set([...latestState.delivered, ...delivered, ...completedIds])]
    const mergedCursor = maxIso(latestState.cursor, nextCursor)
    const needsWrite =
      dirtyWalletStates.has(wallet) ||
      mergedCursor !== latestState.cursor ||
      mergedDelivered.length !== latestState.delivered.length ||
      osDelivered.length > 0
    if (needsWrite) {
      writeWalletState(wallet, {
        cursor: mergedCursor,
        floor: latestState.floor ?? walletState.floor,
        delivered: mergedDelivered,
      })
    }
    if (completedIds.size > 0) {
      removePendingRecords(wallet, completedIds, now)
    }
  }

  if (walletPending.length === 0) {
    persistWalletProgress()
    return fresh
  }

  const permission = await notificationPermissionState()
  if (permission === 'denied') {
    // Notifications are explicitly turned off in Android settings: drop pending notifications cleanly
    // instead of retrying forever; events remain visible in the Watchdogs tab.
    for (const event of walletPending) {
      delivered.add(event.id)
      completedIds.add(event.id)
    }
    rememberDeliveredInMemory(wallet, completedIds)
    persistWalletProgress()
    return fresh
  }
  if (permission === 'error') {
    // Transient permission-check error: keep events queued on disk so the next poll retries delivery.
    persistWalletProgress()
    return fresh
  }

  // A muted token stays watched and listed: only its notification is skipped cleanly (never retried later).
  // A test alert always shows.
  const audible: AlertEvent[] = []
  for (const event of walletPending) {
    if (!event.test && mutedUntil(event.mint, now) !== null) {
      delivered.add(event.id)
      completedIds.add(event.id)
    } else {
      audible.push(event)
    }
  }
  if (completedIds.size > 0) rememberDeliveredInMemory(wallet, completedIds)

  for (const planned of planNotificationBatch(audible, wallet)) {
    try {
      await schedulePlanned(planned)
      // Record in memory immediately after OS accepts the notification so a transient disk write error
      // never causes the next poll to schedule a duplicate.
      rememberDeliveredInMemory(wallet, planned.eventIds)
      for (const id of planned.eventIds) {
        delivered.add(id)
        completedIds.add(id)
      }
    } catch {
      // Transient scheduling error: leave planned.eventIds in pending so subsequent polls retry them.
    }
  }

  persistWalletProgress()
  return fresh
}

/**
 * Collects new watchdog events for the active wallet and raises a local notification for each.
 * Isolated per wallet so switching wallets while a previous wallet's poll is in flight starts
 * an independent poll immediately instead of sharing the old wallet's request.
 */
export function pollAlerts(options: { evaluate?: boolean; wallet?: string } = {}): Promise<AlertEvent[]> {
  const wallet = options.wallet ?? $alertWallet.get()
  if (!wallet) return Promise.resolve([])
  const existing = pollingByWallet.get(wallet)
  if (existing) return existing
  const task = collect(wallet, options.evaluate ?? true)
    .then(async (events) => {
      // The home-screen widget shows the watchdogs and the last alert: refresh it after every poll, from the
      // foreground loop and the background task alike. It never fails a poll.
      await refreshHomeSurfaces({ events }).catch(() => undefined)
      return events
    })
    .finally(() => {
      if (pollingByWallet.get(wallet) === task) pollingByWallet.delete(wallet)
    })
  pollingByWallet.set(wallet, task)
  return task
}

/**
 * Marks what already happened as seen for this wallet, so a fresh sign-in does not replay old history.
 * Events carry the server's clock, so the floor starts from the server's time when it is known
 * (a phone whose clock runs ahead would otherwise skip the first alerts), two minutes back.
 */
export function startAlertCursor(serverNow?: string, wallet = $alertWallet.get()): void {
  if (!wallet) return
  const current = readWalletState(wallet)
  if (current.cursor || current.floor) return
  const server = serverNow ? Date.parse(serverNow) : Number.NaN
  const initial = new Date((Number.isFinite(server) ? server : Date.now()) - 120_000).toISOString()
  writeWalletState(wallet, {
    cursor: initial,
    floor: initial,
    delivered: current.delivered,
  })
}

TaskManager.defineTask(WATCHDOG_TASK, async () => {
  try {
    await runHeadless(() => pollAlerts())
    return BackgroundTask.BackgroundTaskResult.Success
  } catch {
    return BackgroundTask.BackgroundTaskResult.Failed
  }
})

export async function registerWatchdogTask(): Promise<void> {
  try {
    if ((await BackgroundTask.getStatusAsync()) !== BackgroundTask.BackgroundTaskStatus.Available) return
    if (await TaskManager.isTaskRegisteredAsync(WATCHDOG_TASK)) return
    // Android's WorkManager never runs periodic work more often than every 15 minutes.
    await BackgroundTask.registerTaskAsync(WATCHDOG_TASK, { minimumInterval: 15 })
  } catch {
    // Background delivery is best effort; foreground polling still works.
  }
}

export async function unregisterWatchdogTask(): Promise<void> {
  try {
    if (await TaskManager.isTaskRegisteredAsync(WATCHDOG_TASK)) await BackgroundTask.unregisterTaskAsync(WATCHDOG_TASK)
  } catch {
    // Nothing to clean up.
  }
}
