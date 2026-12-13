import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { AppState } from 'react-native'

import { apiBase } from '@/lib/config'
import { haptic } from '@/lib/haptics'

/*
 * MintLens Live: a token's main pool streamed from CoinGecko's WebSocket through the MintLens API
 * (GET /v1/live/:mint, a WebSocket). The server keeps one upstream socket for everyone and sends
 * this phone compact frames; the types below mirror `mintlens-api/src/live.ts` and `live-rules.ts`.
 *
 * The socket is open only while the screen is focused and the app is in the foreground, so a phone
 * in a pocket never costs CoinGecko credits or server time.
 */

export interface LiveFlow {
  b: number
  s: number
  bv: number
  sv: number
  traders: number
}

export interface LiveTick {
  type: 'tick'
  t: number
  price: number | null
  price0: number | null
  liq: number | null
  liq0: number | null
  totalLiq: number | null
  m5: LiveFlow | null
  h1: LiveFlow | null
  skipped?: number
}

export interface LiveTrade {
  type: 'trade'
  t: number
  side: 'buy' | 'sell'
  usd: number
  from: string | null
  tags: ('dev' | 'top')[]
  rank?: number
  tx: string
}

export type LiveAlarmReason = 'liquidity_drop' | 'sell_flood' | 'insider_sell'

export interface LiveAlarm {
  type: 'alarm'
  t: number
  reason: LiveAlarmReason
  text: string
  numbers: Record<string, number | string | null>
}

type ServerFrame =
  | {
      type: 'hello'
      mint: string
      pool: string
      base: boolean
      since: number
      sessionEndsAt: number
      attribution: string
    }
  | { type: 'status'; state: 'connecting' | 'live' | 'reconnecting'; trades: 'on' | 'paused' | 'off' }
  | { type: 'end'; reason: string; message: string }
  | LiveTick
  | LiveTrade
  | LiveAlarm

/** What the card shows about the connection. */
export type LiveConnection = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'paused' | 'ended' | 'offline'

export interface LiveState {
  connection: LiveConnection
  trades: 'on' | 'paused' | 'off'
  pool: string | null
  since: number | null
  tick: LiveTick | null
  /** Newest first, at most TAPE_SIZE. */
  tape: (LiveTrade & { id: string })[]
  /** Newest first, at most 5. */
  alarms: (LiveAlarm & { id: string })[]
  /** Why the server ended the session, ready to show. */
  endMessage: string | null
}

export interface LiveInsiders {
  dev?: string | null
  /** The X-Ray's top holders, largest first; only the first 10 are matched. */
  holders?: string[]
}

const TAPE_SIZE = 20
const KEEPALIVE_MS = 25_000
const MAX_RETRIES = 8
/** Close codes after which retrying cannot help: budget, unavailable, session limit, too many, bad request. */
const FINAL_CODES = new Set([4002, 4003, 4004, 4009, 4400])

const INITIAL: LiveState = {
  connection: 'idle',
  trades: 'on',
  pool: null,
  since: null,
  tick: null,
  tape: [],
  alarms: [],
  endMessage: null,
}

type Action =
  | { kind: 'frame'; frame: ServerFrame }
  | { kind: 'connection'; connection: LiveConnection; endMessage?: string | null }
  | { kind: 'reset' }

function reduce(state: LiveState, action: Action): LiveState {
  if (action.kind === 'reset') return INITIAL
  if (action.kind === 'connection') {
    return {
      ...state,
      connection: action.connection,
      endMessage: action.endMessage ?? (action.connection === 'ended' ? state.endMessage : null),
    }
  }
  const f = action.frame
  switch (f.type) {
    case 'hello':
      // A new session on the same token keeps the tape; a different pool starts clean.
      return f.pool === state.pool
        ? { ...state, since: f.since, endMessage: null }
        : { ...INITIAL, connection: state.connection, pool: f.pool, since: f.since }
    case 'status':
      return { ...state, trades: f.trades, connection: f.state }
    case 'tick':
      return { ...state, tick: f, connection: 'live' }
    case 'trade': {
      const id = `${f.tx}:${f.side}:${f.usd}`
      if (state.tape.some((t) => t.id === id)) return state
      return { ...state, tape: [{ ...f, id }, ...state.tape].slice(0, TAPE_SIZE) }
    }
    case 'alarm':
      return { ...state, alarms: [{ ...f, id: `${f.reason}:${f.t}:${f.text}` }, ...state.alarms].slice(0, 5) }
    case 'end':
      return { ...state, connection: 'ended', endMessage: f.message }
    default:
      return state
  }
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * A live alarm should feel different from the X-Ray verdict (an error buzz then three knocks):
 * three quick heavy knocks, a beat, then the error buzz.
 */
export async function liveAlarmHaptic(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    haptic.heavy()
    await wait(90)
  }
  await wait(170)
  haptic.error()
}

function liveUrl(mint: string): string | null {
  const base = apiBase()
  if (!base) return null
  return `${base.replace(/^http/, 'ws')}/v1/live/${encodeURIComponent(mint)}`
}

/** Appears in the foreground and on a focused screen only. */
function useForegroundFocus(): boolean {
  const [focused, setFocused] = useState(false)
  const [active, setActive] = useState(AppState.currentState === 'active')
  useFocusEffect(
    useCallback(() => {
      setFocused(true)
      return () => setFocused(false)
    }, []),
  )
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => setActive(next === 'active'))
    return () => subscription.remove()
  }, [])
  return focused && active
}

/**
 * Streams `mint`'s main pool while `enabled`, the screen is focused and the app is in the foreground.
 * Reconnects with backoff (1 s doubling to 30 s, eight tries), stops for good on a final close code,
 * and resumes on `resume()`. Each new alarm plays `liveAlarmHaptic` once.
 */
export function useLive(mint: string | null | undefined, insiders: LiveInsiders = {}, enabled = true) {
  const [state, dispatch] = useReducer(reduce, INITIAL)
  const visible = useForegroundFocus()
  const [generation, setGeneration] = useState(0)
  const socketRef = useRef<WebSocket | null>(null)
  const watchFrame = JSON.stringify({
    type: 'watch',
    dev: insiders.dev ?? null,
    holders: (insiders.holders ?? []).slice(0, 10),
  })
  const watchRef = useRef(watchFrame)

  // Late X-Ray data (holders arrive after the first paint) updates the server without reconnecting.
  useEffect(() => {
    watchRef.current = watchFrame
    const ws = socketRef.current
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(watchFrame)
  }, [watchFrame])

  // A different token is a different session.
  useEffect(() => {
    dispatch({ kind: 'reset' })
  }, [mint])

  useEffect(() => {
    const url = mint ? liveUrl(mint) : null
    if (!url || !enabled || !visible) {
      if (mint && enabled) dispatch({ kind: 'connection', connection: 'paused' })
      return
    }
    let stopped = false
    let attempts = 0
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let keepalive: ReturnType<typeof setInterval> | null = null

    const clearTimers = () => {
      if (retryTimer) clearTimeout(retryTimer)
      if (keepalive) clearInterval(keepalive)
      retryTimer = null
      keepalive = null
    }

    const open = () => {
      if (stopped) return
      dispatch({ kind: 'connection', connection: attempts === 0 ? 'connecting' : 'reconnecting' })
      const ws = new WebSocket(url)
      socketRef.current = ws
      let ended = false

      ws.onopen = () => {
        ws.send(watchRef.current)
        keepalive = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send('ping')
        }, KEEPALIVE_MS)
      }
      ws.onmessage = (event) => {
        if (typeof event.data !== 'string' || event.data === 'pong') return
        let frame: ServerFrame
        try {
          frame = JSON.parse(event.data) as ServerFrame
        } catch {
          return
        }
        if (frame.type === 'hello') attempts = 0
        if (frame.type === 'end') ended = true
        if (frame.type === 'alarm') liveAlarmHaptic().catch(() => undefined)
        dispatch({ kind: 'frame', frame })
      }
      ws.onclose = (event) => {
        clearTimers()
        if (socketRef.current === ws) socketRef.current = null
        if (stopped) return
        if (ended || FINAL_CODES.has(event.code)) {
          dispatch({ kind: 'connection', connection: 'ended', endMessage: ended ? undefined : 'Live view stopped.' })
          return
        }
        attempts += 1
        if (attempts > MAX_RETRIES) {
          dispatch({ kind: 'connection', connection: 'offline' })
          return
        }
        dispatch({ kind: 'connection', connection: 'reconnecting' })
        const delay = Math.min(30_000, 1000 * 2 ** (attempts - 1)) * (0.75 + Math.random() * 0.5)
        retryTimer = setTimeout(open, delay)
      }
      // onerror is always followed by onclose, which decides what happens next.
      ws.onerror = () => undefined
    }

    open()
    return () => {
      stopped = true
      clearTimers()
      const ws = socketRef.current
      socketRef.current = null
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))
        ws.close(1000, 'screen hidden')
    }
  }, [mint, enabled, visible, generation])

  /** Starts again after the server ended the session (e.g. the 30-minute limit) or after going offline. */
  const resume = useCallback(() => setGeneration((g) => g + 1), [])

  return { ...state, resume }
}
