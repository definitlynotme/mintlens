import { whenForeground } from '@/lib/app-state'

/** React Native's fetch never gives up on its own, so every Solana RPC read gets a deadline. */
const RPC_TIMEOUT_MS = 10_000
/** Pauses before resending a read that failed in transit (see the API client for why this happens). */
const RESEND_DELAYS_MS = [400, 1200]

export class RpcTimeoutError extends Error {
  constructor() {
    super('The Solana RPC did not answer in time.')
    this.name = 'RpcTimeoutError'
  }
}

/** A fetch that got no HTTP response at all: React Native reports every such failure this way. */
function isTransportFailure(error: unknown): boolean {
  return error instanceof TypeError && /network request failed/i.test(error.message)
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function withDeadline<T>(
  read: (abortSignal: AbortSignal) => Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const forward = () => controller.abort()
  signal?.addEventListener('abort', forward)
  if (signal?.aborted) controller.abort()
  try {
    return await read(controller.signal)
  } catch (error) {
    if (controller.signal.aborted && !signal?.aborted) throw new RpcTimeoutError()
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', forward)
  }
}

/**
 * Runs one Solana RPC read with the care the API client takes: it waits until MintLens is in the
 * foreground (a wallet round trip leaves it in the background, where Android blocks the network),
 * gives up after a deadline instead of spinning forever, and stops when `signal` aborts.
 *
 * With `resend`, a read that failed in transit is sent up to twice more: Android destroys the app's
 * sockets while a wallet is on top, so the first read afterwards often fails that way. Leave it off
 * inside a TanStack query, whose own `retry` already repeats the read. `timeoutMs` stretches the
 * deadline for the rare read that scans a whole program.
 */
export async function readRpc<T>(
  read: (abortSignal: AbortSignal) => Promise<T>,
  {
    resend = false,
    signal,
    timeoutMs = RPC_TIMEOUT_MS,
  }: { resend?: boolean; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    await whenForeground()
    try {
      return await withDeadline(read, signal, timeoutMs)
    } catch (error) {
      if (!resend || !isTransportFailure(error) || attempt >= RESEND_DELAYS_MS.length || signal?.aborted) throw error
      await pause(RESEND_DELAYS_MS[attempt])
    }
  }
}

/**
 * Retry options for RPC reads that a screen shows: back off and ask again rather than leave a "—"
 * behind. A quick failure gets three more tries over about seven seconds (the public mainnet RPC
 * rate limits, so no faster). A read that already waited out its deadline gets one more, so the
 * placeholder never lingers for close to a minute.
 */
export const RPC_QUERY_RETRY = {
  retry: (failureCount: number, error: unknown) => failureCount < (error instanceof RpcTimeoutError ? 1 : 3),
  retryDelay: (attempt: number) => Math.min(1000 * 2 ** attempt, 8000),
} as const
