import { HomeSurfaces } from '../../modules/home-surfaces'

import { api } from '@/lib/api/client'
import type { AlertEvent, AlertRule, RiskVerdict, XRayResponse } from '@/lib/api/contract'
import { $alertWallet, $history, getSession, storage } from '@/lib/storage'

/**
 * Bridge to the Android home surfaces (modules/home-surfaces): the Watchdogs widget, the "X-Ray copied" Quick
 * Settings tile and launcher shortcuts. Everything here is best effort and never throws: a phone or launcher
 * without one of these surfaces simply does not get it.
 */

/** One widget row, cached per token so a poll every 90 s does not mean an X-Ray every 90 s. */
interface WidgetRowCache {
  mint: string
  symbol: string
  verdict: RiskVerdict
  score: number | null
  liquidityUsd: number | null
  change24hPct: number | null
  /** When the X-Ray behind these numbers was computed (ms). */
  fetchedAt: number
}

interface WidgetStatePayload {
  signedIn: boolean
  mode: 'watchdogs' | 'recent'
  watchCount: number
  /** When the oldest row's data was fetched (ms); 0 = no data yet. Shown as "Updated hh:mm". */
  updatedAt: number
  rows: Omit<WidgetRowCache, 'fetchedAt'>[]
  lastAlert: { title: string; at: number; test: boolean } | null
}

const ROW_CACHE_KEY = 'home-widget-rows.v1'
/** A row's X-Ray is reused for this long. The server's own cache and the watchdog cron run on a similar clock. */
const ROW_FRESH_MS = 5 * 60_000
const WIDGET_ROWS = 3

export function homeSurfacesAvailable(): boolean {
  return HomeSurfaces !== null
}

function readRowCache(): Record<string, WidgetRowCache> {
  try {
    const raw = storage.getString(ROW_CACHE_KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : null
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, WidgetRowCache>) : {}
  } catch {
    return {}
  }
}

function writeRowCache(rows: WidgetRowCache[]): void {
  try {
    storage.set(ROW_CACHE_KEY, JSON.stringify(Object.fromEntries(rows.map((row) => [row.mint, row]))))
  } catch {
    // The cache only saves requests.
  }
}

function rowFromXRay(xray: XRayResponse): WidgetRowCache {
  const fetched = Date.parse(xray.fetchedAt)
  return {
    mint: xray.mint,
    symbol: xray.token.symbol,
    verdict: xray.risk.verdict,
    score: Number.isFinite(xray.risk.score) ? Math.round(xray.risk.score) : null,
    liquidityUsd: xray.market.liquidityUsd,
    change24hPct: xray.market.change.h24,
    fetchedAt: Number.isFinite(fetched) ? fetched : Date.now(),
  }
}

/** The tokens the widget lists: enabled watchdogs, one row per token, in the order they were armed. */
function watchedMints(rules: AlertRule[]): { mint: string; symbol: string }[] {
  const seen = new Map<string, string>()
  for (const rule of rules) if (rule.enabled && !seen.has(rule.mint)) seen.set(rule.mint, rule.symbol)
  return [...seen].map(([mint, symbol]) => ({ mint, symbol }))
}

function newestAlert(events: AlertEvent[]): WidgetStatePayload['lastAlert'] {
  let newest: AlertEvent | null = null
  for (const event of events) if (!newest || event.at > newest.at) newest = event
  if (!newest) return null
  const at = Date.parse(newest.at)
  return Number.isFinite(at) ? { title: newest.title, at, test: newest.test === true } : null
}

let refreshing: Promise<void> | null = null

/**
 * Rebuilds the widget from the watchdog list and the latest X-Ray of up to three watched tokens, then redraws it.
 * Called after every watchdog poll (foreground loop and background task). Does nothing while no widget is placed,
 * unless `force` is set (right after the user adds one).
 */
export function refreshHomeSurfaces(options: { events?: AlertEvent[]; force?: boolean } = {}): Promise<void> {
  refreshing ??= rebuild(options)
    .catch(() => {
      // A failed refresh leaves the last good state on screen, with its own "Updated" time.
      try {
        HomeSurfaces?.updateWidgets()
      } catch {
        // Nothing else to do.
      }
    })
    .finally(() => {
      refreshing = null
    })
  return refreshing
}

async function populateRows(
  targets: { mint: string; symbol: string; fallbackVerdict?: RiskVerdict; fallbackScore?: number | null }[],
  force: boolean,
): Promise<{ rows: Omit<WidgetRowCache, 'fetchedAt'>[]; updatedAt: number }> {
  const cache = readRowCache()
  const now = Date.now()
  const rows: (WidgetRowCache | (Omit<WidgetRowCache, 'fetchedAt'> & { fetchedAt: null }))[] = []
  for (const target of targets.slice(0, WIDGET_ROWS)) {
    const cached = cache[target.mint]
    if (cached && !force && now - cached.fetchedAt < ROW_FRESH_MS) {
      rows.push(cached)
      continue
    }
    const xray = await api.xray(target.mint).catch(() => null)
    if (xray) rows.push(rowFromXRay(xray))
    else if (cached) rows.push(cached)
    else
      rows.push({
        mint: target.mint,
        symbol: target.symbol,
        verdict: target.fallbackVerdict ?? 'UNKNOWN',
        score: target.fallbackScore ?? null,
        liquidityUsd: null,
        change24hPct: null,
        fetchedAt: null,
      })
  }
  const measured = rows.filter((row): row is WidgetRowCache => row.fetchedAt !== null)
  if (measured.length > 0) writeRowCache(measured)
  return {
    rows: rows.map(({ fetchedAt: _fetchedAt, ...row }) => row),
    updatedAt: measured.length > 0 ? Math.min(...measured.map((row) => row.fetchedAt)) : 0,
  }
}

async function rebuild({ events = [], force = false }: { events?: AlertEvent[]; force?: boolean }): Promise<void> {
  const native = HomeSurfaces
  if (!native) return
  if (!force && native.widgetCount() === 0) return

  const session = getSession($alertWallet.get())
  if (session) {
    const list = await api.alerts(session.token)
    const watched = watchedMints(list.alerts)
    if (watched.length > 0) {
      const { rows, updatedAt } = await populateRows(watched, force)
      const state: WidgetStatePayload = {
        signedIn: true,
        mode: 'watchdogs',
        watchCount: watched.length,
        updatedAt,
        rows,
        lastAlert: newestAlert([...list.events, ...events]),
      }
      native.setWidgetState(JSON.stringify(state))
      return
    }
  }

  // Fallback when unsigned or with zero watchdogs: show the user's most recent scanned tokens so the widget
  // is immediately useful right after placing it.
  const recent = $history.get().slice(0, WIDGET_ROWS)
  if (recent.length > 0) {
    const { rows, updatedAt } = await populateRows(
      recent.map((scan) => ({
        mint: scan.mint,
        symbol: scan.symbol,
        fallbackVerdict: scan.verdict,
        fallbackScore: scan.score,
      })),
      force,
    )
    const fallbackAt = Math.max(...recent.map((scan) => scan.at))
    const state: WidgetStatePayload = {
      signedIn: Boolean(session),
      mode: 'recent',
      watchCount: 0,
      updatedAt: updatedAt > 0 ? updatedAt : fallbackAt,
      rows,
      lastAlert: null,
    }
    native.setWidgetState(JSON.stringify(state))
    return
  }

  const state: WidgetStatePayload = {
    signedIn: Boolean(session),
    mode: 'watchdogs',
    watchCount: 0,
    updatedAt: 0,
    rows: [],
    lastAlert: null,
  }
  native.setWidgetState(JSON.stringify(state))
}

// ── Widget and tile buttons (Me tab) ─────────────────────────────────────────

export function canPinWidget(): boolean {
  try {
    return HomeSurfaces?.canPinWidget() ?? false
  } catch {
    return false
  }
}

/**
 * Opens the launcher's "Add widget" dialog. Once the widget lands, it is filled straight away instead of waiting
 * for the next watchdog poll. Returns false when the launcher cannot pin widgets (add it from the widget list).
 */
export function pinWidget(): boolean {
  const native = HomeSurfaces
  if (!native) return false
  let before = 0
  let asked = false
  try {
    before = native.widgetCount()
    asked = native.requestPinAppWidget()
  } catch {
    return false
  }
  if (!asked) return false
  let tries = 0
  const timer = setInterval(() => {
    tries += 1
    let count = before
    try {
      count = native.widgetCount()
    } catch {
      // Keep waiting.
    }
    if (count > before || tries >= 30) {
      clearInterval(timer)
      if (count > before) void refreshHomeSurfaces({ force: true })
    }
  }, 2_000)
  return true
}

export function canAddTile(): boolean {
  try {
    return HomeSurfaces?.canAddTile() ?? false
  } catch {
    return false
  }
}

export type TileResult = 'added' | 'already_added' | 'not_added' | 'unsupported' | 'error'

/** Android 13+: the system "Add tile" dialog. Older Android, or a skin without it: add the tile from the shade editor. */
export async function addTile(): Promise<TileResult> {
  try {
    const result = (await HomeSurfaces?.requestAddTileService()) ?? 'unsupported'
    return result.startsWith('error') ? 'error' : (result as TileResult)
  } catch {
    return 'error'
  }
}

// ── Launcher shortcuts ───────────────────────────────────────────────────────

export function canPinToken(): boolean {
  try {
    return HomeSurfaces?.canPinShortcut() ?? false
  } catch {
    return false
  }
}

/** Asks the launcher to pin a home-screen icon for one token. The icon shows its ticker, never a verdict. */
export function pinToken(mint: string, symbol: string): boolean {
  try {
    return HomeSurfaces?.requestPinShortcut(mint, symbol) ?? false
  } catch {
    return false
  }
}

let lastRecent = ''

function syncRecentTokens(): void {
  const native = HomeSurfaces
  if (!native) return
  const recent = JSON.stringify(
    $history
      .get()
      .slice(0, 2)
      .map(({ mint, symbol }) => ({ mint, symbol })),
  )
  // Launchers rate-limit shortcut updates: only send a real change.
  if (recent === lastRecent) return
  lastRecent = recent
  try {
    native.setRecentTokens(recent)
  } catch {
    lastRecent = ''
  }
}

/**
 * Keeps the launcher shortcuts (Paste, Scan, Watchdogs and the last two X-Rayed tokens) in step with the scan
 * history, and redraws the widget once so its "Updated … ago" line is current. Returns the unsubscribe.
 */
export function startHomeSurfaces(): () => void {
  if (!HomeSurfaces) return () => undefined
  syncRecentTokens()
  try {
    HomeSurfaces.updateWidgets()
  } catch {
    // Nothing placed, or nothing stored yet.
  }
  return $history.listen(() => {
    syncRecentTokens()
    if (HomeSurfaces && HomeSurfaces.widgetCount() > 0) void refreshHomeSurfaces()
  })
}
