// node --test scripts/wallet.test.mjs (Node 24). Tests single-prompt MWA decline handling and wallet error taxonomy.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import * as kit from '@solana/kit'
import ts from 'typescript'

function load(path, modules) {
  const source = readFileSync(new URL('../src/' + path + '.ts', import.meta.url), 'utf8')
  const exports = {}
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  runInNewContext(outputText, {
    exports,
    require: (id) => modules[id],
    Date,
    Set,
    Map,
    WeakSet,
    Uint8Array,
    TextEncoder,
    __DEV__: false,
  })
  return exports
}

class MockProtocolError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'SolanaMobileWalletAdapterProtocolError'
    this.code = code
  }
}

function makeHarness() {
  const modules = {
    '@solana/kit': kit,
    '@solana-mobile/mobile-wallet-adapter-protocol': {
      SolanaMobileWalletAdapterProtocolError: MockProtocolError,
      SolanaMobileWalletAdapterProtocolErrorCode: { ERROR_AUTHORIZATION_FAILED: -1 },
    },
    '@wallet-ui/react-native-kit': {
      stringToUint8Array: (s) => new TextEncoder().encode(s),
    },
    '@/lib/api/client': { ApiError: class extends Error {} },
    '@/lib/rpc': { RpcTimeoutError: class extends Error {} },
  }
  const errors = load('lib/errors', modules)
  const auth = load('features/wallet/util/mwa-authorize', modules)
  return { errors, auth }
}

const IDENTITY = { name: 'MintLens', uri: 'https://mintlens-api.mark-wexler.workers.dev', icon: 'icon.png' }
const PUBKEY_B64 = Buffer.from(new Uint8Array(32).fill(5)).toString('base64')

test('fresh MWA authorize stops immediately on the first Decline without opening a second prompt', async () => {
  const { auth } = makeHarness()
  const calls = []
  let persisted = null
  const wallet = {
    async authorize(params) {
      calls.push(params)
      throw new MockProtocolError(-1, 'authorization request failed')
    },
  }

  await assert.rejects(
    auth.authorizeMwaSession({
      authToken: undefined,
      chain: 'solana:mainnet',
      identity: IDENTITY,
      persist: async (next) => {
        persisted = next
      },
      selectedAccount: undefined,
      wallet,
    }),
    (err) => err instanceof MockProtocolError && err.code === -1,
  )

  assert.equal(calls.length, 1, 'fresh authorize must NOT re-prompt after a single Decline')
  assert.equal('auth_token' in calls[0], false)
  assert.equal(persisted, null)
})

test('stale cached auth_token retries once without auth_token and stops if user declines fresh prompt', async () => {
  const { auth } = makeHarness()

  // Case A: stale token rejected (-1), retry without auth_token succeeds.
  const callsOk = []
  let persistedOk = null
  const walletRecover = {
    async authorize(params) {
      callsOk.push(params)
      if (params.auth_token) throw new MockProtocolError(-1, 'authorization request failed')
      return { accounts: [{ address: PUBKEY_B64, label: 'Test' }], auth_token: 'fresh-tok' }
    },
  }
  const acct = await auth.authorizeMwaSession({
    authToken: 'stale-tok',
    chain: 'solana:mainnet',
    identity: IDENTITY,
    persist: async (next) => {
      persistedOk = next
    },
    selectedAccount: undefined,
    wallet: walletRecover,
  })
  assert.equal(callsOk.length, 2)
  assert.equal(callsOk[0].auth_token, 'stale-tok')
  assert.equal('auth_token' in callsOk[1], false)
  assert.equal(persistedOk.authToken, 'fresh-tok')
  assert.ok(acct.address)

  // Case B: stale token rejected (-1), retry without auth_token is declined (-1) -> stops immediately.
  const callsDecline = []
  const walletDecline = {
    async authorize(params) {
      callsDecline.push(params)
      throw new MockProtocolError(-1, 'authorization request failed')
    },
  }
  await assert.rejects(
    auth.authorizeMwaSession({
      authToken: 'stale-tok',
      chain: 'solana:mainnet',
      identity: IDENTITY,
      persist: async () => undefined,
      selectedAccount: undefined,
      wallet: walletDecline,
    }),
    (err) => err instanceof MockProtocolError && err.code === -1,
  )
  assert.equal(
    callsDecline.length,
    2,
    'retries once without stale token, never prompts a second time after user declines',
  )
})

test('SIWS authorize stops immediately on first Decline whether or not an auth_token was cached', async () => {
  const { auth } = makeHarness()
  const payload = { domain: 'mintlens-api.mark-wexler.workers.dev', statement: 'Sign in', nonce: 'abc123' }

  for (const authToken of [undefined, 'existing-tok']) {
    const calls = []
    const wallet = {
      async authorize(params) {
        calls.push(params)
        throw new MockProtocolError(-1, 'authorization request failed')
      },
    }
    await assert.rejects(
      auth.authorizeMwaWithSignIn({
        authToken,
        chain: 'solana:mainnet',
        identity: IDENTITY,
        persist: async () => undefined,
        selectedAccount: undefined,
        signInPayload: payload,
        wallet,
      }),
      (err) => err instanceof MockProtocolError && err.code === -1,
    )
    assert.equal(calls.length, 1, `SIWS must not double-prompt on Decline (authToken=${String(authToken)})`)
  }
})

test('wallet error taxonomy strictly distinguishes wallet decline, system cancel, communication failure, and origin auth error', () => {
  const { errors } = makeHarness()

  // 1. Wallet declined (MWA -1, MWA -3, Seeker declined)
  const declineAuth = new MockProtocolError(-1, 'authorization request failed')
  const declineSign = new MockProtocolError(-3, 'sign request declined')
  const seekerDeclined = Object.assign(new Error('Declined'), { name: 'SeekerConnectError', code: 'request-declined' })
  for (const err of [declineAuth, declineSign, seekerDeclined]) {
    assert.equal(errors.classifyWalletError(err), 'declined')
    assert.equal(errors.isWalletDeclined(err), true)
    assert.equal(errors.isSystemCancel(err), false)
    assert.equal(
      errors.isCancelWithoutAnswer(err),
      false,
      'wallet decline answered MintLens and cannot be an OEM freeze',
    )
    assert.equal(errors.isWalletStop(err), true)
    assert.equal(errors.describeError(err).title, 'Declined in wallet')
  }

  // 2. System cancel (Back key / chooser dismissed / association cancelled)
  const assocCancel = Object.assign(new Error('Local association cancelled by user'), {
    code: 'ERROR_ASSOCIATION_CANCELLED',
  })
  const sessionCancel = new Error('Session not established: Local association cancelled by user')
  const seekerCancel = Object.assign(new Error('Cancelled'), { name: 'SeekerConnectError', code: 'cancelled' })
  for (const err of [assocCancel, sessionCancel, seekerCancel]) {
    assert.equal(errors.classifyWalletError(err), 'cancelled')
    assert.equal(errors.isSystemCancel(err), true)
    assert.equal(errors.isWalletDeclined(err), false)
    assert.equal(errors.isCancelWithoutAnswer(err), true)
    assert.equal(errors.isWalletStop(err), true)
    assert.equal(errors.describeError(err).title, 'Cancelled')
  }

  // 3. Communication failure (timeout, dropped session, OEM freeze)
  const timeoutErr = Object.assign(new Error('Timed out waiting for response'), { code: 'ERROR_SESSION_TIMEOUT' })
  const closedErr = Object.assign(new Error('Session was closed'), { code: 'ERROR_SESSION_CLOSED' })
  const pausedErr = new errors.WalletPausedError(assocCancel, false)
  for (const err of [timeoutErr, closedErr, pausedErr]) {
    assert.equal(errors.classifyWalletError(err), 'communication')
    assert.equal(errors.isWalletCommunicationError(err), true)
    assert.equal(errors.isWalletDeclined(err), false)
    assert.equal(errors.isSystemCancel(err), false)
    assert.equal(errors.isWalletStop(err), true)
  }
  assert.equal(errors.describeError(timeoutErr).title, 'Wallet did not respond')
  assert.equal(errors.describeError(closedErr).title, 'Wallet connection interrupted')
  assert.equal(errors.describeError(pausedErr).title, 'Wallet answer missed')

  // 4. Origin attestation / auth_token failure
  const attestErr = new MockProtocolError(-100, 'origin attestation failed')
  assert.equal(errors.classifyWalletError(attestErr), 'auth_failed')
  assert.equal(errors.describeError(attestErr).title, 'Wallet authorization failed')
})
