import { atom, type WritableAtom } from 'nanostores'
import { createMMKV } from 'react-native-mmkv'

import type { RiskVerdict } from '@/lib/api/contract'

/** Device-local state. Nothing here leaves the phone. */
export const storage = createMMKV({ id: 'mintlens-app' })

function persistentAtom<T>(key: string, initial: T): WritableAtom<T> {
  let start = initial
  try {
    const raw = storage.getString(key)
    if (raw) start = JSON.parse(raw) as T
  } catch {
    start = initial
  }
  const store = atom<T>(start)
  store.listen((value) => {
    try {
      storage.set(key, JSON.stringify(value))
    } catch {
      // Storage is best effort; the in-memory value stays correct.
    }
  })
  return store
}

export interface ScanRecord {
  mint: string
  symbol: string
  name: string
  imageUrl: string | null
  verdict: RiskVerdict
  score: number
  /** Listed on CoinGecko when scanned; omitted on records saved before this field existed. */
  verified?: boolean
  at: number
}

export interface StampRecord {
  mint: string
  symbol: string
  verdict: RiskVerdict
  score: number
  signature: string
  cluster: 'devnet' | 'mainnet'
  explorerUrl: string
  sponsored: boolean
  at: number
  /** The wallet that signed the stamp. Missing on stamps recorded before it was kept. */
  wallet?: string
  /** The exact memo written on-chain. Missing on stamps recorded before it was kept. */
  memo?: string
}

export interface SessionRecord {
  token: string
  expiresAt: string
}

const MAX_HISTORY = 40

export const $history = persistentAtom<ScanRecord[]>('history.v1', [])
export const $stamps = persistentAtom<StampRecord[]>('stamps.v1', [])
/** Session tokens keyed by wallet address. */
export const $sessions = persistentAtom<Record<string, SessionRecord>>('sessions.v1', {})
/** Optional API endpoint override (Settings → Advanced). Empty string = use the built-in endpoint. */
export const $apiBaseOverride = persistentAtom<string>('api-base.v1', '')
/** ISO timestamp of the newest alert event processed for the active wallet (legacy mirror). */
export const $alertCursor = persistentAtom<string>('alert-cursor.v1', '')
/** Per-wallet alert high-water ISO timestamps keyed by wallet address. */
export const $alertCursors = persistentAtom<Record<string, string>>('alert-cursors.v2', {})
/** Wallet whose alerts the background task should poll. */
export const $alertWallet = persistentAtom<string>('alert-wallet.v1', '')
/** The wallet account last connected, to notice when the wallet hands MintLens a different one. */
export const $lastWallet = persistentAtom<string>('last-wallet.v1', '')

export function recordScan(scan: Omit<ScanRecord, 'at'>): void {
  const rest = $history.get().filter((item) => item.mint !== scan.mint)
  $history.set([{ ...scan, at: Date.now() }, ...rest].slice(0, MAX_HISTORY))
}

export function removeScan(mint: string): void {
  $history.set($history.get().filter((item) => item.mint !== mint))
}

export function clearHistory(): void {
  $history.set([])
}

export function recordStamp(stamp: Omit<StampRecord, 'at'>): void {
  $stamps.set([{ ...stamp, at: Date.now() }, ...$stamps.get()].slice(0, 50))
}

export function getSession(wallet: string | null | undefined): SessionRecord | null {
  if (!wallet) return null
  const session = $sessions.get()[wallet]
  if (!session) return null
  // Treat sessions inside their last minute as expired so a request never races the expiry.
  return Date.parse(session.expiresAt) - 60_000 > Date.now() ? session : null
}

/** The wallet whose session the API stopped accepting, so screens can say why it is signed out. */
export const $endedSession = atom<string>('')

export function saveSession(wallet: string, session: SessionRecord): void {
  $sessions.set({ ...$sessions.get(), [wallet]: session })
  $alertWallet.set(wallet)
  if ($endedSession.get() === wallet) $endedSession.set('')
}

/**
 * Forgets a session token the API turned away (401), so every screen shows the same signed-out
 * state instead of one saying "Signed in" while another says the session expired.
 */
export function forgetToken(token: string): void {
  const sessions = $sessions.get()
  const wallet = Object.keys(sessions).find((key) => sessions[key].token === token)
  if (!wallet) return
  dropSession(wallet)
  $endedSession.set(wallet)
}

export function dropSession(wallet: string): void {
  const next = { ...$sessions.get() }
  delete next[wallet]
  $sessions.set(next)
  if ($alertWallet.get() === wallet) $alertWallet.set('')
}
