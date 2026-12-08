import { AppState } from 'react-native'

/** Time Android needs to give a resumed app its network access back. */
const SETTLE_MS = 120

let headless = false

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Runs work that legitimately happens with no screen on (the background watchdog
 * task). Android grants that task its own network access, so nothing waits for
 * the foreground while it runs.
 */
export async function runHeadless<T>(work: () => Promise<T>): Promise<T> {
  headless = true
  try {
    return await work()
  } finally {
    headless = false
  }
}

/**
 * Resolves once MintLens is back in the foreground.
 *
 * A Mobile Wallet Adapter round trip puts the wallet on top of the app, and the
 * wallet answers before Android has resumed our activity. Android cuts background
 * apps off the network, so a request fired the instant the wallet answers can fail
 * before it even resolves DNS. Await this after every wallet call that is followed
 * by a network request.
 */
export async function whenForeground(timeoutMs = 4000): Promise<void> {
  if (headless || AppState.currentState === 'active') return
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      subscription.remove()
      resolve()
    }
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') finish()
    })
    const timer = setTimeout(finish, timeoutMs)
  })
  await sleep(SETTLE_MS)
}
