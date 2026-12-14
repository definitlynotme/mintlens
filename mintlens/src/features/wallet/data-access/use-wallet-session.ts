import { useStore } from '@nanostores/react'
import { getBase64Decoder, getBase64Encoder, type Transaction } from '@solana/kit'
import { transact, useMobileWallet, type SignInPayload } from '@wallet-ui/react-native-kit'
import { useEffect, useMemo, useRef } from 'react'

import { useAppCluster } from '@/features/cluster/data-access/cluster-provider'
import {
  $connectPath,
  $seekerConnectFailure,
  leaveSeekerConnect,
  seekerWallet,
  useSeekerConnect,
  type ConnectPath,
} from '@/features/wallet/data-access/seeker-connect'
import { authorizeMwaSession, authorizeMwaWithSignIn } from '@/features/wallet/util/mwa-authorize'
import { buildSiwsMessage } from '@/features/wallet/util/siws-message'
import { guardWallet } from '@/features/wallet/util/wallet-requests'
import { api, ApiError } from '@/lib/api/client'
import { DEFAULT_API_BASE } from '@/lib/config'
import { isUserCancel, isWalletStop } from '@/lib/errors'
import { useTicker } from '@/lib/hooks'
import { registerWatchdogTask, startAlertCursor, unregisterWatchdogTask } from '@/lib/notifications'
import { $alertWallet, $sessions, dropSession, saveSession } from '@/lib/storage'

export type MobileWallet = ReturnType<typeof useMobileWallet>
type SignInOutput = Awaited<ReturnType<MobileWallet['signIn']>>

const SIGNATURE_BYTES = 64

/** How long to wait for the render that hands over the wallet functions of a new authorization. */
const FRESH_WALLET_WAIT_MS = 2_000

/**
 * The network the wallet authorization was last checked against, shared by every mounted session hook so that one
 * network switch clears the authorization once.
 */
let authorizedCluster: string | null = null

/** The wallet answered with an account, a signature and the message it signed. */
function hasSignInResult(output: SignInOutput): boolean {
  return Boolean(output.account?.address && output.signature?.length && output.signedMessage?.length)
}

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

/** Best-effort warm-up for Digital Asset Links & icon so wallet verification stays inside its 1 s timeout. */
let lastWarmAt = 0
function warmAppIdentityOrigin(): void {
  if (!DEFAULT_API_BASE.startsWith('https://')) return
  const now = Date.now()
  if (now - lastWarmAt < 60_000) return
  lastWarmAt = now
  void fetch(`${DEFAULT_API_BASE}/.well-known/assetlinks.json`, { method: 'GET' }).catch(() => undefined)
}

/**
 * Wraps the wallet-ui MWA adapter so every wallet flow uses single-attempt authorization when no
 * stored `auth_token` exists (or for SIWS), eliminating the duplicate authorization popup triggered
 * by `@wallet-ui/react-native-kit` 4.4.1 on a single Decline tap.
 */
function createSinglePromptMwaWallet(kit: MobileWallet): MobileWallet {
  const { chain, identity, store } = kit

  const authorizeCurrent = (wallet: Parameters<typeof authorizeMwaSession>[0]['wallet']) =>
    authorizeMwaSession({
      authToken: store.$authToken.get(),
      chain,
      identity,
      persist: store.persist,
      selectedAccount: store.$selectedAccount.get(),
      wallet,
    })

  const connect: MobileWallet['connect'] = async () => {
    warmAppIdentityOrigin()
    return await transact(async (wallet) => await authorizeCurrent(wallet))
  }

  const signIn: MobileWallet['signIn'] = async (signInPayload) => {
    warmAppIdentityOrigin()
    return await transact(
      async (wallet) =>
        await authorizeMwaWithSignIn({
          authToken: store.$authToken.get(),
          chain,
          identity,
          persist: store.persist,
          selectedAccount: store.$selectedAccount.get(),
          signInPayload,
          wallet,
        }),
    )
  }

  const signMessages = (async (message: Uint8Array | Uint8Array[]) => {
    warmAppIdentityOrigin()
    return await transact(async (wallet) => {
      const account = await authorizeCurrent(wallet)
      const payloads = Array.isArray(message) ? message : [message]
      const signed = await wallet.signMessages({
        addresses: payloads.map(() => account.addressBase64),
        payloads,
      })
      return Array.isArray(message) ? signed : signed[0]
    })
  }) as MobileWallet['signMessages']

  const signTransactions = (async <T extends Transaction | Transaction[]>(transaction: T) => {
    warmAppIdentityOrigin()
    return await transact(async (wallet) => {
      await authorizeCurrent(wallet)
      const isArray = Array.isArray(transaction)
      const signed = await wallet.signTransactions({
        transactions: (isArray ? transaction : [transaction]) as Transaction[],
      })
      return (isArray ? signed : signed[0]) as T
    })
  }) as MobileWallet['signTransactions']

  const signAndSendTransactions = (async (transaction: Transaction | Transaction[], minContextSlot: bigint) => {
    warmAppIdentityOrigin()
    return await transact(async (wallet) => {
      await authorizeCurrent(wallet)
      const isArray = Array.isArray(transaction)
      const signatures = await wallet.signAndSendTransactions({
        minContextSlot: Number(minContextSlot),
        transactions: isArray ? transaction : [transaction],
      })
      return isArray ? signatures : signatures[0]
    })
  }) as MobileWallet['signAndSendTransactions']

  return {
    ...kit,
    connect,
    signIn,
    signMessages,
    signMessage: signMessages,
    signTransactions,
    signTransaction: signTransactions,
    signAndSendTransactions,
    signAndSendTransaction: signAndSendTransactions,
  }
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
  const kit = useMobileWallet()
  const { cluster } = useAppCluster()
  // Requests go through the path the wallet was connected with; with nothing connected, through Seeker Connect on a
  // certified Seeker (or with the developer switch), otherwise through Mobile Wallet Adapter.
  const seeker = useSeekerConnect(cluster.id)
  // Every wallet round trip in the app goes through these objects: MintLens is kept running while the wallet is open.
  const mwaWallet = useMemo(() => guardWallet(createSinglePromptMwaWallet(kit)), [kit])
  const seekerPathWallet = useMemo(() => guardWallet(seekerWallet(kit, seeker.accounts)), [kit, seeker.accounts])
  const wallet = seeker.active ? seekerPathWallet : mwaWallet
  const latest = useRef(wallet)
  useEffect(() => {
    latest.current = wallet
  }, [wallet])

  // After a network switch, forget the wallet authorization (on the phone only: the wallet is not opened). The next
  // wallet request then authorizes afresh on the new network. Re-using the old authorization would have the kit send
  // a reauthorize, which wallets on the older protocol (Phantom among them) answer for the old network.
  useEffect(() => {
    if (authorizedCluster === null) authorizedCluster = cluster.id
    if (authorizedCluster === cluster.id) return
    authorizedCluster = cluster.id
    $connectPath.set(null)
    void kit.disconnect().catch(() => undefined)
  }, [cluster.id, kit])

  // A Mobile Wallet Adapter authorization (made now, or restored from before this app version recorded the path)
  // marks the session as a Mobile Wallet Adapter one, so a certified Seeker never moves it onto Seeker Connect.
  const kitAddress = kit.account?.address ?? null
  useEffect(() => {
    if (kitAddress && $connectPath.get() === null) $connectPath.set('mwa')
  }, [kitAddress])
  const sessions = useStore($sessions)
  const address: string | null = wallet.account?.address ?? null
  const record = address ? sessions[address] : undefined
  const now = useTicker(60_000)
  const token = record && isLive(record, now) ? record.token : null

  /**
   * The wallet functions from the latest render. Each function carries the authorization of the
   * render it came from, so one captured before `connect()` would send the wallet a second
   * authorization request (another approval screen) instead of reusing the one just granted.
   * A render made after the latest authorization shows the same account list the store holds.
   */
  async function freshWallet(): Promise<MobileWallet> {
    const deadline = Date.now() + FRESH_WALLET_WAIT_MS
    while (latest.current.accounts !== latest.current.store.$accounts.get() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 16))
    }
    return latest.current
  }

  async function signIn(): Promise<{ wallet: string; token: string }> {
    if (!seeker.active || address) return signInWithWallet()
    $seekerConnectFailure.set(null)
    try {
      return await signInWithWallet()
    } catch (error) {
      if (!isUserCancel(error) && !latest.current.account && !(error instanceof ApiError))
        $seekerConnectFailure.set(error)
      throw error
    }
  }

  async function signInWithWallet(): Promise<{ wallet: string; token: string }> {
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
    let output: SignInOutput | null = null
    let signer: string
    let signedMessage: Uint8Array
    let signature: Uint8Array

    try {
      // One wallet round trip: authorize and sign the SIWS message together.
      output = await (await freshWallet()).signIn(payload)
    } catch (error) {
      // A cancel, a missing or silent wallet, a closed session or a refused authorization goes
      // straight back to the screen. Every other failure, including error shapes no wallet we know
      // produces, falls back to signing the same message as bytes: one more wallet prompt is
      // better than a wallet that can never sign in.
      if (isWalletStop(error)) throw error
    }

    if (output && hasSignInResult(output)) {
      const proof = normalizeSignIn(output, challenge.domain)
      signer = output.account.address
      signedMessage = proof.signedMessage
      signature = proof.signature
    } else {
      // No native sign-in, or an answer without the sign-in result: sign the same message as bytes.
      // The attempt above may already have authorized MintLens, so start from the latest functions.
      const current = await freshWallet()
      const account = current.account ?? (await current.connect())
      const bytes = new TextEncoder().encode(buildSiwsMessage(challenge, account.address))
      const signed = await (await freshWallet()).signMessages(bytes)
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
    startAlertCursor(challenge.issuedAt, session.wallet)
    void registerWatchdogTask()
    return { wallet: session.wallet, token: session.token }
  }

  /** Returns a valid session token, asking the wallet to sign in when there is none. */
  async function ensureToken(): Promise<string> {
    return record && isLive(record, Date.now()) ? record.token : (await signIn()).token
  }

  function signOut(): void {
    if (address) dropSession(address)
    // No wallet left to watch: stop the background check. The next sign-in registers it again.
    if (!$alertWallet.get()) void unregisterWatchdogTask()
  }

  /**
   * Connects through one path; without one, through the preferred path. The path then holds for the whole session.
   * A Seeker Connect failure other than a cancel is kept, so the screen can offer Mobile Wallet Adapter instead.
   */
  async function connect(via?: ConnectPath): Promise<NonNullable<MobileWallet['account']>> {
    const path = via ?? (seeker.preferred ? 'seeker' : 'mwa')
    $seekerConnectFailure.set(null)
    if (path === 'seeker') {
      try {
        return await seekerPathWallet.connect()
      } catch (error) {
        if (!isUserCancel(error)) $seekerConnectFailure.set(error)
        throw error
      }
    }
    await leaveSeekerConnect()
    $connectPath.set('mwa')
    try {
      return await mwaWallet.connect()
    } catch (error) {
      $connectPath.set(null)
      throw error
    }
  }

  async function disconnect(): Promise<void> {
    signOut()
    await wallet.disconnect()
    $connectPath.set(null)
  }

  return {
    wallet,
    account: wallet.account,
    address,
    token,
    isConnected: address !== null,
    isSignedIn: token !== null,
    /** Which connection path answers wallet requests, for the "Connect with Seeker" button and its fallback. */
    seekerConnect: {
      availability: seeker.availability,
      preferred: seeker.preferred,
      active: seeker.active,
      path: seeker.path,
    },
    connect,
    freshWallet,
    signIn,
    ensureToken,
    signOut,
    disconnect,
  }
}
