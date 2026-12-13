import { useStore } from '@nanostores/react'
import {
  SeekerConnect,
  type SeekerAccount,
  type StoredAuthorization,
  type WalletAvailability,
} from '@solana-mobile/seeker-connect-react-native'
import {
  address as toAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  type SignatureBytes,
  type Transaction,
} from '@solana/kit'
import { fromUint8Array, type SignInPayload } from '@wallet-ui/react-native-kit'
import { atom } from 'nanostores'
import { useEffect } from 'react'
import { Platform } from 'react-native'

import type { MobileWallet } from '@/features/wallet/data-access/use-wallet-session'
import { DEFAULT_API_BASE } from '@/lib/config'
import { storage } from '@/lib/storage'

/*
 * Seeker Connect: Solana Mobile's connection path to the wallet built into the Seeker. On a Seeker whose wallet is
 * certified, MintLens offers it first ("Connect with Seeker"), with "Use another wallet" (Mobile Wallet Adapter) right
 * under it. Everywhere else Mobile Wallet Adapter (wallet-ui) stays the only path, as before. A hidden developer switch
 * in Settings makes any phone behave as certified, so the path can be tried with any wallet.
 *
 * The path a wallet was connected with sticks until it is disconnected, across app restarts: signing, sign-in and
 * stamps always use it, and a restored Mobile Wallet Adapter session is never moved onto Seeker Connect.
 */

/** `unavailable`: the native module is missing or would not start; Mobile Wallet Adapter is used. */
export type SeekerAvailability = WalletAvailability | 'unknown' | 'unavailable'

type Accounts = MobileWallet['accounts']
type Account = NonNullable<MobileWallet['account']>

const $availability = atom<SeekerAvailability>('unknown')
const $accounts = atom<Accounts>(null)

const FORCE_KEY = 'dev.force-seeker-connect'

function readForced(): boolean {
  try {
    return storage.getBoolean(FORCE_KEY) === true
  } catch {
    return false
  }
}

/** Developer switch: send every wallet request through Seeker Connect, whatever wallet the phone has. */
export const $forceSeekerConnect = atom<boolean>(readForced())
$forceSeekerConnect.listen((value) => {
  try {
    storage.set(FORCE_KEY, value)
  } catch {
    // Best effort: the switch lasts until the app restarts.
  }
})

export type ConnectPath = 'seeker' | 'mwa'

const PATH_KEY = 'wallet.connect-path'

function readPath(): ConnectPath | null {
  try {
    const value = storage.getString(PATH_KEY)
    return value === 'seeker' || value === 'mwa' ? value : null
  } catch {
    return null
  }
}

/** The path the connected wallet came through; null when no wallet is connected (or none was recorded yet). */
export const $connectPath = atom<ConnectPath | null>(readPath())
$connectPath.listen((value) => {
  try {
    if (value) storage.set(PATH_KEY, value)
    else storage.remove(PATH_KEY)
  } catch {
    // Best effort: the path is then re-derived from the restored authorization.
  }
})

/** The last Seeker Connect connection that failed for a reason other than a cancel; cleared by the next attempt. */
export const $seekerConnectFailure = atom<unknown>(null)

/** Forgets any Seeker Connect authorization (on the phone only), before connecting through Mobile Wallet Adapter. */
export async function leaveSeekerConnect(): Promise<void> {
  if ($accounts.get() === null && $availability.get() === 'unavailable') return
  await SeekerConnect.disconnect().catch(() => undefined)
  $accounts.set(null)
}

/** The same identity the Mobile Wallet Adapter prompt shows; Seeker Connect needs an absolute https URI. */
function identity() {
  return { name: 'MintLens', uri: DEFAULT_API_BASE, icon: 'icon.png' }
}

let configuredChain: string | null = null
let setUpChain: Promise<void> | null = null

function toAccount(account: Pick<SeekerAccount, 'address' | 'publicKey' | 'label'>): Account {
  return {
    address: toAddress(account.address),
    addressBase64: fromUint8Array(account.publicKey) as Account['addressBase64'],
    ...(account.label ? { label: account.label } : {}),
  }
}

function adopt(authorization: StoredAuthorization | null): Accounts {
  const next = authorization && authorization.accounts.length > 0 ? authorization.accounts.map(toAccount) : null
  $accounts.set(next)
  if (next) $connectPath.set('seeker')
  else if ($connectPath.get() === 'seeker') $connectPath.set(null)
  return next
}

/**
 * Configures Seeker Connect for a network and reads which wallet it would reach. A network switch forgets the held
 * authorization (on the phone only, like the Mobile Wallet Adapter path), so the next request authorizes afresh.
 */
function setUp(chain: string): Promise<void> {
  if (configuredChain === chain && setUpChain) return setUpChain
  const switching = configuredChain !== null
  configuredChain = chain
  setUpChain = (async () => {
    if (Platform.OS !== 'android' || !DEFAULT_API_BASE.startsWith('https://')) {
      $availability.set('unavailable')
      return
    }
    try {
      await SeekerConnect.configure({ identity: identity(), chain })
      if (switching || $connectPath.get() === 'mwa') {
        // A network switch forgets the authorization; so does a Mobile Wallet Adapter session, which owns the
        // connection until it is disconnected.
        await SeekerConnect.disconnect().catch(() => undefined)
        $accounts.set(null)
      } else {
        const restored = await SeekerConnect.restore().catch(() => null)
        // A Mobile Wallet Adapter session can finish restoring while the native call is in flight.
        if (configuredChain !== chain) return
        if ($connectPath.get() !== 'mwa') adopt(restored)
      }
      $availability.set(await SeekerConnect.walletAvailability())
    } catch {
      $availability.set('unavailable')
    }
  })()
  return setUpChain
}

export interface SeekerConnectState {
  availability: SeekerAvailability
  /** Whether the developer switch forces this path. */
  forced: boolean
  /** A new connection is offered through Seeker Connect first: a certified Seeker wallet, or the developer switch. */
  preferred: boolean
  /**
   * Wallet requests go through Seeker Connect: the wallet was connected through it, or nothing is connected yet and it
   * is preferred.
   */
  active: boolean
  path: ConnectPath | null
  accounts: Accounts
}

export function useSeekerConnect(chain: string): SeekerConnectState {
  const availability = useStore($availability)
  const forced = useStore($forceSeekerConnect)
  const accounts = useStore($accounts)
  const path = useStore($connectPath)
  useEffect(() => {
    void setUp(chain)
  }, [chain])
  const usable = availability !== 'unknown' && availability !== 'unavailable'
  const preferred = usable && (availability === 'certified' || forced)
  const active = usable && (path === 'seeker' || (path === null && preferred))
  return { availability, forced, preferred, active, path, accounts }
}

function unsupported(name: string): never {
  throw new Error(`${name} is not supported on the Seeker Connect path`)
}

/**
 * The wallet object the app uses (the Mobile Wallet Adapter kit's shape), answered by Seeker Connect. Only what
 * MintLens calls is mapped; the rest of the kit object is kept for its types and its store.
 */
export function seekerWallet(kit: MobileWallet, accounts: Accounts): MobileWallet {
  const account = accounts?.[0]
  const encoder = getTransactionEncoder()
  const decoder = getTransactionDecoder()

  async function connect(): Promise<Account> {
    const connected = adopt(await SeekerConnect.connect())
    if (!connected) throw new Error('The wallet authorized no account')
    return connected[0]
  }

  async function signer(): Promise<string> {
    return (account ?? (await connect())).address
  }

  const signMessages = (async (message: Uint8Array | Uint8Array[]) => {
    const list = Array.isArray(message) ? message : [message]
    const signed = await SeekerConnect.signMessages([await signer()], list)
    return Array.isArray(message) ? signed : signed[0]
  }) as MobileWallet['signMessages']

  const signTransactions = (async (transaction: Transaction | Transaction[]) => {
    const list = Array.isArray(transaction) ? transaction : [transaction]
    if (!account) await connect()
    const signed = await SeekerConnect.signTransactions(list.map((tx) => new Uint8Array(encoder.encode(tx))))
    const decoded = signed.map((bytes) => decoder.decode(bytes))
    return Array.isArray(transaction) ? decoded : decoded[0]
  }) as MobileWallet['signTransactions']

  const signAndSendTransactions = (async (transaction: Transaction | Transaction[], minContextSlot: bigint) => {
    const list = Array.isArray(transaction) ? transaction : [transaction]
    if (!account) await connect()
    const signatures = (await SeekerConnect.signAndSendTransactions(
      list.map((tx) => new Uint8Array(encoder.encode(tx))),
      { minContextSlot: Number(minContextSlot) },
    )) as SignatureBytes[]
    return Array.isArray(transaction) ? signatures : signatures[0]
  }) as MobileWallet['signAndSendTransactions']

  async function signIn(payload: SignInPayload) {
    const result = await SeekerConnect.signIn({
      domain: payload.domain,
      statement: payload.statement,
      uri: payload.uri,
      version: payload.version,
      nonce: payload.nonce,
      issuedAt: payload.issuedAt,
      expirationTime: payload.expirationTime,
    })
    // Seeker Connect connects in the same session when it was not connected yet.
    adopt(await SeekerConnect.restore().catch(() => null))
    return { account: toAccount(result), signedMessage: result.signedMessage, signature: result.signature }
  }

  return {
    ...kit,
    account,
    accounts,
    store: { ...kit.store, $accounts },
    connect,
    connectAnd: () => unsupported('connectAnd'),
    disconnect: async () => {
      await SeekerConnect.disconnect()
      $accounts.set(null)
      $connectPath.set(null)
    },
    signIn,
    signMessages,
    signMessage: signMessages,
    signTransactions,
    signTransaction: signTransactions,
    signAndSendTransactions,
    signAndSendTransaction: signAndSendTransactions,
    sendTransaction: () => unsupported('sendTransaction'),
    sendTransactions: () => unsupported('sendTransactions'),
    getTransactionSigner: () => unsupported('getTransactionSigner'),
  }
}
