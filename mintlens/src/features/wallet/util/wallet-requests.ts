import type { useMobileWallet } from '@wallet-ui/react-native-kit'

import { isCancelWithoutAnswer, WalletPausedError } from '@/lib/errors'

import { keepAliveWhile, watchFreeze } from '../../../../modules/wallet-keepalive'

type MobileWallet = ReturnType<typeof useMobileWallet>

/**
 * A cancel whose request saw MintLens' process stand still this long was most likely Android freezing MintLens, not
 * the user backing out. A running app stalls for well under a second; HyperOS froze MintLens for as long as the wallet
 * stayed open.
 */
const FREEZE_MS = 2_000

/**
 * Only for builds without the native freeze watch: a cancel after the wallet was open this long may be a freeze.
 * HyperOS froze MintLens about five seconds after the wallet opened; approvals within three seconds always worked.
 */
const PAUSE_SUSPECT_MS = 4_000

/** The wallet functions that open the wallet. Everything else on the wallet object stays on the phone. */
type WalletMethod =
  | 'connect'
  | 'connectAnd'
  | 'signIn'
  | 'signMessages'
  | 'signMessage'
  | 'signTransactions'
  | 'signTransaction'
  | 'signAndSendTransactions'
  | 'signAndSendTransaction'
  | 'sendTransactions'
  | 'sendTransaction'

/** The ones that can send a transaction: a lost answer may then mean it went out. */
const SENDS: ReadonlySet<WalletMethod> = new Set([
  'signAndSendTransactions',
  'signAndSendTransaction',
  'sendTransactions',
  'sendTransaction',
])

/**
 * One wallet round trip. MintLens is kept running while the wallet is open. A cancel that carries no wallet answer and
 * came while MintLens was frozen is reported as a {@link WalletPausedError}, so the screen can say what may have
 * happened; a deliberate Back or dismissal stays the plain cancel it is, however long the wallet was open.
 */
export function walletRequest<T>(method: WalletMethod, request: () => Promise<T>): Promise<T> {
  return keepAliveWhile(async () => {
    const openedAt = Date.now()
    const watch = watchFreeze()
    try {
      return await request()
    } catch (error) {
      if (isCancelWithoutAnswer(error)) {
        const stall = await watch.end()
        const frozen = stall !== null ? stall > FREEZE_MS : Date.now() - openedAt > PAUSE_SUSPECT_MS
        if (frozen) throw new WalletPausedError(error, SENDS.has(method))
      }
      throw error
    } finally {
      void watch.end()
    }
  })
}

function guard<A extends unknown[], R>(
  method: WalletMethod,
  run: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return (...args) => walletRequest(method, () => run(...args))
}

/**
 * The wallet kit's object with every function that opens the wallet wrapped in {@link walletRequest}: the one place
 * where MintLens reaches Mobile Wallet Adapter. The deprecated aliases and the signer call the kit's own unwrapped
 * functions internally, so each is wrapped on its own.
 */
export function guardWallet(wallet: MobileWallet): MobileWallet {
  return {
    ...wallet,
    connect: guard('connect', wallet.connect),
    connectAnd: guard('connectAnd', wallet.connectAnd),
    signIn: guard('signIn', wallet.signIn),
    signMessages: guard('signMessages', wallet.signMessages),
    signMessage: guard('signMessage', wallet.signMessage),
    signTransactions: guard('signTransactions', wallet.signTransactions),
    signTransaction: guard('signTransaction', wallet.signTransaction),
    signAndSendTransactions: guard('signAndSendTransactions', wallet.signAndSendTransactions),
    signAndSendTransaction: guard('signAndSendTransaction', wallet.signAndSendTransaction),
    sendTransactions: guard('sendTransactions', wallet.sendTransactions),
    sendTransaction: guard('sendTransaction', wallet.sendTransaction),
    getTransactionSigner: (address, minContextSlot) => {
      const signer = wallet.getTransactionSigner(address, minContextSlot)
      return {
        ...signer,
        signAndSendTransactions: guard('signAndSendTransactions', signer.signAndSendTransactions),
      }
    },
  }
}
