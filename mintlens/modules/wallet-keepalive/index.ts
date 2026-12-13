import { requireOptionalNativeModule } from 'expo'

/**
 * Keeps MintLens running while a wallet request is open (Android only).
 *
 * Some Android skins (HyperOS among them) freeze an app a few seconds after it leaves the screen. While MintLens is
 * frozen it cannot read the wallet's answer, so a request the user approved never completes. The native side holds a
 * short foreground service for exactly as long as a request is in flight, and can tell whether MintLens was frozen.
 */
interface WalletKeepAliveModule {
  /** Resolves true once the service runs in the foreground, false when Android refused it. Never rejects on purpose. */
  start(): Promise<boolean>
  stop(): Promise<void>
  /** Starts a freeze watch; resolves its token. Missing from builds made before the watch existed. */
  beginWatch?(): Promise<number>
  /** The longest stall in milliseconds since `beginWatch`, or -1 for an unknown token. Ends the watch. */
  endWatch?(token: number): Promise<number>
}

// Null where the native module is missing (web, or a build made before it existed): requests then run as before.
const native = requireOptionalNativeModule<WalletKeepAliveModule>('WalletKeepAlive')

/** The native side answers within 1.5 s; this only guards against a call that never comes back. */
const START_WAIT_MS = 2_000

/**
 * How long the service outlives the last request. Flows that ask the wallet twice (authorize, then sign) open the
 * second request a moment after the first; stopping in between would mean starting again, which Android refuses if
 * the wallet still covers MintLens at that moment.
 */
const STOP_GRACE_MS = 3_000

/** Requests in flight. The service runs while this is above zero, and for {@link STOP_GRACE_MS} after. */
let holders = 0
let stopTimer: ReturnType<typeof setTimeout> | undefined

function startService(): Promise<unknown> {
  if (!native) return Promise.resolve(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    native.start().catch(() => false),
    new Promise((resolve) => {
      timer = setTimeout(resolve, START_WAIT_MS, false)
    }),
  ]).finally(() => clearTimeout(timer))
}

/**
 * Runs `request` with the keepalive held: the service starts before it (while MintLens is still on screen, as Android
 * 12+ requires) and stops a few seconds after the last overlapping request settles, whatever the outcome. The
 * keepalive never blocks or fails a request: if Android refuses the service, the request runs without it.
 */
export async function keepAliveWhile<T>(request: () => Promise<T>): Promise<T> {
  holders += 1
  clearTimeout(stopTimer)
  stopTimer = undefined
  try {
    // Asked for every request, not just the first: it restarts the service's time limit, and a service Android
    // stopped at that limit starts again.
    await startService()
    return await request()
  } finally {
    holders -= 1
    if (holders === 0) {
      stopTimer = setTimeout(() => {
        stopTimer = undefined
        if (holders === 0) native?.stop().catch(() => undefined)
      }, STOP_GRACE_MS)
    }
  }
}

/** What {@link watchFreeze} hands back. */
export interface FreezeWatch {
  /**
   * The longest time MintLens' process stood still since the watch began, in milliseconds. Null when this build
   * cannot tell (no native watch). Ends the watch; later calls answer the same.
   */
  end(): Promise<number | null>
}

/**
 * Starts watching for a freeze. A running app (on screen or behind the wallet) never stalls for long; a frozen one
 * stalls for as long as it is frozen. JavaScript timers cannot measure this, because React Native pauses them while
 * another app covers MintLens: the native side ticks on a thread of its own.
 */
export function watchFreeze(): FreezeWatch {
  const begin = native?.beginWatch
  if (!native || !begin) return { end: () => Promise.resolve(null) }
  const token = begin.call(native).catch(() => null)
  let result: Promise<number | null> | null = null
  return {
    end: () =>
      (result ??= token.then(async (id) => {
        if (id === null || !native.endWatch) return null
        const gap = await native.endWatch(id).catch(() => -1)
        return gap >= 0 ? gap : null
      })),
  }
}
