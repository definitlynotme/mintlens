import { getAddressCodec, getBase64Encoder, type Address } from '@solana/kit'
import {
  SolanaMobileWalletAdapterProtocolError,
  SolanaMobileWalletAdapterProtocolErrorCode,
  type Account as ProtocolAccount,
  type AppIdentity,
  type AuthorizationResult,
  type Base64EncodedAddress,
  type Chain,
  type SignInPayload,
} from '@solana-mobile/mobile-wallet-adapter-protocol'
import { stringToUint8Array, type Account, type WalletAuthorization } from '@wallet-ui/react-native-kit'

export interface MwaAuthorizeWallet {
  authorize(params: {
    auth_token?: string
    chain?: Chain
    identity: AppIdentity
    sign_in_payload?: SignInPayload
  }): Promise<AuthorizationResult>
}

export interface MwaSignInResult {
  account: Account
  signature: Uint8Array
  signedMessage: Uint8Array
}

function ellipsify(value = '', len = 4, delimiter = '..'): string {
  const limit = len * 2 + delimiter.length
  return value.length > limit ? value.slice(0, len) + delimiter + value.slice(-len) : value
}

function addressFromBase64(encoded: Base64EncodedAddress): Address {
  const bytes = getBase64Encoder().encode(encoded)
  return getAddressCodec().decode(bytes)
}

function toAccount(raw: ProtocolAccount): Account {
  const addr = addressFromBase64(raw.address)
  return {
    address: addr,
    addressBase64: raw.address,
    icon: raw.icon,
    label: raw.label ?? ellipsify(String(addr), 8),
  }
}

export function buildWalletAuthorization(
  authorizationResult: AuthorizationResult,
  previouslySelected: Account | undefined,
): WalletAuthorization {
  const accounts = authorizationResult.accounts.map(toAccount)
  const selectedAccount =
    previouslySelected && accounts.some((acct) => acct.addressBase64 === previouslySelected.addressBase64)
      ? previouslySelected
      : accounts[0]
  return {
    accounts,
    authToken: authorizationResult.auth_token,
    selectedAccount,
  }
}

export function isAuthorizationFailedError(error: unknown): boolean {
  if (
    error instanceof SolanaMobileWalletAdapterProtocolError &&
    error.code === SolanaMobileWalletAdapterProtocolErrorCode.ERROR_AUTHORIZATION_FAILED
  ) {
    return true
  }
  if (error !== null && typeof error === 'object') {
    const rec = error as { code?: unknown; name?: unknown }
    if (rec.name === 'SolanaMobileWalletAdapterProtocolError' && rec.code === -1) return true
  }
  return false
}

function convertSignIn(
  account: Account,
  signInResult: NonNullable<AuthorizationResult['sign_in_result']>,
): MwaSignInResult {
  return {
    account,
    signature: stringToUint8Array(signInResult.signature),
    signedMessage: stringToUint8Array(signInResult.signed_message),
  }
}

/**
 * Authorizes an MWA session without double-prompting when the user declines.
 *
 * `@wallet-ui/react-native-kit` 4.4.1 catches `ERROR_AUTHORIZATION_FAILED` (-1) unconditionally and
 * immediately invokes `wallet.authorize` a second time — even when no `auth_token` was sent —
 * causing a single tap on "Decline" to open a second authorization prompt.
 *
 * Here:
 * - Fresh authorize (`authToken` absent): calls `wallet.authorize` exactly ONCE. A decline (-1)
 *   returns immediately to MintLens.
 * - Cached `authToken` present (non-SIWS): calls `wallet.authorize` with `auth_token`, and only
 *   retries once without `auth_token` if the cached token was rejected so a stale token can
 *   re-authorize cleanly. A decline on that prompt returns immediately.
 */
export async function authorizeMwaSession({
  authToken,
  chain,
  identity,
  persist,
  selectedAccount,
  wallet,
}: {
  authToken: string | undefined
  chain: Chain
  identity: AppIdentity
  persist: (auth: WalletAuthorization | null) => Promise<void>
  selectedAccount: Account | undefined
  wallet: MwaAuthorizeWallet
}): Promise<Account> {
  const hasStoredToken = typeof authToken === 'string' && authToken.length > 0
  try {
    const result = await wallet.authorize({
      ...(hasStoredToken ? { auth_token: authToken } : {}),
      chain,
      identity,
    })
    const next = buildWalletAuthorization(result, selectedAccount)
    await persist(next)
    return next.selectedAccount
  } catch (error) {
    if (hasStoredToken && isAuthorizationFailedError(error)) {
      const result = await wallet.authorize({ chain, identity })
      const next = buildWalletAuthorization(result, selectedAccount)
      await persist(next)
      return next.selectedAccount
    }
    throw error
  }
}

/**
 * Authorizes and runs native Sign In With Solana in a single MWA prompt.
 * Never retries `ERROR_AUTHORIZATION_FAILED` (-1), because SIWS is always interactive and -1
 * means the user explicitly declined in the wallet.
 */
export async function authorizeMwaWithSignIn({
  authToken,
  chain,
  identity,
  persist,
  selectedAccount,
  signInPayload,
  wallet,
}: {
  authToken: string | undefined
  chain: Chain
  identity: AppIdentity
  persist: (auth: WalletAuthorization | null) => Promise<void>
  selectedAccount: Account | undefined
  signInPayload: SignInPayload
  wallet: MwaAuthorizeWallet
}): Promise<MwaSignInResult> {
  const hasStoredToken = typeof authToken === 'string' && authToken.length > 0
  const result = await wallet.authorize({
    ...(hasStoredToken ? { auth_token: authToken } : {}),
    chain,
    identity,
    sign_in_payload: signInPayload,
  })
  const next = buildWalletAuthorization(result, selectedAccount)
  await persist(next)
  if (!result.sign_in_result) {
    throw new Error('Sign in result not retrieved.')
  }
  return convertSignIn(next.selectedAccount, result.sign_in_result)
}
