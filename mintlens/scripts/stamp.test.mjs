// node --test scripts/stamp.test.mjs (Node 24). Real Memo bytes and codecs, no network or real wallet.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import * as kit from '@solana/kit'
import ts from 'typescript'
import { buildMemoMessage, encodeBase58, encodeWireTransaction, SKR_MINT } from '../../mintlens-api/src/solana.ts'

const key = (byte) => encodeBase58(new Uint8Array(32).fill(byte))
const walletAddress = key(1)
const memo = 'MintLens X-Ray | SKR ' + SKR_MINT + ' | CAUTION 71/100 | 2026-12-13T07:00:43Z'
class ApiError extends Error {
  code = 'stamp_quota'
}

// Compile the actual app modules, replacing native transports and storage at their import boundaries.
function load(path, modules) {
  const source = readFileSync(new URL('../src/' + path + '.ts', import.meta.url), 'utf8')
  const exports = {}
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  runInNewContext(outputText, { exports, require: (id) => modules[id] })
  return exports
}

function setup({ failure, stage = 'sign', selfPay = false, patch = {}, balance = 12000n } = {}) {
  const calls = []
  const records = []
  function call(name) {
    calls.push(name)
    if (stage === name && failure) throw failure
  }
  const api = {
    async stampPrepare(request) {
      assert.equal(Boolean(request.selfPay), selfPay)
      call('prepare')
      const feePayer = selfPay ? walletAddress : key(2)
      const message = buildMemoMessage({ feePayer, signer: walletAddress, memo, recentBlockhash: key(3) })
      const signatures = Array.from({ length: selfPay ? 1 : 2 }, () => new Uint8Array(64))
      const transaction = Buffer.from(encodeWireTransaction(signatures, message)).toString('base64')
      return { feePayer, memo, ticket: 'ticket', transaction, sponsored: !selfPay, cluster: 'devnet', ...patch }
    },
    async stampSubmit({ ticket }) {
      call('submit')
      assert.equal(ticket, 'ticket')
      return { signature: 'receipt', explorerUrl: 'explorer' }
    },
  }
  const modules = {
    '@solana/kit': kit,
    '@/lib/api/client': { api, ApiError },
    '@/lib/storage': { recordStamp: (record) => records.push(record) },
    '@/lib/rpc': { readRpc: (read) => read(), RpcTimeoutError: class extends Error {} },
    '@/lib/theme': {},
  }
  modules['@/lib/errors'] = load('lib/errors', modules)
  const stamp = load('features/wallet/util/execute-stamp', modules)
  const input = {
    selfPay,
    walletAddress,
    cluster: 'devnet',
    xray: { mint: SKR_MINT, token: { symbol: 'SKR' }, risk: { verdict: 'UNKNOWN', score: 0 } },
    client: {
      rpc: {
        getBalance: () => ({ send: async () => ({ value: balance }) }),
        getSlot: () => ({ send: async () => 111n }),
      },
    },
    getWallet: async () => ({
      signTransactions: async (tx) => {
        call('sign')
        return tx
      },
      signAndSendTransactions: async (_tx, minSlot) => {
        call('pay')
        assert.equal(minSlot, 61n)
        return new Uint8Array(64).fill(5)
      },
    }),
  }
  return { ...stamp, input, calls, records }
}

test('sponsorship signs once and records the server Memo', async () => {
  const s = setup()
  const receipt = await s.executeStamp(s.input)
  assert.deepEqual(s.calls, ['prepare', 'sign', 'submit'])
  assert.equal(s.records.length, 1)
  assert.equal(receipt.score, 71)
  assert.equal(receipt.sponsored, true)
})

for (const message of [
  'Unexpected wallet error',
  'Wallet timed out',
  'Cancelled by user',
  'Network mismatch',
  'Request blocked',
]) {
  test('a failed signature stops without self-payment: ' + message, async () => {
    const failure = new Error(message)
    const s = setup({ failure })
    await assert.rejects(s.executeStamp(s.input), (error) => error === failure)
    assert.deepEqual(s.calls, ['prepare', 'sign'])
    assert.equal(s.records.length, 0)
  })
}
for (const stage of ['prepare', 'sign', 'submit']) {
  test('a known refusal at ' + stage + ' requires a new choice', async () => {
    const failure = stage === 'sign' ? new Error('Method not supported') : new ApiError('Daily limit')
    const s = setup({ failure, stage })
    await assert.rejects(s.executeStamp(s.input), s.StampSponsorshipError)
    assert.equal(s.calls.at(-1), stage)
    assert.equal(s.calls.filter((c) => c === 'prepare').length, 1)
    assert.equal(s.records.length, 0)
  })
}
test('no preparation across networks', async () => {
  const s = setup()
  await assert.rejects(s.executeStamp({ ...s.input, cluster: 'mainnet' }), /sponsored network/)
  assert.deepEqual(s.calls, [])
})
test('no signature for a changed network, payer or unavailable relayer', async () => {
  for (const patch of [{ cluster: 'mainnet' }, { feePayer: walletAddress }, { sponsored: false }]) {
    const s = setup({ patch })
    await assert.rejects(s.executeStamp(s.input), /different network|fee payer|relayer/)
    assert.deepEqual(s.calls, ['prepare'])
  }
})
test('explicit payment checks funds before sending', async () => {
  const empty = setup({ selfPay: true, balance: 0n })
  await assert.rejects(empty.executeStamp(empty.input), empty.InsufficientSolError)
  assert.deepEqual(empty.calls, ['prepare'])
  const paid = setup({ selfPay: true })
  assert.equal((await paid.executeStamp(paid.input)).sponsored, false)
  assert.deepEqual(paid.calls, ['prepare', 'pay'])
})
