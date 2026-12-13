import type { RiskVerdict, StampPrepareResponse, StampSubmitResponse } from './contract.ts'
import { memo, type Ctx } from './ctx.ts'
import { sessionSecret } from './env.ts'
import type { Env } from './env.ts'
import {
  COMPUTE_BUDGET_PROGRAM,
  MEMO_PROGRAM,
  base64ToBytes,
  buildMemoMessage,
  bytesEqual,
  bytesToBase64,
  bytesToBase64Url,
  decodeBase58,
  decodeComputeBudget,
  decodeWireTransaction,
  encodeBase58,
  encodeWireTransaction,
  explorerTxUrl,
  hmacSha256,
  isSolanaAddress,
  isWritableAccount,
  loadEd25519Signer,
  parseMessage,
  rpcCall,
  sha256,
  verifyEd25519,
  type Ed25519Signer,
  type ParsedMessage,
} from './solana.ts'
import { getStore } from './store.ts'
import { HttpError, timingSafeEqual } from './util.ts'
import { recentXRay } from './xray.ts'

type Cluster = 'devnet' | 'mainnet'

const TICKET_TTL_SECONDS = 180
const SPONSORED_PER_DAY = 12
const GLOBAL_SPONSORED_PER_DAY = 200
const MIN_RELAYER_LAMPORTS = 200_000

/*
 * Compute budget of a sponsored stamp. Wallets edit fees while signing:
 *  - Phantom adds priority-fee instructions to an unsigned transaction that has none;
 *  - Seed Vault Wallet raises a SetComputeUnitPrice below 100,000 micro-lamports.
 * So the stamp carries both instructions from the start, at that floor, and the relayer accepts a
 * signed stamp whose only differences are bounded Compute Budget instructions.
 */
export const STAMP_UNIT_LIMIT = 60_000
export const STAMP_UNIT_PRICE = 100_000n
/** Caps on what a wallet may raise them to. The relayer pays the priority fee, so it is bounded. */
export const MAX_STAMP_UNIT_LIMIT = 200_000
export const MAX_STAMP_UNIT_PRICE = 2_000_000n
export const MAX_STAMP_PRIORITY_FEE_LAMPORTS = 100_000n
/** The runtime's default limit: 200,000 units for the Memo instruction, 3,000 for each Compute Budget one. */
const DEFAULT_UNITS_PER_PROGRAM_IX = 200_000
const DEFAULT_UNITS_PER_BUILTIN_IX = 3_000

/** The cluster sponsored stamps are paid on: `STAMP_CLUSTER`, devnet unless set to mainnet. */
export function stampCluster(env: Env): Cluster {
  return (env as Env & { STAMP_CLUSTER?: string }).STAMP_CLUSTER?.trim().toLowerCase() === 'mainnet' ? 'mainnet' : 'devnet'
}

let cachedRelayer: { secret: string; signer: Ed25519Signer } | null = null

export async function loadRelayer(ctx: Ctx): Promise<Ed25519Signer | null> {
  const secret = ctx.env.STAMP_RELAYER_SECRET_KEY?.trim()
  if (!secret) return null
  if (cachedRelayer?.secret === secret) return cachedRelayer.signer
  try {
    const signer = await loadEd25519Signer(secret)
    cachedRelayer = { secret, signer }
    return signer
  } catch {
    return null
  }
}

async function relayerBalance(ctx: Ctx, relayer: Ed25519Signer): Promise<'funded' | 'empty' | 'unreachable'> {
  const cluster = stampCluster(ctx.env)
  return memo(`relayer-balance:${cluster}:${relayer.address}`, 60_000, async () => {
    const res = await rpcCall<{ value: number }>(ctx.env, ctx.fetchFn, 'getBalance', [relayer.address, { commitment: 'confirmed' }], { cluster, timeoutMs: 5000, retryRateLimited: true })
    if ('error' in res) return 'unreachable'
    return Number(res.result?.value ?? 0) >= MIN_RELAYER_LAMPORTS ? 'funded' : 'empty'
  })
}

async function relayerFunded(ctx: Ctx, relayer: Ed25519Signer): Promise<boolean> {
  return (await relayerBalance(ctx, relayer)) === 'funded'
}

/** True when a stamp on the stamp cluster would actually be fee-sponsored right now (relayer configured and funded). */
export async function sponsorshipAvailable(ctx: Ctx): Promise<boolean> {
  const relayer = await loadRelayer(ctx)
  if (!relayer) return false
  try {
    return await relayerFunded(ctx, relayer)
  } catch {
    return false
  }
}

export interface RelayerStatus {
  /** Why sponsored stamps are, or are not, on offer right now. */
  state: 'ready' | 'not_configured' | 'invalid_key' | 'unfunded' | 'rpc_unreachable'
  /** The relayer's public address: the account to top up on the stamp cluster. */
  address?: string
}

/** Operator diagnostics for the fee relayer. The address is public (it pays every sponsored stamp on-chain). */
export async function relayerStatus(ctx: Ctx): Promise<RelayerStatus> {
  if (!ctx.env.STAMP_RELAYER_SECRET_KEY?.trim()) return { state: 'not_configured' }
  const relayer = await loadRelayer(ctx)
  if (!relayer) return { state: 'invalid_key' }
  let balance: 'funded' | 'empty' | 'unreachable' = 'unreachable'
  try {
    balance = await relayerBalance(ctx, relayer)
  } catch {
    // Reported as unreachable.
  }
  return { state: balance === 'funded' ? 'ready' : balance === 'empty' ? 'unfunded' : 'rpc_unreachable', address: relayer.address }
}

/** What a ticket vouches for. Not the message bytes: a wallet may still change the stamp's fees. */
interface StampTerms {
  cluster: Cluster
  feePayer: string
  user: string
  recentBlockhash: string
  memo: string
}

async function ticketFor(ctx: Ctx, terms: StampTerms, expiry: number): Promise<string> {
  const subject = ['stamp:v2', terms.cluster, expiry, terms.feePayer, terms.user, terms.recentBlockhash, bytesToBase64(new TextEncoder().encode(terms.memo))].join(':')
  return `${expiry}.${bytesToBase64Url(await hmacSha256(sessionSecret(ctx.env), subject))}`
}

const edited = (message: string) => new HttpError(403, message, 'stamp_edited')

/**
 * Reads a signed sponsored stamp and checks that a wallet changed nothing but its fees.
 *
 * Accepted: the relayer as fee payer, the user as the only other signer, no other writable account, exactly one Memo instruction signed by the user alone, and Compute Budget instructions
 * (unit limit, unit price, loaded-data limit; each at most once) within the caps above.
 * Rejected: any other program, account or instruction. The memo, user and blockhash are then
 * checked against the ticket. With nothing but a Memo to pay for, the relayer can lose at most
 * the signature fees plus the capped priority fee per stamp.
 */
export function readSponsoredStamp(parsed: ParsedMessage, relayer: string): { user: string; memo: string; recentBlockhash: string; priorityFeeLamports: bigint } {
  const { accountKeys, instructions } = parsed
  if (accountKeys[0] !== relayer) throw new HttpError(403, 'Transaction is not payable by this relayer', 'ticket_mismatch')
  if (parsed.numRequiredSignatures !== 2) throw new HttpError(400, 'Unexpected transaction layout', 'bad_transaction')
  if (new Set(accountKeys).size !== accountKeys.length) throw new HttpError(400, 'Unexpected transaction layout', 'bad_transaction')
  const user = accountKeys[1]
  if (!isWritableAccount(parsed, 0)) throw new HttpError(400, 'Unexpected transaction layout', 'bad_transaction')
  for (let i = 2; i < accountKeys.length; i++) {
    if (accountKeys[i] !== MEMO_PROGRAM && accountKeys[i] !== COMPUTE_BUDGET_PROGRAM) throw edited('The wallet added an account MintLens does not sponsor.')
    if (isWritableAccount(parsed, i)) throw edited('The wallet changed the stamp in a way MintLens does not sponsor.')
  }

  let memoText: string | null = null
  const budget = new Map<string, ReturnType<typeof decodeComputeBudget>>()
  let budgetInstructions = 0
  for (const ix of instructions) {
    const program = accountKeys[ix.programIdIndex]
    if (program === MEMO_PROGRAM) {
      if (memoText !== null) throw edited('The wallet added a second memo.')
      if (ix.accounts.length !== 1 || ix.accounts[0] !== 1) throw edited('The wallet changed who signs the memo.')
      try {
        // ignoreBOM keeps a leading byte-order mark in the text, so a memo that starts with one never matches the ticket.
        memoText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(ix.data)
      } catch {
        throw new HttpError(403, 'Transaction does not match the prepared stamp', 'ticket_mismatch')
      }
    } else if (program === COMPUTE_BUDGET_PROGRAM) {
      budgetInstructions++
      if (ix.accounts.length !== 0) throw edited('The wallet changed the stamp in a way MintLens does not sponsor.')
      const decoded = decodeComputeBudget(ix.data)
      if (decoded.kind === 'other' || decoded.kind === 'heapFrame') throw edited('The wallet added a compute instruction MintLens does not sponsor.')
      if (budget.has(decoded.kind)) throw edited('The wallet repeated a compute instruction.')
      budget.set(decoded.kind, decoded)
    } else {
      throw edited('The wallet added an instruction MintLens does not sponsor.')
    }
  }
  if (memoText === null) throw new HttpError(403, 'Transaction does not match the prepared stamp', 'ticket_mismatch')

  const limit = budget.get('unitLimit')
  const price = budget.get('unitPrice')
  const loaded = budget.get('loadedDataLimit')
  // Without an explicit limit the runtime grants a default per instruction. Only an explicit limit is capped; the
  // default still counts in the fee below, where the priority-fee cap binds.
  const units = limit?.kind === 'unitLimit' ? limit.units : DEFAULT_UNITS_PER_PROGRAM_IX + DEFAULT_UNITS_PER_BUILTIN_IX * budgetInstructions
  const microLamports = price?.kind === 'unitPrice' ? price.microLamports : 0n
  if (limit?.kind === 'unitLimit' && limit.units > MAX_STAMP_UNIT_LIMIT) throw edited('The wallet raised the compute limit beyond what MintLens sponsors.')
  if (microLamports > MAX_STAMP_UNIT_PRICE) throw edited('The wallet raised the priority fee beyond what MintLens sponsors.')
  if (loaded?.kind === 'loadedDataLimit' && loaded.bytes === 0) throw edited('The wallet changed the stamp in a way MintLens does not sponsor.')
  const priorityFeeLamports = (microLamports * BigInt(units) + 999_999n) / 1_000_000n
  if (priorityFeeLamports > MAX_STAMP_PRIORITY_FEE_LAMPORTS) throw edited('The wallet raised the priority fee beyond what MintLens sponsors.')

  return { user, memo: memoText, recentBlockhash: parsed.recentBlockhash, priorityFeeLamports }
}

interface StampQuota {
  total: number
  wallets: Record<string, number>
}

const quotaKey = (day: string) => `stamp-quota:${day}`
const utcDay = () => new Date().toISOString().slice(0, 10)

function globalCap(ctx: Ctx): number {
  const configured = Number(ctx.env.STAMP_GLOBAL_DAILY_CAP)
  return ctx.env.STAMP_GLOBAL_DAILY_CAP !== undefined && Number.isFinite(configured) && configured >= 0 ? Math.floor(configured) : GLOBAL_SPONSORED_PER_DAY
}

/** Today's sponsored stamps (one key per UTC day). Null when storage cannot be read right now. */
async function readQuota(ctx: Ctx, day: string): Promise<StampQuota | null> {
  try {
    const raw = await getStore(ctx.env).get(quotaKey(day))
    if (raw === null) return { total: 0, wallets: {} }
    const parsed = JSON.parse(raw) as Partial<StampQuota>
    return { total: Number(parsed.total) || 0, wallets: parsed.wallets && typeof parsed.wallets === 'object' ? parsed.wallets : {} }
  } catch (error) {
    console.error('mintlens-api stamp quota read failed:', error instanceof Error ? error.message : 'unknown')
    return null
  }
}

/** Unknown (storage trouble) counts as allowed on devnet, where fees are free; on mainnet the relayer pays real SOL, so it does not. */
function quotaAllows(ctx: Ctx, quota: StampQuota | null, wallet: string): boolean {
  if (quota === null) return stampCluster(ctx.env) === 'devnet'
  return (quota.wallets[wallet] ?? 0) < SPONSORED_PER_DAY && quota.total < globalCap(ctx)
}

/** Reservations in this isolate run one after another, so two submits here never both take the last slot. */
let quotaQueue: Promise<unknown> = Promise.resolve()

/**
 * Takes one of the wallet's sponsored stamps for today before the stamp is broadcast, or throws 429 when none is left.
 * One write per sponsored stamp, none for self-paid ones. A slot taken for a stamp that then fails to send is not given
 * back: a failed send costs the wallet one stamp (a retry with the same ticket reuses it), and never lets a wallet broadcast more than its cap.
 *
 * KV is not transactional: isolates on other machines read the counter independently, so the cap holds per isolate
 * and only approximately across them. That is acceptable on devnet; a mainnet relayer needs a Durable Object counter.
 */
function reserveSponsored(ctx: Ctx, wallet: string): Promise<void> {
  const run = quotaQueue.then(async () => {
    const day = utcDay()
    const quota = await readQuota(ctx, day)
    if (!quotaAllows(ctx, quota, wallet)) {
      throw new HttpError(429, 'Daily limit of sponsored stamps reached. Stamp with your own SOL instead.', 'stamp_quota')
    }
    if (quota === null) return
    quota.total += 1
    quota.wallets[wallet] = (quota.wallets[wallet] ?? 0) + 1
    try {
      await getStore(ctx.env).put(quotaKey(day), JSON.stringify(quota), 36 * 3600)
    } catch (error) {
      console.error('mintlens-api stamp quota write failed:', error instanceof Error ? error.message : 'unknown')
    }
  })
  quotaQueue = run.catch(() => undefined)
  return run
}

/**
 * Tickets this isolate has cashed: the message each one was cashed with, and the result. A wallet may change a stamp's
 * fees, so one ticket matches many messages; only the first is ever broadcast. Entries go once their ticket expires.
 */
interface CashedTicket {
  hash: string
  expiry: number
  result: Promise<StampSubmitResponse> | null
  /** The ticket holds a quota slot: a retry after a failed send does not take another. */
  reserved: boolean
}
const cashedTickets = new Map<string, CashedTicket>()

function pruneCashedTickets(nowSeconds: number): void {
  for (const [ticket, entry] of cashedTickets) if (entry.expiry < nowSeconds) cashedTickets.delete(ticket)
}

/** Test hook: forget every cashed ticket. */
export function resetCashedTickets(): void {
  cashedTickets.clear()
  quotaQueue = Promise.resolve()
}

/** A screening result is never a promise that a token is safe, so the on-chain record says "low risk", not "safe". */
const MEMO_VERDICT: Record<RiskVerdict, string> = { SAFE: 'LOW RISK', CAUTION: 'CAUTION', DANGER: 'HIGH RISK', UNKNOWN: 'UNKNOWN' }

/**
 * Prepares an on-chain "verdict stamp": a Memo transaction, signed by the user's
 * wallet, that records the MintLens verdict for a token at a point in time.
 *
 * On the stamp cluster (`STAMP_CLUSTER`, devnet by default) the MintLens relayer pays the fee
 * when configured and funded, so a brand-new wallet can produce a real signature without any SOL.
 */
export async function prepareStamp(ctx: Ctx, body: { wallet?: unknown; mint?: unknown; cluster?: unknown; selfPay?: unknown }): Promise<StampPrepareResponse> {
  if (!isSolanaAddress(body.wallet)) throw new HttpError(400, 'wallet must be a Solana address', 'bad_wallet')
  if (!isSolanaAddress(body.mint)) throw new HttpError(400, 'mint must be a Solana token address', 'bad_mint')
  // No cluster asked for: the one sponsored stamps are paid on. Only that one is ever sponsored.
  const sponsorCluster = stampCluster(ctx.env)
  const cluster: Cluster = body.cluster === 'mainnet' || body.cluster === 'devnet' ? body.cluster : sponsorCluster
  const wallet = body.wallet

  const xray = await recentXRay(ctx, body.mint)
  if (!xray) throw new HttpError(404, 'Token not found', 'not_found')

  // The verdict comes from the server-side X-Ray, never from the client.
  const symbol = xray.token.symbol.replace(/[^\x20-\x7E]/g, '').slice(0, 12) || 'TOKEN'
  const memo = `MintLens X-Ray | ${symbol} ${body.mint} | ${MEMO_VERDICT[xray.risk.verdict]} ${xray.risk.score}/100 | ${xray.fetchedAt.slice(0, 19)}Z`

  let sponsored = false
  let feePayer = wallet
  if (cluster === sponsorCluster && body.selfPay !== true) {
    const relayer = await loadRelayer(ctx)
    // Only read here: a stamp counts against the daily limits once it is actually sent.
    if (relayer && relayer.address !== wallet && (await relayerFunded(ctx, relayer)) && quotaAllows(ctx, await readQuota(ctx, utcDay()), wallet)) {
      sponsored = true
      feePayer = relayer.address
    }
  }

  const latest = await rpcCall<{ value: { blockhash: string; lastValidBlockHeight: number } }>(ctx.env, ctx.fetchFn, 'getLatestBlockhash', [{ commitment: 'confirmed' }], { cluster, timeoutMs: 6000, retryRateLimited: true })
  if ('error' in latest || !latest.result?.value?.blockhash) throw new HttpError(503, `Solana ${cluster} RPC is unavailable. Try again shortly.`, 'rpc_unavailable')

  const recentBlockhash = latest.result.value.blockhash
  // A self-paid stamp is the wallet's own transaction: it may set its fees however it likes.
  const computeBudget = sponsored ? { unitLimit: STAMP_UNIT_LIMIT, microLamports: STAMP_UNIT_PRICE } : undefined
  const message = buildMemoMessage({ feePayer, signer: wallet, memo, recentBlockhash, computeBudget })
  const empty = new Uint8Array(64)
  const transaction = encodeWireTransaction(sponsored ? [empty, empty] : [empty], message)
  const expiry = Math.floor(Date.now() / 1000) + TICKET_TTL_SECONDS

  return {
    cluster,
    sponsored,
    memo,
    transaction: bytesToBase64(transaction),
    ticket: await ticketFor(ctx, { cluster, feePayer, user: wallet, recentBlockhash, memo }, expiry),
    feePayer,
    lastValidBlockHeight: latest.result.value.lastValidBlockHeight,
  }
}

/**
 * Completes a sponsored stamp: checks the signed transaction is the stamp we prepared (a wallet
 * may only have changed its fees, within caps), checks the user's signature over what the wallet
 * returned, co-signs exactly that as fee payer and broadcasts it.
 */
export async function submitStamp(ctx: Ctx, body: { transaction?: unknown; ticket?: unknown }): Promise<StampSubmitResponse> {
  if (typeof body.transaction !== 'string' || typeof body.ticket !== 'string') throw new HttpError(400, 'transaction and ticket are required', 'bad_request')
  const relayer = await loadRelayer(ctx)
  if (!relayer) throw new HttpError(409, 'Sponsored stamps are not enabled on this server', 'not_sponsored')
  const cluster = stampCluster(ctx.env)

  let signatures: Uint8Array[]
  let message: Uint8Array
  let parsed: ParsedMessage
  try {
    ;({ signatures, message } = decodeWireTransaction(base64ToBytes(body.transaction)))
    parsed = parseMessage(message)
  } catch {
    throw new HttpError(400, 'transaction is not a valid Solana transaction', 'bad_transaction')
  }

  const [expiryRaw] = body.ticket.split('.')
  const expiry = Number(expiryRaw)
  if (!Number.isFinite(expiry) || expiry * 1000 < Date.now()) throw new HttpError(410, 'This stamp expired. Prepare a new one.', 'ticket_expired')

  const stamp = readSponsoredStamp(parsed, relayer.address)
  const expected = await ticketFor(ctx, { cluster, feePayer: relayer.address, user: stamp.user, recentBlockhash: stamp.recentBlockhash, memo: stamp.memo }, expiry)
  if (!timingSafeEqual(expected, body.ticket)) throw new HttpError(403, 'Transaction does not match the prepared stamp', 'ticket_mismatch')

  if (signatures.length !== 2) throw new HttpError(400, 'Unexpected transaction layout', 'bad_transaction')
  // The wallet's signature must cover the message as it returned it, fee edits included.
  if (!(await verifyEd25519(decodeBase58(stamp.user), message, signatures[1]))) throw new HttpError(401, 'Wallet signature is missing or invalid', 'bad_signature')
  const user = stamp.user

  // One ticket, one broadcast. The same message again is a retry and gets the first answer; any other message (the same
  // stamp with other fees) is refused, so a ticket cannot be cashed for many fee variants at once.
  const hash = bytesToBase64(await sha256(message))
  pruneCashedTickets(Math.floor(Date.now() / 1000))
  const known = cashedTickets.get(body.ticket)
  if (known && known.hash !== hash) throw new HttpError(409, 'This stamp was already submitted. Prepare a new one.', 'stamp_used')
  if (known?.result) return known.result
  const entry: CashedTicket = known ?? { hash, expiry, result: null, reserved: false }
  const result = broadcastStamp(ctx, entry, { cluster, relayer, message, userSignature: signatures[1], user })
  entry.result = result
  cashedTickets.set(body.ticket, entry)
  // A failed attempt may be retried with the same message; the ticket stays bound to it.
  result.catch(() => {
    if (entry.result === result) entry.result = null
  })
  return result
}

async function broadcastStamp(
  ctx: Ctx,
  ticket: CashedTicket,
  { cluster, relayer, message, userSignature, user }: { cluster: Cluster; relayer: Ed25519Signer; message: Uint8Array; userSignature: Uint8Array; user: string },
): Promise<StampSubmitResponse> {
  // The slot is taken before broadcasting, once per ticket: tickets prepared while under the limit must not all be
  // cashed in at once, and a retry of a failed send reuses the slot its ticket already holds.
  if (!ticket.reserved) {
    await reserveSponsored(ctx, user)
    ticket.reserved = true
  }

  const relayerSignature = await relayer.sign(message)
  if (bytesEqual(relayerSignature, new Uint8Array(64))) throw new HttpError(500, 'Relayer failed to sign', 'relayer_error')
  const wire = encodeWireTransaction([relayerSignature, userSignature], message)

  const network = cluster === 'mainnet' ? 'Solana mainnet' : 'Solana devnet'
  const sent = await rpcCall<string>(ctx.env, ctx.fetchFn, 'sendTransaction', [bytesToBase64(wire), { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 3 }], { cluster, timeoutMs: 10_000, retryRateLimited: true })
  if ('error' in sent) {
    // A node that timed out may still have forwarded the transaction; the next node then reports it as a duplicate. It landed.
    if (/already been processed/i.test(sent.error)) {
      const signature = encodeBase58(relayerSignature)
      return { signature, cluster, explorerUrl: explorerTxUrl(signature, cluster) }
    }
    const expired = /blockhash/i.test(sent.error)
    throw new HttpError(expired ? 410 : 502, expired ? 'This stamp expired. Prepare a new one.' : `${network} rejected the transaction. Try again.`, expired ? 'ticket_expired' : 'send_failed')
  }
  return { signature: sent.result, cluster, explorerUrl: explorerTxUrl(sent.result, cluster) }
}
