import { useStore } from '@nanostores/react'
import { getBase64Decoder, getBase64Encoder } from '@solana/kit'
import { useMobileWallet, type SignInPayload } from '@wallet-ui/react-native-kit'

import { buildSiwsMessage } from '@/features/wallet/util/siws-message'
import { api } from '@/lib/api/client'
import { isUserCancel, isWalletMissing } from '@/lib/errors'
import { useTicker } from '@/lib/hooks'
import { registerWatchdogTask, startAlertCursor } from '@/lib/notifications'
import { $sessions, dropSession, saveSession } from '@/lib/storage'

export type MobileWallet = ReturnType<typeof useMobileWallet>

const SIGNATURE_BYTES = 64

/** Reads bytes that hold base64 or base64url text. Returns null when they hold something else. */
function fromBase64Text(value: Uint8Array): Uint8Array | null {
  let text = ''
  for (const byte of value) {
    if (byte > 0x7f) return null
    text += String.fromCharCode(byte)
  }
  const normalized = text.trim().replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '')
  if (!normalized || !/^[A-Za-z0-9+/]+$/.test(normalized)) return null
  try {
    return new Uint8Array(getBase64Encoder().encode(normalized))
  } catch {
    return null
  }
}

function startsWith(value: Uint8Array, prefix: Uint8Array): boolean {
  return value.length >= prefix.length && prefix.every((byte, index) => value[index] === byte)
}

/**
 * Mobile Wallet Adapter returns the sign-in result as base64 strings, and the wallet
 * kit passes those characters through as bytes instead of decoding them. Accept both
 * shapes so the proof we send to the API is always the raw message and signature.
 */
function normalizeSignIn(
  output: { signature: Uint8Array; signedMessage: Uint8Array },
  domain: string,
): { signature: Uint8Array; signedMessage: Uint8Array } {
  const opening = new TextEncoder().encode(`${domain} wants you to sign in`)
  let signedMessage = output.signedMessage
  if (!startsWith(signedMessage, opening)) {
    const decoded = fromBase64Text(signedMessage)
    if (decoded && startsWith(decoded, opening)) signedMessage = decoded
  }
  let signature = output.signature
  if (signature.length !== SIGNATURE_BYTES) {
    const decoded = fromBase64Text(signature)
    if (decoded?.length === SIGNATURE_BYTES) signature = decoded
  }
  return { signature, signedMessage }
}

/** A session counts as live until a minute before it expires, so a request never races the expiry. */
function isLive(record: { expiresAt: string }, at: number): boolean {
  return Date.parse(record.expiresAt) - 60_000 > at
}

/**
 * Wallet connection + MintLens session.
 *
 * The session is a Sign In With Solana proof: the API issues a nonce, the wallet
 * signs the SIWS message through Mobile Wallet Adapter, and the API returns a
 * short-lived token that scopes watchdog alerts to that wallet. No password, no
 * email, no account.
 */
export function useWalletSession() {
  const wallet = useMobileWallet()
  const sessions = useStore($sessions)
  const address: string | null = wallet.account?.address ?? null
  const record = address ? sessions[address] : undefined
  const now = useTicker(60_000)
  const token = record && isLive(record, now) ? record.token : null

  async function signIn(): Promise<{ wallet: string; token: string }> {
    const challenge = await api.authNonce()
    const payload: SignInPayload = {
      domain: challenge.domain,
      uri: challenge.uri,
      statement: challenge.statement,
      nonce: challenge.nonce,
      version: '1',
      issuedAt: challenge.issuedAt,
      expirationTime: challenge.expirationTime,
    }

    const base64 = getBase64Decoder()
    let signer: string
    let signedMessage: Uint8Array
    let signature: Uint8Array

    try {
      // One wallet round trip: authorize and sign the SIWS message together.
      const output = await wallet.signIn(payload)
      const proof = normalizeSignIn(output, challenge.domain)
      signer = output.account.address
      signedMessage = proof.signedMessage
      signature = proof.signature
    } catch (error) {
      if (isUserCancel(error) || isWalletMissing(error)) throw error
      // Wallet without native Sign In With Solana: connect, then sign the same message as bytes.
      const account = wallet.account ?? (await wallet.connect())
      const bytes = new TextEncoder().encode(buildSiwsMessage(challenge, account.address))
      const signed = await wallet.signMessages(bytes)
      signer = account.address
      signedMessage = bytes
      signature = signed.length === SIGNATURE_BYTES ? signed : signed.slice(-SIGNATURE_BYTES)
    }

    const session = await api.authSiws({
      wallet: signer,
      signedMessage: base64.decode(signedMessage),
      signature: base64.decode(signature),
    })
    saveSession(session.wallet, { token: session.token, expiresAt: session.expiresAt })
    startAlertCursor()
    void registerWatchdogTask()
    return { wallet: session.wallet, token: session.token }
  }

  /** Returns a valid session token, asking the wallet to sign in when there is none. */
  async function ensureToken(): Promise<string> {
    return record && isLive(record, Date.now()) ? record.token : (await signIn()).token
  }

  function signOut(): void {
    if (address) dropSession(address)
  }

  async function disconnect(): Promise<void> {
    signOut()
    await wallet.disconnect()
  }

  return {
    wallet,
    account: wallet.account,
    address,
    token,
    isConnected: address !== null,
    isSignedIn: token !== null,
    connect: wallet.connect,
    signIn,
    ensureToken,
    signOut,
    disconnect,
  }
}
