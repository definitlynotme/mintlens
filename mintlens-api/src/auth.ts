import { isValidSolanaAddress } from './scoring.ts'

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

export function decodeBase58(input: string): Uint8Array {
  if (!input) return new Uint8Array(0)
  const bytes: number[] = [0]
  for (let i = 0; i < input.length; i++) {
    const val = BASE58_ALPHABET.indexOf(input[i])
    if (val < 0) throw new Error('Invalid base58 character')
    let carry = val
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
  for (let i = 0; i < input.length && input[i] === '1'; i++) {
    bytes.push(0)
  }
  return new Uint8Array(bytes.reverse())
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function fromBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4)
  const bin = atob(padded)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export async function verifySolanaEd25519Signature(params: {
  pubkeyBase58: string
  message: string
  signatureBase64: string
}): Promise<boolean> {
  if (!isValidSolanaAddress(params.pubkeyBase58)) return false
  try {
    const pubkeyBytes = decodeBase58(params.pubkeyBase58)
    if (pubkeyBytes.length !== 32) return false
    const sigBytes = fromBase64Url(params.signatureBase64)
    if (sigBytes.length !== 64) return false

    const key = await crypto.subtle.importKey('raw', pubkeyBytes, { name: 'Ed25519' }, false, [
      'verify',
    ])
    const msgBytes = new TextEncoder().encode(params.message)
    return await crypto.subtle.verify('Ed25519', key, sigBytes, msgBytes)
  } catch {
    return false
  }
}

export interface SessionClaims {
  sub: string
  iat: number
  exp: number
}

export async function issueSessionToken(
  wallet: string,
  secret: string,
  ttlSeconds = 86_400 * 7,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const header = toBase64Url(new TextEncoder().encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })))
  const payload = toBase64Url(
    new TextEncoder().encode(
      JSON.stringify({ sub: wallet, iat: now, exp: now + ttlSeconds } satisfies SessionClaims),
    ),
  )
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${header}.${payload}`))
  return `${header}.${payload}.${toBase64Url(new Uint8Array(sig))}`
}

export async function verifySessionToken(
  token: string,
  secret: string,
): Promise<SessionClaims | null> {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    )
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      fromBase64Url(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    )
    if (!ok) return null
    const claims = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1]))) as SessionClaims
    if (!claims.sub || claims.exp < Math.floor(Date.now() / 1000)) return null
    return claims
  } catch {
    return null
  }
}
