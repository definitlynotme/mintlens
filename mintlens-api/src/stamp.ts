import type { RiskVerdict, StampPrepareResponse, StampSubmitResponse } from './contract.ts'
import { memo, type Ctx } from './ctx.ts'
import { sessionSecret } from './env.ts'
import {
  base64ToBytes,
  buildMemoMessage,
  bytesEqual,
  bytesToBase64,
  bytesToBase64Url,
  decodeWireTransaction,
  encodeBase58,
  encodeWireTransaction,
  explorerTxUrl,
  hmacSha256,
  isSolanaAddress,
  loadEd25519Signer,
  rpcCall,
  verifyEd25519,
  type Ed25519Signer,
} from './solana.ts'
import { getStore } from './store.ts'
import { HttpError } from './util.ts'
import { recentXRay } from './xray.ts'

type Cluster = 'devnet' | 'mainnet'

const TICKET_TTL_SECONDS = 180
const SPONSORED_PER_DAY = 12
const MIN_RELAYER_LAMPORTS = 200_000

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
  return memo(`relayer-balance:${relayer.address}`, 60_000, async () => {
    const res = await rpcCall<{ value: number }>(ctx.env, ctx.fetchFn, 'getBalance', [relayer.address, { commitment: 'confirmed' }], { cluster: 'devnet', timeoutMs: 5000, retryRateLimited: true })
    if ('error' in res) return 'unreachable'
    return Number(res.result?.value ?? 0) >= MIN_RELAYER_LAMPORTS ? 'funded' : 'empty'
  })
}

async function relayerFunded(ctx: Ctx, relayer: Ed25519Signer): Promise<boolean> {
  return (await relayerBalance(ctx, relayer)) === 'funded'
}

/** True when a devnet stamp would actually be fee-sponsored right now (relayer configured and funded). */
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
  /** The relayer's public address: the devnet account to top up. */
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

async function ticketFor(ctx: Ctx, message: Uint8Array, expiry: number): Promise<string> {
  const tag = await hmacSha256(sessionSecret(ctx.env), `stamp:${expiry}:${bytesToBase64(message)}`)
  return `${expiry}.${bytesToBase64Url(tag)}`
}

/** A screening result is never a promise that a token is safe, so the on-chain record says "low risk", not "safe". */
const MEMO_VERDICT: Record<RiskVerdict, string> = { SAFE: 'LOW RISK', CAUTION: 'CAUTION', DANGER: 'HIGH RISK', UNKNOWN: 'UNKNOWN' }

/**
 * Prepares an on-chain "verdict stamp": a Memo transaction, signed by the user's
 * wallet, that records the MintLens verdict for a token at a point in time.
 *
 * On devnet the MintLens relayer pays the fee (when configured and funded), so a
 * brand-new wallet can produce a real signature without holding any SOL.
 */
export async function prepareStamp(ctx: Ctx, body: { wallet?: unknown; mint?: unknown; cluster?: unknown; selfPay?: unknown }): Promise<StampPrepareResponse> {
  if (!isSolanaAddress(body.wallet)) throw new HttpError(400, 'wallet must be a Solana address', 'bad_wallet')
  if (!isSolanaAddress(body.mint)) throw new HttpError(400, 'mint must be a Solana token address', 'bad_mint')
  const cluster: Cluster = body.cluster === 'mainnet' ? 'mainnet' : 'devnet'
  const wallet = body.wallet

  const xray = await recentXRay(ctx, body.mint)
  if (!xray) throw new HttpError(404, 'Token not found', 'not_found')

  // The verdict comes from the server-side X-Ray, never from the client.
  const symbol = xray.token.symbol.replace(/[^\x20-\x7E]/g, '').slice(0, 12) || 'TOKEN'
  const memo = `MintLens X-Ray | ${symbol} ${body.mint} | ${MEMO_VERDICT[xray.risk.verdict]} ${xray.risk.score}/100 | ${xray.fetchedAt.slice(0, 19)}Z`

  let sponsored = false
  let feePayer = wallet
  if (cluster === 'devnet' && body.selfPay !== true) {
    const relayer = await loadRelayer(ctx)
    if (relayer && relayer.address !== wallet && (await relayerFunded(ctx, relayer))) {
      const store = getStore(ctx.env)
      const quotaKey = `stamp-quota:${wallet}:${new Date().toISOString().slice(0, 10)}`
      const used = Number((await store.get(quotaKey)) ?? '0')
      if (used < SPONSORED_PER_DAY) {
        await store.put(quotaKey, String(used + 1), 36 * 3600)
        sponsored = true
        feePayer = relayer.address
      }
    }
  }

  const latest = await rpcCall<{ value: { blockhash: string; lastValidBlockHeight: number } }>(ctx.env, ctx.fetchFn, 'getLatestBlockhash', [{ commitment: 'confirmed' }], { cluster, timeoutMs: 6000, retryRateLimited: true })
  if ('error' in latest || !latest.result?.value?.blockhash) throw new HttpError(503, `Solana ${cluster} RPC is unavailable. Try again shortly.`, 'rpc_unavailable')

  const message = buildMemoMessage({ feePayer, signer: wallet, memo, recentBlockhash: latest.result.value.blockhash })
  const empty = new Uint8Array(64)
  const transaction = encodeWireTransaction(sponsored ? [empty, empty] : [empty], message)
  const expiry = Math.floor(Date.now() / 1000) + TICKET_TTL_SECONDS

  return {
    cluster,
    sponsored,
    memo,
    transaction: bytesToBase64(transaction),
    ticket: await ticketFor(ctx, message, expiry),
    feePayer,
    lastValidBlockHeight: latest.result.value.lastValidBlockHeight,
  }
}

/**
 * Completes a sponsored stamp: checks the transaction is byte-for-byte the one we
 * prepared, checks the user's signature, co-signs as fee payer and broadcasts.
 */
export async function submitStamp(ctx: Ctx, body: { transaction?: unknown; ticket?: unknown }): Promise<StampSubmitResponse> {
  if (typeof body.transaction !== 'string' || typeof body.ticket !== 'string') throw new HttpError(400, 'transaction and ticket are required', 'bad_request')
  const relayer = await loadRelayer(ctx)
  if (!relayer) throw new HttpError(409, 'Sponsored stamps are not enabled on this server', 'not_sponsored')

  let decoded: { signatures: Uint8Array[]; message: Uint8Array }
  try {
    decoded = decodeWireTransaction(base64ToBytes(body.transaction))
  } catch {
    throw new HttpError(400, 'transaction is not a valid Solana transaction', 'bad_transaction')
  }
  const { signatures, message } = decoded

  const [expiryRaw] = body.ticket.split('.')
  const expiry = Number(expiryRaw)
  if (!Number.isFinite(expiry) || expiry * 1000 < Date.now()) throw new HttpError(410, 'This stamp expired. Prepare a new one.', 'ticket_expired')
  if ((await ticketFor(ctx, message, expiry)) !== body.ticket) throw new HttpError(403, 'Transaction does not match the prepared stamp', 'ticket_mismatch')

  // Sponsored layout: header [2, 1, 1], account keys [relayer, user, memo program].
  if (signatures.length !== 2 || message.length < 4 + 96 || message[0] !== 2 || message[3] !== 3) throw new HttpError(400, 'Unexpected transaction layout', 'bad_transaction')
  const feePayerKey = message.slice(4, 36)
  const userKey = message.slice(36, 68)
  if (encodeBase58(feePayerKey) !== relayer.address) throw new HttpError(403, 'Transaction is not payable by this relayer', 'ticket_mismatch')
  if (!(await verifyEd25519(userKey, message, signatures[1]))) throw new HttpError(401, 'Wallet signature is missing or invalid', 'bad_signature')

  const relayerSignature = await relayer.sign(message)
  if (bytesEqual(relayerSignature, new Uint8Array(64))) throw new HttpError(500, 'Relayer failed to sign', 'relayer_error')
  const wire = encodeWireTransaction([relayerSignature, signatures[1]], message)

  const sent = await rpcCall<string>(ctx.env, ctx.fetchFn, 'sendTransaction', [bytesToBase64(wire), { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 3 }], { cluster: 'devnet', timeoutMs: 10_000, retryRateLimited: true })
  if ('error' in sent) {
    // A node that timed out may still have forwarded the transaction; the next node then reports it as a duplicate. It landed.
    if (/already been processed/i.test(sent.error)) {
      const signature = encodeBase58(relayerSignature)
      return { signature, cluster: 'devnet', explorerUrl: explorerTxUrl(signature, 'devnet') }
    }
    const expired = /blockhash/i.test(sent.error)
    throw new HttpError(expired ? 410 : 502, expired ? 'This stamp expired. Prepare a new one.' : 'Solana devnet rejected the transaction. Try again.', expired ? 'ticket_expired' : 'send_failed')
  }
  return { signature: sent.result, cluster: 'devnet', explorerUrl: explorerTxUrl(sent.result, 'devnet') }
}
