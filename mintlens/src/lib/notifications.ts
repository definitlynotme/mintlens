import * as BackgroundTask from 'expo-background-task'
import * as Notifications from 'expo-notifications'
import { AndroidImportance, AndroidNotificationVisibility } from 'expo-notifications'
import * as TaskManager from 'expo-task-manager'

import { api } from '@/lib/api/client'
import type { AlertEvent, AlertType } from '@/lib/api/contract'
import { runHeadless } from '@/lib/app-state'
import { USDC_MINT } from '@/lib/config'
import { refreshHomeSurfaces } from '@/lib/home-surfaces'
import { $alertCursor, $alertWallet, getSession, storage } from '@/lib/storage'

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

export async function notificationsAllowed(): Promise<boolean> {
  try {
    const status = await Notifications.getPermissionsAsync()
    return status.granted
  } catch {
    return false
  }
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

export async function notifyEvent(event: AlertEvent): Promise<void> {
  await ensureChannel()
  await Notifications.scheduleNotificationAsync({
    content: {
      title: event.title,
      // Every alert is computed from CoinGecko on-chain data; the notification says so.
      body: `${event.body} · via CoinGecko`,
      categoryIdentifier: offersExit(event) ? WATCHDOG_EXIT_CATEGORY : WATCHDOG_CATEGORY,
      data: {
        mint: event.mint,
        symbol: event.symbol,
        eventId: event.id,
        type: event.type,
        url: `mintlens://token/${event.mint}`,
      },
    },
    trigger: { channelId: isCritical(event) ? CRITICAL_CHANNEL : WATCHDOG_CHANNEL },
  })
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

/**
 * Turns a notification response into a route. The body tap and Open X-Ray open the verdict; Exit opens the guarded
 * swap prefilled to sell the whole balance for USDC (still reviewed and signed by the user, on mainnet only); Mute
 * silences the token for 24 hours.
 */
export function routeForResponse(response: Notifications.NotificationResponse | null | undefined): AlertRoute | null {
  const mint = mintFromResponse(response)
  if (!response || !mint) return null
  const data = response.notification.request.content.data as Record<string, unknown> | undefined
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

let polling: Promise<AlertEvent[]> | null = null

async function collect(evaluate: boolean): Promise<AlertEvent[]> {
  const wallet = $alertWallet.get()
  const session = getSession(wallet)
  if (!session) return []

  // Ask the server to evaluate this wallet's rules now, then pick up everything
  // newer than the cursor — including events the server's own schedule produced.
  if (evaluate) await api.checkAlerts(session.token).catch(() => undefined)
  const cursor = $alertCursor.get()
  const { events } = await api.alertEvents(session.token, cursor || null)
  const fresh = events.filter((event) => !cursor || event.at > cursor).sort((a, b) => (a.at < b.at ? -1 : 1))
  if (fresh.length === 0) return []

  $alertCursor.set(fresh[fresh.length - 1].at)
  if (await notificationsAllowed()) {
    // A muted token stays watched and listed: only its notification is skipped. A test alert always shows.
    const audible = fresh.filter((event) => event.test || mutedUntil(event.mint) === null)
    for (const event of audible.slice(-5)) await notifyEvent(event).catch(() => undefined)
  }
  return fresh
}

/** Collects new watchdog events and raises a notification for each. Safe to call often. */
export function pollAlerts(options: { evaluate?: boolean } = {}): Promise<AlertEvent[]> {
  polling ??= collect(options.evaluate ?? true)
    .then(async (events) => {
      // The home-screen widget shows the watchdogs and the last alert: refresh it after every poll, from the
      // foreground loop and the background task alike. It never fails a poll.
      await refreshHomeSurfaces({ events }).catch(() => undefined)
      return events
    })
    .finally(() => {
      polling = null
    })
  return polling
}

/**
 * Marks what already happened as seen, so a fresh sign-in does not replay history.
 * Events carry the server's clock, so the cursor starts from the server's time when it is known
 * (a phone whose clock runs ahead would otherwise skip the first alerts), two minutes back.
 */
export function startAlertCursor(serverNow?: string): void {
  if ($alertCursor.get()) return
  const server = serverNow ? Date.parse(serverNow) : Number.NaN
  $alertCursor.set(new Date((Number.isFinite(server) ? server : Date.now()) - 120_000).toISOString())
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
