import type { Token2022Extension } from './contract.ts'
import { rpcUrls, type Env } from './env.ts'
import type { FetchLike } from './upstream.ts'

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
export const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
export const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'
export const WRAPPED_SOL_MINT = 'So11111111111111111111111111111111111111112'
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
export const SKR_MINT = 'SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3'

export function isSolanaAddress(value: unknown): value is string {
  if (typeof value !== 'string' || !SOLANA_ADDRESS_RE.test(value)) return false
  try {
    return decodeBase58(value).length === 32
  } catch {
    return false
  }
}

export function decodeBase58(input: string): Uint8Array {
  if (input.length === 0) return new Uint8Array(0)
  const bytes: number[] = [0]
  for (const char of input) {
    const value = BASE58_ALPHABET.indexOf(char)
    if (value < 0) throw new Error('Invalid base58 character')
    let carry = value
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58
      bytes[j] = carry & 0xff
      carry >>= 8
    }
    while (carry > 0) {
      bytes.push(carry & 0xff)
      carry >>= 8
    }
  }
  for (let i = 0; i < input.length && input[i] === '1'; i++) bytes.push(0)
  return new Uint8Array(bytes.reverse())
}

export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return ''
  const digits: number[] = [0]
  for (const byte of bytes) {
    let carry = byte
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8
      digits[j] = carry % 58
      carry = (carry / 58) | 0
    }
    while (carry > 0) {
      digits.push(carry % 58)
      carry = (carry / 58) | 0
    }
  }
  let out = ''
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) out += '1'
  for (let i = digits.length - 1; i >= 0; i--) out += BASE58_ALPHABET[digits[i]]
  return out
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

export function base64ToBytes(input: string): Uint8Array {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  const bin = atob(padded)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

/** Solana "compact-u16" (shortvec) length prefix. */
export function compactU16(value: number): Uint8Array {
  const out: number[] = []
  let rem = value
  for (;;) {
    const elem = rem & 0x7f
    rem >>= 7
    if (rem === 0) {
      out.push(elem)
      break
    }
    out.push(elem | 0x80)
  }
  return new Uint8Array(out)
}

export function readCompactU16(bytes: Uint8Array, offset: number): { value: number; next: number } {
  let value = 0
  let shift = 0
  let cursor = offset
  for (;;) {
    if (cursor >= bytes.length) throw new Error('Truncated compact-u16')
    const byte = bytes[cursor++]
    value |= (byte & 0x7f) << shift
    if ((byte & 0x80) === 0) break
    shift += 7
    if (shift > 14) throw new Error('compact-u16 overflow')
  }
  return { value, next: cursor }
}

export interface RpcOptions {
  cluster: 'mainnet' | 'devnet'
  timeoutMs?: number
  /**
   * Wait once and ask again when a node answers "slow down". Public endpoints meter per second,
   * so a short pause is usually all it takes. For calls a user is waiting on (stamps), not for bulk reads.
   */
  retryRateLimited?: boolean
}

/** Tunable so tests do not have to sit through real pauses. */
export const rpcTuning = { cooldownMs: 60_000, rateLimitPauseMs: 1100 }

/** Endpoint URL → time until which it is tried after the healthy ones. */
const rpcCooldown = new Map<string, number>()

export function resetRpcStateForTests(): void {
  rpcCooldown.clear()
  rpcTuning.cooldownMs = 60_000
  rpcTuning.rateLimitPauseMs = 1100
}

/**
 * Endpoints that just failed go to the back of the queue: a node that rejects this server
 * (public RPCs often rate limit the shared addresses cloud platforms send from) then costs
 * one wasted request a minute instead of one on every call.
 */
function orderedRpcUrls(env: Env, cluster: 'mainnet' | 'devnet'): string[] {
  const now = Date.now()
  const urls = rpcUrls(env, cluster)
  const cooling = (url: string) => (rpcCooldown.get(url) ?? 0) > now
  return [...urls.filter((url) => !cooling(url)), ...urls.filter(cooling)]
}

type RpcAttempt<T> =
  | { ok: true; result: T }
  /** `final`: a well-formed RPC error that no other node will answer differently. `limited`: the node said "slow down". */
  | { ok: false; error: string; final: boolean; limited: boolean }

async function rpcAttempt<T>(fetchFn: FetchLike, url: string, method: string, params: unknown[], timeoutMs: number): Promise<RpcAttempt<T>> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: controller.signal,
    })
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined)
      return { ok: false, error: `RPC HTTP ${res.status}`, final: false, limited: res.status === 429 }
    }
    const json = (await res.json()) as { result?: T; error?: { message?: string } }
    if (json.error) {
      const message = String(json.error.message ?? 'RPC error')
      const limited = /rate|limit|too many/i.test(message)
      // Anything else that is well formed (bad params, simulation failure) will not improve on another node.
      return { ok: false, error: message, final: !limited && !/unavailable|timeout/i.test(message), limited }
    }
    return { ok: true, result: json.result as T }
  } catch {
    return { ok: false, error: controller.signal.aborted ? 'RPC timed out' : 'RPC request failed', final: false, limited: false }
  } finally {
    clearTimeout(timer)
  }
}

/** JSON-RPC call with endpoint fallback. Returns `{ error }` instead of throwing. */
export async function rpcCall<T>(
  env: Env,
  fetchFn: FetchLike,
  method: string,
  params: unknown[],
  opts: RpcOptions,
): Promise<{ result: T } | { error: string }> {
  const timeoutMs = opts.timeoutMs ?? 6000
  let lastError = 'RPC unavailable'
  let queue = orderedRpcUrls(env, opts.cluster)
  for (let round = 0; round < 2 && queue.length > 0; round++) {
    const limited: string[] = []
    for (const url of queue) {
      const attempt = await rpcAttempt<T>(fetchFn, url, method, params, timeoutMs)
      if (attempt.ok) {
        rpcCooldown.delete(url)
        return { result: attempt.result }
      }
      lastError = attempt.error
      if (attempt.final) return { error: lastError }
      rpcCooldown.set(url, Date.now() + rpcTuning.cooldownMs)
      if (attempt.limited) limited.push(url)
    }
    if (!opts.retryRateLimited || limited.length === 0) break
    await new Promise((resolve) => setTimeout(resolve, rpcTuning.rateLimitPauseMs))
    queue = limited
  }
  return { error: lastError }
}

export interface RpcProbe {
  /** Host only: a private RPC URL carries its key in the path or query string. */
  host: string
  ok: boolean
  ms: number
  detail?: string
}

/** Asks every configured endpoint of a cluster for a blockhash, one by one. Operator diagnostics. */
export async function probeRpc(env: Env, fetchFn: FetchLike, cluster: 'mainnet' | 'devnet'): Promise<RpcProbe[]> {
  return Promise.all(
    rpcUrls(env, cluster).map(async (url) => {
      let host = 'invalid-url'
      try {
        host = new URL(url).host
      } catch {
        return { host, ok: false, ms: 0, detail: 'Not a URL' }
      }
      const started = Date.now()
      const attempt = await rpcAttempt<unknown>(fetchFn, url, 'getLatestBlockhash', [{ commitment: 'confirmed' }], 5000)
      const ms = Date.now() - started
      return attempt.ok ? { host, ok: true, ms } : { host, ok: false, ms, detail: attempt.error.slice(0, 80) }
    }),
  )
}

export interface MintOnchainInfo {
  program: 'spl-token' | 'token-2022'
  decimals: number
  supplyRaw: string
  mintAuthority: string | null
  freezeAuthority: string | null
  extensions: Token2022Extension[]
}

function describeExtension(ext: { extension?: string; state?: Record<string, any> }): Token2022Extension | null {
  const name = String(ext?.extension ?? '')
  const state = ext?.state ?? {}
  switch (name) {
    case 'transferFeeConfig': {
      // The newer fee takes over at a future epoch; until then the older one applies. Either may be the
      // one a buyer pays, so the higher of the two is reported.
      const bpsOf = (fee: unknown) => {
        const value = Number((fee as { transferFeeBasisPoints?: unknown } | undefined)?.transferFeeBasisPoints ?? 0)
        return Number.isFinite(value) && value > 0 ? value : 0
      }
      const bps = Math.max(bpsOf(state?.newerTransferFee), bpsOf(state?.olderTransferFee))
      const adjustable = typeof state?.transferFeeConfigAuthority === 'string' && state.transferFeeConfigAuthority.length > 0
      if (bps === 0) {
        if (!adjustable) return null
        return {
          id: 'transfer_fee',
          label: 'Transfer fee can be enabled',
          severity: 'info',
          detail: 'There is no transfer fee today, but the fee authority can switch one on.',
          feeBps: 0,
        }
      }
      const pct = bps / 100
      return {
        id: 'transfer_fee',
        label: `Transfer tax ${pct}%`,
        severity: pct >= 10 ? 'fail' : 'warn',
        detail: `Every transfer withholds ${pct}% for the fee collector (Token-2022 transfer fee).${adjustable ? ' The fee authority can raise it.' : ''}`,
        feeBps: bps,
      }
    }
    case 'permanentDelegate':
      if (!state?.delegate) return null
      return {
        id: 'permanent_delegate',
        label: 'Permanent delegate',
        severity: 'fail',
        detail: 'An authority can move or burn tokens out of any holder account at any time.',
      }
    case 'transferHook':
      if (!state?.programId) return null
      return {
        id: 'transfer_hook',
        label: 'Transfer hook',
        severity: 'warn',
        detail: 'Transfers execute a custom program that can block or alter them.',
      }
    case 'nonTransferable':
      return {
        id: 'non_transferable',
        label: 'Non-transferable',
        severity: 'fail',
        detail: 'Tokens cannot be transferred or sold once received.',
      }
    case 'defaultAccountState':
      if (String(state?.accountState ?? '').toLowerCase() !== 'frozen') return null
      return {
        id: 'default_frozen',
        label: 'Accounts frozen by default',
        severity: 'fail',
        detail: 'New token accounts start frozen until the issuer thaws them.',
      }
    case 'pausableConfig':
      return {
        id: 'pausable',
        label: 'Pausable',
        severity: 'warn',
        detail: 'The issuer can pause all transfers of this token.',
      }
    case 'confidentialTransferMint':
      return {
        id: 'confidential',
        label: 'Confidential transfers',
        severity: 'info',
        detail: 'Balances can be hidden with confidential transfers.',
      }
    case 'interestBearingConfig':
      return {
        id: 'interest_bearing',
        label: 'Interest-bearing',
        severity: 'info',
        detail: 'Displayed balances accrue interest set by the issuer.',
      }
    default:
      return null
  }
}

export async function fetchMintOnchain(env: Env, fetchFn: FetchLike, mint: string): Promise<MintOnchainInfo | null> {
  const res = await rpcCall<{ value: { owner?: string; data?: { parsed?: { type?: string; info?: Record<string, any> } } } | null }>(
    env,
    fetchFn,
    'getAccountInfo',
    [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }],
    { cluster: 'mainnet', timeoutMs: 5000 },
  )
  if ('error' in res) return null
  const value = res.result?.value
  const owner = value?.owner
  const parsed = value?.data?.parsed
  if (!parsed || parsed.type !== 'mint' || !parsed.info) return null
  if (owner !== TOKEN_PROGRAM && owner !== TOKEN_2022_PROGRAM) return null
  const info = parsed.info
  const rawExtensions: Array<{ extension?: string; state?: Record<string, any> }> = Array.isArray(info.extensions) ? info.extensions : []
  return {
    program: owner === TOKEN_2022_PROGRAM ? 'token-2022' : 'spl-token',
    decimals: Number(info.decimals ?? 0),
    supplyRaw: String(info.supply ?? '0'),
    mintAuthority: typeof info.mintAuthority === 'string' ? info.mintAuthority : null,
    freezeAuthority: typeof info.freezeAuthority === 'string' ? info.freezeAuthority : null,
    extensions: rawExtensions.map(describeExtension).filter((e): e is Token2022Extension => e !== null),
  }
}

export interface LargestAccount {
  /** The token account. */
  address: string
  /** The wallet or program account that owns it; null when it could not be read. */
  owner: string | null
  uiAmount: number
}

/** The largest token accounts of a mint, with their owners (pool vaults are owned by the pool or its authority). */
export async function fetchLargestAccounts(env: Env, fetchFn: FetchLike, mint: string): Promise<LargestAccount[] | null> {
  const res = await rpcCall<{ value: Array<{ address: string; uiAmount: number | null; uiAmountString?: string }> }>(
    env,
    fetchFn,
    'getTokenLargestAccounts',
    [mint, { commitment: 'confirmed' }],
    { cluster: 'mainnet', timeoutMs: 5000 },
  )
  if ('error' in res || !Array.isArray(res.result?.value)) return null
  const rows = res.result.value.slice(0, 20)
  const owners = new Map<string, string>()
  if (rows.length > 0) {
    const accounts = await rpcCall<{ value: Array<{ data?: { parsed?: { info?: { owner?: unknown } } } } | null> }>(
      env,
      fetchFn,
      'getMultipleAccounts',
      [rows.map((row) => row.address), { encoding: 'jsonParsed', commitment: 'confirmed' }],
      { cluster: 'mainnet', timeoutMs: 5000 },
    )
    if (!('error' in accounts) && Array.isArray(accounts.result?.value)) {
      accounts.result.value.forEach((account, idx) => {
        const owner = account?.data?.parsed?.info?.owner
        if (typeof owner === 'string' && rows[idx]) owners.set(rows[idx].address, owner)
      })
    }
  }
  return rows.map((row) => ({
    address: row.address,
    owner: owners.get(row.address) ?? null,
    uiAmount: typeof row.uiAmount === 'number' ? row.uiAmount : Number(row.uiAmountString ?? 0),
  }))
}

export interface WalletTokenBalance {
  mint: string
  balance: number
  decimals: number
}

export async function fetchWalletTokens(
  env: Env,
  fetchFn: FetchLike,
  wallet: string,
): Promise<{ lamports: number; tokens: WalletTokenBalance[] } | null> {
  const tokenAccounts = (programId: string) =>
    rpcCall<{ value: Array<{ account: { data: { parsed: { info: { mint: string; tokenAmount: { uiAmount: number | null; uiAmountString?: string; decimals: number } } } } } }> }>(
      env,
      fetchFn,
      'getTokenAccountsByOwner',
      [wallet, { programId }, { encoding: 'jsonParsed', commitment: 'confirmed' }],
      { cluster: 'mainnet', timeoutMs: 8000 },
    )

  const [balance, legacy, t22] = await Promise.all([
    rpcCall<{ value: number }>(env, fetchFn, 'getBalance', [wallet, { commitment: 'confirmed' }], { cluster: 'mainnet', timeoutMs: 5000 }),
    tokenAccounts(TOKEN_PROGRAM),
    tokenAccounts(TOKEN_2022_PROGRAM),
  ])
  if ('error' in balance && 'error' in legacy) return null

  const byMint = new Map<string, WalletTokenBalance>()
  for (const set of [legacy, t22]) {
    if ('error' in set || !Array.isArray(set.result?.value)) continue
    for (const row of set.result.value) {
      const info = row?.account?.data?.parsed?.info
      if (!info?.mint || !info.tokenAmount) continue
      const amount = typeof info.tokenAmount.uiAmount === 'number' ? info.tokenAmount.uiAmount : Number(info.tokenAmount.uiAmountString ?? 0)
      if (!(amount > 0)) continue
      const prev = byMint.get(info.mint)
      if (prev) prev.balance += amount
      else byMint.set(info.mint, { mint: info.mint, balance: amount, decimals: Number(info.tokenAmount.decimals ?? 0) })
    }
  }
  return {
    lamports: 'error' in balance ? 0 : Number(balance.result?.value ?? 0),
    tokens: [...byMint.values()],
  }
}

/**
 * Builds the message of a legacy transaction with one Memo instruction, signed
 * by `signer` and paid for by `feePayer` (they may be the same key).
 */
export function buildMemoMessage(params: { feePayer: string; signer: string; memo: string; recentBlockhash: string }): Uint8Array {
  const feePayer = decodeBase58(params.feePayer)
  const signer = decodeBase58(params.signer)
  const program = decodeBase58(MEMO_PROGRAM)
  const blockhash = decodeBase58(params.recentBlockhash)
  if (feePayer.length !== 32 || signer.length !== 32 || blockhash.length !== 32) throw new Error('Invalid key length')
  const data = new TextEncoder().encode(params.memo)
  const sponsored = !bytesEqual(feePayer, signer)

  // Account order: writable signers, readonly signers, writable non-signers, readonly non-signers.
  const keys = sponsored ? [feePayer, signer, program] : [feePayer, program]
  const header = sponsored ? new Uint8Array([2, 1, 1]) : new Uint8Array([1, 0, 1])
  const signerIndex = sponsored ? 1 : 0
  const programIndex = keys.length - 1

  return concatBytes(
    header,
    compactU16(keys.length),
    ...keys,
    blockhash,
    compactU16(1),
    new Uint8Array([programIndex]),
    compactU16(1),
    new Uint8Array([signerIndex]),
    compactU16(data.length),
    data,
  )
}

/** Wire format: compact-u16 signature count, 64-byte signatures, then the message. */
export function encodeWireTransaction(signatures: Uint8Array[], message: Uint8Array): Uint8Array {
  return concatBytes(compactU16(signatures.length), ...signatures, message)
}

export function decodeWireTransaction(wire: Uint8Array): { signatures: Uint8Array[]; message: Uint8Array } {
  const { value: count, next } = readCompactU16(wire, 0)
  const signatures: Uint8Array[] = []
  let cursor = next
  for (let i = 0; i < count; i++) {
    if (cursor + 64 > wire.length) throw new Error('Truncated transaction')
    signatures.push(wire.slice(cursor, cursor + 64))
    cursor += 64
  }
  return { signatures, message: wire.slice(cursor) }
}

/** WebCrypto wants a plain ArrayBuffer-backed view; this also detaches from any larger backing buffer. */
function ab(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

const PKCS8_ED25519_PREFIX = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20])

export interface Ed25519Signer {
  address: string
  sign(message: Uint8Array): Promise<Uint8Array>
}

/** Accepts a base58 64-byte secret key, a base58 32-byte seed, or a JSON byte array (solana-keygen format). */
export async function loadEd25519Signer(secret: string): Promise<Ed25519Signer> {
  const trimmed = secret.trim()
  let raw: Uint8Array
  if (trimmed.startsWith('[')) raw = new Uint8Array(JSON.parse(trimmed) as number[])
  else raw = decodeBase58(trimmed)
  if (raw.length !== 64 && raw.length !== 32) throw new Error('Relayer key must be 32 or 64 bytes')
  const seed = raw.slice(0, 32)
  const key = await crypto.subtle.importKey('pkcs8', ab(concatBytes(PKCS8_ED25519_PREFIX, seed)), { name: 'Ed25519' }, true, ['sign'])
  const jwk = (await crypto.subtle.exportKey('jwk', key)) as { x?: string }
  if (!jwk.x) throw new Error('Unable to derive relayer public key')
  const publicKey = base64ToBytes(jwk.x)
  if (raw.length === 64 && !bytesEqual(publicKey, raw.slice(32))) throw new Error('Relayer key pair mismatch')
  return {
    address: encodeBase58(publicKey),
    sign: async (message) => new Uint8Array(await crypto.subtle.sign('Ed25519', key, ab(message))),
  }
}

export async function verifyEd25519(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): Promise<boolean> {
  if (publicKey.length !== 32 || signature.length !== 64) return false
  try {
    const key = await crypto.subtle.importKey('raw', ab(publicKey), { name: 'Ed25519' }, false, ['verify'])
    return await crypto.subtle.verify('Ed25519', key, ab(signature), ab(message))
  } catch {
    return false
  }
}

export async function hmacSha256(secret: string, message: Uint8Array | string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const data = typeof message === 'string' ? new TextEncoder().encode(message) : message
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, ab(data)))
}

export function explorerTxUrl(signature: string, cluster: 'mainnet' | 'devnet'): string {
  return `https://explorer.solana.com/tx/${signature}${cluster === 'devnet' ? '?cluster=devnet' : ''}`
}
