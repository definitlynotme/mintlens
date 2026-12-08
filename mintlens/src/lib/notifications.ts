import * as BackgroundTask from 'expo-background-task'
import * as Notifications from 'expo-notifications'
import { AndroidImportance, AndroidNotificationVisibility } from 'expo-notifications'
import * as TaskManager from 'expo-task-manager'

import { api } from '@/lib/api/client'
import type { AlertEvent } from '@/lib/api/contract'
import { runHeadless } from '@/lib/app-state'
import { $alertCursor, $alertWallet, getSession } from '@/lib/storage'

/**
 * Watchdog alerts are delivered as local notifications. The MintLens API evaluates
 * the rules (on a schedule and whenever the app asks); the app collects the
 * resulting events while it is open and from a periodic background task, so no
 * push service or device token ever leaves the phone.
 */

export const WATCHDOG_CHANNEL = 'watchdogs'
export const WATCHDOG_TASK = 'mintlens-watchdog-poll'

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
})

let channelReady: Promise<unknown> | null = null

export function ensureChannel(): Promise<unknown> {
  channelReady ??= Notifications.setNotificationChannelAsync(WATCHDOG_CHANNEL, {
    name: 'Watchdog alerts',
    description: 'Price, liquidity, holder and verdict changes for the tokens you watch.',
    importance: AndroidImportance.HIGH,
    lightColor: '#3DF5B6',
    vibrationPattern: [0, 160, 110, 160],
    lockscreenVisibility: AndroidNotificationVisibility.PUBLIC,
  }).catch(() => {
    channelReady = null
  })
  return channelReady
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

export async function notifyEvent(event: AlertEvent): Promise<void> {
  await ensureChannel()
  await Notifications.scheduleNotificationAsync({
    content: {
      title: event.title,
      body: event.body,
      data: { mint: event.mint, eventId: event.id, url: `mintlens://token/${event.mint}` },
    },
    trigger: { channelId: WATCHDOG_CHANNEL },
  })
}

/** Reads the token address a tapped notification points at. */
export function mintFromResponse(response: Notifications.NotificationResponse | null | undefined): string | null {
  const data = response?.notification.request.content.data as Record<string, unknown> | undefined
  return typeof data?.mint === 'string' ? data.mint : null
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
    for (const event of fresh.slice(-5)) await notifyEvent(event).catch(() => undefined)
  }
  return fresh
}

/** Collects new watchdog events and raises a notification for each. Safe to call often. */
export function pollAlerts(options: { evaluate?: boolean } = {}): Promise<AlertEvent[]> {
  polling ??= collect(options.evaluate ?? true).finally(() => {
    polling = null
  })
  return polling
}

/**
 * Marks what already happened as seen, so a fresh sign-in does not replay history.
 * Events carry the server's clock, so the first cursor starts two minutes back to
 * tolerate a phone whose clock runs slightly ahead.
 */
export function startAlertCursor(): void {
  if (!$alertCursor.get()) $alertCursor.set(new Date(Date.now() - 120_000).toISOString())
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
