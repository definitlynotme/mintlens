import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'

/** Returns `value` after it has stopped changing for `delayMs`. */
export function useDebounced<T>(value: T, delayMs = 350): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs)
    return () => clearTimeout(timer)
  }, [value, delayMs])
  return debounced
}

const easeOutCubic = (t: number) => 1 - (1 - t) ** 3

/**
 * Animates a number towards `target`. Drives the verdict gauge and its score so
 * both always show exactly the same value.
 */
export function useCountUp(target: number, durationMs = 900): number {
  const instant = durationMs <= 0
  const [value, setValue] = useState(instant ? target : 0)
  const current = useRef(instant ? target : 0)

  useEffect(() => {
    if (instant) {
      current.current = target
      return
    }
    const from = current.current
    const delta = target - from
    const startedAt = Date.now()
    let frame = 0
    const step = () => {
      const t = delta === 0 ? 1 : Math.min(1, (Date.now() - startedAt) / durationMs)
      const next = from + delta * easeOutCubic(t)
      current.current = next
      setValue(next)
      if (t < 1) frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [target, durationMs, instant])

  return instant ? target : value
}

/**
 * Re-renders on an interval so "3m ago" labels stay honest. `live` is false while the screen is hidden (tabs stay
 * mounted): it stops ticking, and catches up at once when it is back.
 */
export function useTicker(intervalMs = 30_000, live = true): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!live) return
    const catchUp = setTimeout(() => setNow(Date.now()), 0)
    const timer = setInterval(() => setNow(Date.now()), intervalMs)
    return () => {
      clearTimeout(catchUp)
      clearInterval(timer)
    }
  }, [intervalMs, live])
  return now
}

/** True while the screen is the one the user is looking at (tabs stay mounted when hidden). */
export function useScreenFocused(): boolean {
  const [focused, setFocused] = useState(true)
  useFocusEffect(
    useCallback(() => {
      setFocused(true)
      return () => setFocused(false)
    }, []),
  )
  return focused
}
