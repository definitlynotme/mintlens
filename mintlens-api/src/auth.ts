import type { AuthNonceResponse, AuthSessionResponse } from './contract.ts'
import { sessionSecret, type Env } from './env.ts'
import { base64ToBytes, bytesEqual, bytesToBase64Url, concatBytes, decodeBase58, encodeBase58, hmacSha256, isSolanaAddress, verifyEd25519 } from './solana.ts'
import { getStore } from './store.ts'
import { HttpError } from './util.ts'

const NONCE_TTL_SECONDS = 300
const SESSION_TTL_SECONDS = 7 * 24 * 3600
const NONCE_BYTES = 22

export const SIWS_STATEMENT = 'Sign in to MintLens to sync your rug-watch alerts. This will not trigger a blockchain transaction or cost any fees.'

/**
 * The SIWS domain is the host this API is served from (or SIWS_DOMAIN when set), so the
 * sign-in message always names a domain the operator actually controls.
 */
export function siwsDomain(env: Env, origin: string): string {
  return env.SIWS_DOMAIN?.trim() || new URL(origin).host
}

const encoder = new TextEncoder()

async function nonceTag(env: Env, head: Uint8Array): Promise<Uint8Array> {
  return (await hmacSha256(sessionSecret(env), concatBytes(encoder.encode('siws-nonce:'), head))).slice(0, 10)
}

/**
 * Stateless Sign-In-With-Solana challenge. The nonce carries its own expiry and an
 * HMAC tag, so the Worker needs no storage to recognise challenges it issued.
 * (SIWS requires an alphanumeric nonce, hence base58.)
 */
export async function issueNonce(env: Env, origin: string, now = Date.now()): Promise<AuthNonceResponse> {
  const expiry = Math.floor(now / 1000) + NONCE_TTL_SECONDS
  const head = new Uint8Array(12)
  crypto.getRandomValues(head.subarray(0, 8))
  new DataView(head.buffer).setUint32(8, expiry)
  const nonce = encodeBase58(concatBytes(head, await nonceTag(env, head)))
  const domain = siwsDomain(env, origin)
  return {
    nonce,
    domain,
    uri: env.SIWS_DOMAIN?.trim() ? `https://${domain}` : new URL(origin).origin,
    statement: SIWS_STATEMENT,
    issuedAt: new Date(now).toISOString(),
    expirationTime: new Date(expiry * 1000).toISOString(),
  }
}

export async function verifyNonce(env: Env, nonce: string, now = Date.now()): Promise<boolean> {
  let raw: Uint8Array
  try {
    raw = decodeBase58(nonce)
  } catch {
    return false
  }
  if (raw.length !== NONCE_BYTES) return false
  const head = raw.slice(0, 12)
  if (!bytesEqual(raw.slice(12), await nonceTag(env, head))) return false
  const expiry = new DataView(head.buffer).getUint32(8)
  return expiry * 1000 >= now
}

function b64urlJson(value: unknown): string {
  return bytesToBase64Url(encoder.encode(JSON.stringify(value)))
}

export async function issueSession(env: Env, wallet: string, now = Date.now()): Promise<AuthSessionResponse> {
  const iat = Math.floor(now / 1000)
  const exp = iat + SESSION_TTL_SECONDS
  const unsigned = `${b64urlJson({ alg: 'HS256', typ: 'JWT' })}.${b64urlJson({ sub: wallet, iat, exp, iss: 'mintlens-api' })}`
  const signature = bytesToBase64Url(await hmacSha256(sessionSecret(env), unsigned))
  return { token: `${unsigned}.${signature}`, wallet, expiresAt: new Date(exp * 1000).toISOString() }
}

export async function verifySession(env: Env, token: string, now = Date.now()): Promise<string | null> {
  // Outside the try: a server without a secret answers 503, not "your session is invalid".
  const secret = sessionSecret(env)
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const expected = await hmacSha256(secret, `${parts[0]}.${parts[1]}`)
    if (!bytesEqual(expected, base64ToBytes(parts[2]))) return null
    const header = JSON.parse(new TextDecoder().decode(base64ToBytes(parts[0]))) as { alg?: string }
    if (header.alg !== 'HS256') return null
    const payload = JSON.parse(new TextDecoder().decode(base64ToBytes(parts[1]))) as { sub?: string; exp?: number }
    if (typeof payload.exp !== 'number' || payload.exp * 1000 < now) return null
    return isSolanaAddress(payload.sub) ? payload.sub : null
  } catch {
    return null
  }
}

export async function requireSession(request: Request, env: Env): Promise<string> {
  const header = request.headers.get('Authorization') ?? ''
  const match = /^Bearer\s+(\S+)$/i.exec(header)
  const wallet = match ? await verifySession(env, match[1]) : null
  if (!wallet) throw new HttpError(401, 'Sign in with your wallet to continue', 'unauthorized')
  return wallet
}

export interface SignInBody {
  wallet?: unknown
  /** Base64 of the exact bytes the wallet signed (the SIWS message). */
  signedMessage?: unknown
  /** Base64 of the 64-byte Ed25519 signature. */
  signature?: unknown
}

/**
 * Verifies a Sign-In-With-Solana result produced by a Mobile Wallet Adapter wallet:
 * the signature must be valid for the wallet, and the signed text must be our own
 * challenge (our domain, that wallet's address, a live nonce we issued).
 */
export async function verifySignIn(env: Env, body: SignInBody, origin: string, now = Date.now()): Promise<AuthSessionResponse> {
  const fail = (message: string, code: string) => new HttpError(401, message, code)
  if (!isSolanaAddress(body.wallet)) throw new HttpError(400, 'wallet must be a Solana address', 'bad_wallet')
  if (typeof body.signedMessage !== 'string' || typeof body.signature !== 'string') {
    throw new HttpError(400, 'signedMessage and signature are required', 'bad_request')
  }
  const wallet = body.wallet

  let message: Uint8Array
  let signature: Uint8Array
  try {
    message = base64ToBytes(body.signedMessage)
    signature = base64ToBytes(body.signature)
  } catch {
    throw new HttpError(400, 'signedMessage and signature must be base64', 'bad_request')
  }
  if (message.length === 0 || message.length > 2000) throw new HttpError(400, 'Signed message has an invalid size', 'bad_request')

  if (!(await verifyEd25519(decodeBase58(wallet), message, signature))) throw fail('Signature does not match the wallet', 'bad_signature')

  const text = new TextDecoder().decode(message)
  const lines = text.split('\n')
  const domain = siwsDomain(env, origin)
  if (lines[0] !== `${domain} wants you to sign in with your Solana account:`) throw fail('Sign-in message was issued for a different app', 'domain_mismatch')
  if (lines[1]?.trim() !== wallet) throw fail('Sign-in message was issued for a different wallet', 'wallet_mismatch')

  const nonce = /^Nonce: (\S+)$/m.exec(text)?.[1]
  if (!nonce || !(await verifyNonce(env, nonce, now))) throw fail('Sign-in challenge expired. Try again.', 'bad_nonce')

  const expiration = /^Expiration Time: (\S+)$/m.exec(text)?.[1]
  if (expiration && Date.parse(expiration) < now) throw fail('Sign-in challenge expired. Try again.', 'expired')

  // One-time use: a captured sign-in cannot be replayed while the nonce is still live.
  // Storage trouble (such as the daily KV write limit) must not lock everyone out: the signature, the
  // HMAC-tagged nonce and its five-minute expiry still hold, so a failed lookup or write is logged and skipped.
  const store = getStore(env)
  const usedKey = `nonce:${nonce}`
  let used = false
  try {
    used = (await store.get(usedKey)) !== null
  } catch (error) {
    console.error('mintlens-api: used-nonce lookup failed:', error instanceof Error ? error.message : 'unknown')
  }
  if (used) throw fail('Sign-in challenge was already used. Try again.', 'nonce_reused')
  try {
    await store.put(usedKey, '1', NONCE_TTL_SECONDS * 2)
  } catch (error) {
    console.error('mintlens-api: could not record a used nonce:', error instanceof Error ? error.message : 'unknown')
  }

  return issueSession(env, wallet, now)
}
