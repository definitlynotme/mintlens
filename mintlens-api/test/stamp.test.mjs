// Sponsored verdict stamps against the edits real wallets make while signing.
//
// Phantom adds priority-fee instructions to transactions without them, Seed Vault Wallet raises a
// SetComputeUnitPrice below 100,000 micro-lamports, and both may re-compile the message (web3.js
// sorts account keys). The relayer must accept those, and nothing else: it pays the fee.
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { MAX_STAMP_PRIORITY_FEE_LAMPORTS, STAMP_UNIT_LIMIT, STAMP_UNIT_PRICE, resetCashedTickets, stampCluster } from '../src/stamp.ts'
import {
  COMPUTE_BUDGET_PROGRAM,
  MEMO_PROGRAM,
  base64ToBytes,
  compactU16,
  concatBytes,
  decodeBase58,
  decodeComputeBudget,
  decodeWireTransaction,
  encodeSetComputeUnitLimit,
  encodeSetComputeUnitPrice,
  encodeWireTransaction,
  isWritableAccount,
  parseMessage,
  verifyEd25519,
} from '../src/solana.ts'
import { memoryStoreWritesForTests } from '../src/store.ts'
import { handleRequest } from '../src/worker.ts'
import { SKR, b64, makeWallet, mockFetch, resetAll } from './helpers.mjs'

beforeEach(() => {
  resetAll()
  resetCashedTickets()
})

const DEMO = { COINGECKO_API_KEY: 'CG-test-secret-key-do-not-leak', COINGECKO_API_TIER: 'demo', SESSION_SECRET: 'test-secret' }
const SYSTEM_PROGRAM = '11111111111111111111111111111111'
/** decodeBase58 gives 33 bytes for the all-ones System Program address; it is 32 zero bytes. */
const keyBytes = (pubkey) => (pubkey === SYSTEM_PROGRAM ? new Uint8Array(32) : decodeBase58(pubkey))

function call(env, fetchFn, method, path, body) {
  return handleRequest(
    new Request(`https://api.test${path}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }),
    env,
    fetchFn,
  )
}

// ── A small message compiler, the way wallets built on web3.js re-serialize a transaction ──

/** Prepared message → { feePayer, recentBlockhash, instructions: [{ programId, keys: [{ pubkey, isSigner, isWritable }], data }] } */
function decompile(message) {
  const parsed = parseMessage(message)
  const meta = (index) => ({ pubkey: parsed.accountKeys[index], isSigner: index < parsed.numRequiredSignatures, isWritable: isWritableAccount(parsed, index) })
  return {
    feePayer: parsed.accountKeys[0],
    recentBlockhash: parsed.recentBlockhash,
    instructions: parsed.instructions.map((ix) => ({ programId: parsed.accountKeys[ix.programIdIndex], keys: ix.accounts.map(meta), data: ix.data })),
  }
}

/** Legacy (or v0 without lookup tables) compile: fee payer first, signers, writables, then keys sorted as web3.js sorts them. */
function compile(tx, { version = 'legacy', extraKeys = [] } = {}) {
  const metas = new Map()
  const add = (pubkey, isSigner, isWritable) => {
    const prev = metas.get(pubkey)
    metas.set(pubkey, { pubkey, isSigner: isSigner || Boolean(prev?.isSigner), isWritable: isWritable || Boolean(prev?.isWritable) })
  }
  for (const ix of tx.instructions) {
    for (const key of ix.keys) add(key.pubkey, key.isSigner, key.isWritable)
    add(ix.programId, false, false)
  }
  for (const key of extraKeys) add(key.pubkey, key.isSigner, key.isWritable)
  metas.delete(tx.feePayer)
  const rest = [...metas.values()].sort((x, y) => {
    if (x.isSigner !== y.isSigner) return x.isSigner ? -1 : 1
    if (x.isWritable !== y.isWritable) return x.isWritable ? -1 : 1
    return x.pubkey.localeCompare(y.pubkey, 'en', { localeMatcher: 'best fit', usage: 'sort', sensitivity: 'variant', ignorePunctuation: false, numeric: false, caseFirst: 'lower' })
  })
  const keys = [{ pubkey: tx.feePayer, isSigner: true, isWritable: true }, ...rest]
  const numSigners = keys.filter((k) => k.isSigner).length
  const header = new Uint8Array([numSigners, keys.filter((k) => k.isSigner && !k.isWritable).length, keys.filter((k) => !k.isSigner && !k.isWritable).length])
  const index = (pubkey) => keys.findIndex((k) => k.pubkey === pubkey)
  const instructions = tx.instructions.map((ix) =>
    concatBytes(new Uint8Array([index(ix.programId)]), compactU16(ix.keys.length), new Uint8Array(ix.keys.map((k) => index(k.pubkey))), compactU16(ix.data.length), ix.data),
  )
  const body = concatBytes(header, compactU16(keys.length), ...keys.map((k) => keyBytes(k.pubkey)), decodeBase58(tx.recentBlockhash), compactU16(instructions.length), ...instructions)
  return version === 0 ? concatBytes(new Uint8Array([0x80]), body, compactU16(0)) : body
}

const budgetIx = (data) => ({ programId: COMPUTE_BUDGET_PROGRAM, keys: [], data })
const isBudget = (ix) => ix.programId === COMPUTE_BUDGET_PROGRAM

async function setup(envExtra = {}, rpc = {}) {
  const relayer = await makeWallet()
  const wallet = await makeWallet()
  const env = { ...DEMO, STAMP_RELAYER_SECRET_KEY: relayer.secretBase58, ...envExtra }
  const broadcasts = []
  const fetchFn = mockFetch({
    rpc: {
      sendTransaction: (params, req) => {
        broadcasts.push({ params, host: req.host })
        return '5'.repeat(88)
      },
      ...rpc,
    },
  })
  const res = await call(env, fetchFn, 'POST', '/v1/stamp/prepare', { wallet: wallet.address, mint: SKR })
  assert.equal(res.status, 200)
  const stamp = await res.json()
  assert.equal(stamp.sponsored, true)
  const { message } = decodeWireTransaction(base64ToBytes(stamp.transaction))
  /** Signs `edited` (the wallet's version of the message) as the user and submits it. */
  const submit = async (edited, { signer = wallet, signOver = edited, ticket = stamp.ticket } = {}) => {
    const wire = encodeWireTransaction([new Uint8Array(64), await signer.sign(signOver)], edited)
    return call(env, fetchFn, 'POST', '/v1/stamp/submit', { transaction: b64(wire), ticket })
  }
  return { env, fetchFn, relayer, wallet, stamp, message, submit, broadcasts }
}

async function expectBroadcastOf(ctx, res, edited) {
  assert.equal(res.status, 200, await res.clone().text())
  assert.equal(ctx.broadcasts.length, 1)
  const sent = decodeWireTransaction(base64ToBytes(ctx.broadcasts[0].params[0]))
  // The relayer co-signed exactly what the wallet signed, fee edits included.
  assert.deepEqual([...sent.message], [...edited])
  assert.ok(await verifyEd25519(ctx.relayer.publicKey, sent.message, sent.signatures[0]))
  assert.ok(await verifyEd25519(ctx.wallet.publicKey, sent.message, sent.signatures[1]))
}

async function expectRefused(ctx, res, status, code) {
  const body = await res.json()
  assert.equal(res.status, status, JSON.stringify(body))
  assert.equal(body.error?.code ?? body.code, code, JSON.stringify(body))
  assert.equal(ctx.broadcasts.length, 0, 'nothing was broadcast')
}

// ── What the relayer prepares ───────────────────────────────────────────────

test('a sponsored stamp carries a compute limit and a price at the Seed Vault floor, then the memo', async () => {
  const ctx = await setup()
  const parsed = parseMessage(ctx.message)
  assert.deepEqual([parsed.numRequiredSignatures, parsed.numReadonlySigned, parsed.numReadonlyUnsigned], [2, 1, 2])
  assert.deepEqual(parsed.accountKeys, [ctx.relayer.address, ctx.wallet.address, COMPUTE_BUDGET_PROGRAM, MEMO_PROGRAM])
  const programs = parsed.instructions.map((ix) => parsed.accountKeys[ix.programIdIndex])
  assert.deepEqual(programs, [COMPUTE_BUDGET_PROGRAM, COMPUTE_BUDGET_PROGRAM, MEMO_PROGRAM])
  assert.deepEqual(decodeComputeBudget(parsed.instructions[0].data), { kind: 'unitLimit', units: STAMP_UNIT_LIMIT })
  assert.deepEqual(decodeComputeBudget(parsed.instructions[1].data), { kind: 'unitPrice', microLamports: STAMP_UNIT_PRICE })
  assert.ok(STAMP_UNIT_PRICE >= 100_000n, 'at or above the price Seed Vault Wallet rewrites')
  assert.equal(new TextDecoder().decode(parsed.instructions[2].data), ctx.stamp.memo)
  assert.deepEqual(parsed.instructions[2].accounts, [1])
})

test('an unedited stamp still goes through', async () => {
  const ctx = await setup()
  await expectBroadcastOf(ctx, await ctx.submit(ctx.message), ctx.message)
})

test('self-paid stamps stay a bare memo: the wallet sets its own fees', async () => {
  const wallet = await makeWallet()
  const res = await call(DEMO, mockFetch(), 'POST', '/v1/stamp/prepare', { wallet: wallet.address, mint: SKR, selfPay: true })
  const stamp = await res.json()
  assert.equal(stamp.sponsored, false)
  const parsed = parseMessage(decodeWireTransaction(base64ToBytes(stamp.transaction)).message)
  assert.deepEqual(parsed.accountKeys, [wallet.address, MEMO_PROGRAM])
  assert.equal(parsed.instructions.length, 1)
})

// ── Wallet edits that must be accepted ──────────────────────────────────────

test('Phantom-style: the wallet re-compiles with its own limit and price in front', async () => {
  const ctx = await setup()
  const tx = decompile(ctx.message)
  tx.instructions = [budgetIx(encodeSetComputeUnitPrice(375_000)), budgetIx(encodeSetComputeUnitLimit(50_000)), ...tx.instructions.filter((ix) => !isBudget(ix))]
  const edited = compile(tx)
  assert.notDeepEqual([...edited], [...ctx.message])
  await expectBroadcastOf(ctx, await ctx.submit(edited), edited)
})

test('Phantom-style on a bare memo: priority fee added where there was none', async () => {
  const ctx = await setup()
  const tx = decompile(ctx.message)
  // As if the wallet saw no compute budget and added one at Phantom's reported 375,000 micro-lamports.
  tx.instructions = [budgetIx(encodeSetComputeUnitLimit(40_000)), budgetIx(encodeSetComputeUnitPrice(375_000)), ...tx.instructions.filter((ix) => !isBudget(ix))]
  const edited = compile(tx)
  await expectBroadcastOf(ctx, await ctx.submit(edited), edited)
})

test('Seed Vault-style: the price is raised in place, nothing else moves', async () => {
  const ctx = await setup()
  const parsed = parseMessage(ctx.message)
  const edited = new Uint8Array(ctx.message)
  // Overwrite the u64 of SetComputeUnitPrice where it sits in the prepared bytes.
  const priceData = encodeSetComputeUnitPrice(STAMP_UNIT_PRICE)
  const at = Buffer.from(edited).indexOf(Buffer.from(priceData))
  assert.ok(at > 0)
  edited.set(encodeSetComputeUnitPrice(1_000_000), at)
  assert.equal(parseMessage(edited).instructions.length, parsed.instructions.length)
  await expectBroadcastOf(ctx, await ctx.submit(edited), edited)
})

test('a wallet that drops the compute budget, or adds a loaded-data limit, is accepted', async () => {
  const ctx = await setup()
  const tx = decompile(ctx.message)
  tx.instructions = tx.instructions.filter((ix) => !isBudget(ix))
  const bare = compile(tx)
  await expectBroadcastOf(ctx, await ctx.submit(bare), bare)

  const ctx2 = await setup()
  const tx2 = decompile(ctx2.message)
  const loaded = new Uint8Array(5)
  loaded[0] = 4
  new DataView(loaded.buffer).setUint32(1, 64 * 1024, true)
  tx2.instructions = [budgetIx(loaded), ...tx2.instructions]
  const withLoaded = compile(tx2)
  await expectBroadcastOf(ctx2, await ctx2.submit(withLoaded), withLoaded)
})

test('a wallet that turns the stamp into a v0 message without lookup tables is accepted', async () => {
  const ctx = await setup()
  const edited = compile(decompile(ctx.message), { version: 0 })
  await expectBroadcastOf(ctx, await ctx.submit(edited), edited)
})

// ── Edits that must be refused ──────────────────────────────────────────────

test('hostile: an extra instruction (a transfer out of the relayer) is refused', async () => {
  const ctx = await setup()
  const thief = await makeWallet()
  const tx = decompile(ctx.message)
  const transfer = new Uint8Array(12)
  transfer[0] = 2
  new DataView(transfer.buffer).setBigUint64(4, 1_000_000_000n, true)
  tx.instructions.push({
    programId: SYSTEM_PROGRAM,
    keys: [
      { pubkey: ctx.relayer.address, isSigner: true, isWritable: true },
      { pubkey: thief.address, isSigner: false, isWritable: true },
    ],
    data: transfer,
  })
  await expectRefused(ctx, await ctx.submit(compile(tx)), 403, 'stamp_edited')
})

test('hostile: a second memo, a memo the relayer co-signs, or an unused extra account is refused', async () => {
  const ctx = await setup()
  const second = decompile(ctx.message)
  second.instructions.push({ ...second.instructions.at(-1) })
  await expectRefused(ctx, await ctx.submit(compile(second)), 403, 'stamp_edited')

  const cosigned = decompile(ctx.message)
  const memoIx = cosigned.instructions.at(-1)
  memoIx.keys = [...memoIx.keys, { pubkey: ctx.relayer.address, isSigner: true, isWritable: false }]
  await expectRefused(ctx, await ctx.submit(compile(cosigned)), 403, 'stamp_edited')

  const stranger = await makeWallet()
  const extra = compile(decompile(ctx.message), { extraKeys: [{ pubkey: stranger.address, isSigner: false, isWritable: true }] })
  await expectRefused(ctx, await ctx.submit(extra), 403, 'stamp_edited')
})

test('hostile: a changed memo, blockhash or user is refused as not the prepared stamp', async () => {
  const ctx = await setup()
  const memo = decompile(ctx.message)
  memo.instructions.at(-1).data = new TextEncoder().encode(ctx.stamp.memo.replace('LOW RISK', 'HIGH RISK'))
  await expectRefused(ctx, await ctx.submit(compile(memo)), 403, 'ticket_mismatch')

  const blockhash = decompile(ctx.message)
  blockhash.recentBlockhash = (await makeWallet()).address
  await expectRefused(ctx, await ctx.submit(compile(blockhash)), 403, 'ticket_mismatch')

  // Someone else's wallet cannot cash in this ticket, even with a valid signature of its own.
  const other = await makeWallet()
  const swapped = decompile(ctx.message)
  for (const ix of swapped.instructions) ix.keys = ix.keys.map((k) => (k.pubkey === ctx.wallet.address ? { ...k, pubkey: other.address } : k))
  await expectRefused(ctx, await ctx.submit(compile(swapped), { signer: other }), 403, 'ticket_mismatch')
})

test('hostile: a different fee payer is refused', async () => {
  const ctx = await setup()
  const tx = decompile(ctx.message)
  tx.feePayer = ctx.wallet.address
  await expectRefused(ctx, await ctx.submit(compile(tx)), 403, 'ticket_mismatch')
})

test('hostile: a huge price, a limit past the cap, or a fee past the cap is refused', async () => {
  const cases = [
    [encodeSetComputeUnitLimit(STAMP_UNIT_LIMIT), encodeSetComputeUnitPrice(2n ** 64n - 1n)],
    [encodeSetComputeUnitLimit(1_400_000), encodeSetComputeUnitPrice(STAMP_UNIT_PRICE)],
    // 200,000 units × 1,000,000 micro-lamports = 200,000 lamports, past the per-stamp cap.
    [encodeSetComputeUnitLimit(200_000), encodeSetComputeUnitPrice(1_000_000)],
    // No limit set: the default 200,000+ units count in the fee, and this price takes it past the fee cap.
    [encodeSetComputeUnitPrice(1_000_000)],
  ]
  assert.ok(MAX_STAMP_PRIORITY_FEE_LAMPORTS < 200_000n)
  for (const budget of cases) {
    const ctx = await setup()
    const tx = decompile(ctx.message)
    tx.instructions = [...budget.map(budgetIx), ...tx.instructions.filter((ix) => !isBudget(ix))]
    await expectRefused(ctx, await ctx.submit(compile(tx)), 403, 'stamp_edited')
  }
})

test('hostile: a repeated or unknown compute instruction (heap frame) is refused', async () => {
  const ctx = await setup()
  const repeated = decompile(ctx.message)
  repeated.instructions = [budgetIx(encodeSetComputeUnitPrice(100_000)), ...repeated.instructions]
  await expectRefused(ctx, await ctx.submit(compile(repeated)), 403, 'stamp_edited')

  const heap = decompile(ctx.message)
  const frame = new Uint8Array(5)
  frame[0] = 1
  new DataView(frame.buffer).setUint32(1, 256 * 1024, true)
  heap.instructions = [budgetIx(frame), ...heap.instructions]
  await expectRefused(ctx, await ctx.submit(compile(heap)), 403, 'stamp_edited')
})

test('hostile: a fee edit the user did not sign is refused', async () => {
  const ctx = await setup()
  const tx = decompile(ctx.message)
  tx.instructions = [budgetIx(encodeSetComputeUnitLimit(50_000)), budgetIx(encodeSetComputeUnitPrice(500_000)), ...tx.instructions.filter((ix) => !isBudget(ix))]
  // The user signed the prepared message; someone swapped in different fees afterwards.
  await expectRefused(ctx, await ctx.submit(compile(tx), { signOver: ctx.message }), 401, 'bad_signature')
})

test('hostile: garbage, trailing bytes and lookup tables are bad transactions', async () => {
  const ctx = await setup()
  await expectRefused(ctx, await call(ctx.env, ctx.fetchFn, 'POST', '/v1/stamp/submit', { transaction: b64(new Uint8Array([2, 9, 9])), ticket: ctx.stamp.ticket }), 400, 'bad_transaction')
  await expectRefused(ctx, await ctx.submit(concatBytes(ctx.message, new Uint8Array([0]))), 400, 'bad_transaction')
  const v0 = compile(decompile(ctx.message), { version: 0 })
  const withLookup = concatBytes(v0.slice(0, -1), compactU16(1), decodeBase58((await makeWallet()).address), compactU16(0), compactU16(0))
  await expectRefused(ctx, await ctx.submit(withLookup), 400, 'bad_transaction')
})

// ── The stamp cluster is server config ──────────────────────────────────────

test('STAMP_CLUSTER: devnet unless set to mainnet', () => {
  assert.equal(stampCluster({}), 'devnet')
  assert.equal(stampCluster({ STAMP_CLUSTER: 'devnet' }), 'devnet')
  assert.equal(stampCluster({ STAMP_CLUSTER: ' Mainnet ' }), 'mainnet')
  assert.equal(stampCluster({ STAMP_CLUSTER: 'testnet' }), 'devnet')
})

test('STAMP_CLUSTER=mainnet: stamps are prepared, sponsored and sent on mainnet; devnet ones are self-paid', async () => {
  const ctx = await setup({ STAMP_CLUSTER: 'mainnet' })
  assert.equal(ctx.stamp.cluster, 'mainnet')
  const mainnetHosts = new Set(['solana-rpc.publicnode.com', 'api.mainnet-beta.solana.com'])
  const balance = ctx.fetchFn.calls.find((c) => c.rpcMethod === 'getBalance')
  assert.ok(mainnetHosts.has(balance.host), balance.host)
  const res = await ctx.submit(ctx.message)
  await expectBroadcastOf(ctx, res.clone(), ctx.message)
  const body = await res.json()
  assert.equal(body.cluster, 'mainnet')
  assert.ok(!body.explorerUrl.includes('devnet'))
  assert.ok(mainnetHosts.has(ctx.broadcasts[0].host), ctx.broadcasts[0].host)

  const devnet = await (await call(ctx.env, ctx.fetchFn, 'POST', '/v1/stamp/prepare', { wallet: ctx.wallet.address, mint: SKR, cluster: 'devnet' })).json()
  assert.equal(devnet.cluster, 'devnet')
  assert.equal(devnet.sponsored, false)
})

test('a ticket from the other cluster does not verify', async () => {
  const ctx = await setup()
  const env = { ...ctx.env, STAMP_CLUSTER: 'mainnet' }
  const wire = encodeWireTransaction([new Uint8Array(64), await ctx.wallet.sign(ctx.message)], ctx.message)
  const res = await call(env, ctx.fetchFn, 'POST', '/v1/stamp/submit', { transaction: b64(wire), ticket: ctx.stamp.ticket })
  await expectRefused(ctx, res, 403, 'ticket_mismatch')
})

// ── Review fixes: one ticket one broadcast, quota before broadcast, price-only budgets, BOM ──

const withBudget = (message, budget) => {
  const tx = decompile(message)
  tx.instructions = [...budget.map(budgetIx), ...tx.instructions.filter((ix) => !isBudget(ix))]
  return compile(tx)
}

test('one ticket, one broadcast: fee variants submitted at once get stamp_used, nothing more is sent', async () => {
  const ctx = await setup()
  const variants = [150_000, 200_000, 250_000, 300_000, 350_000].map((price) => withBudget(ctx.message, [encodeSetComputeUnitLimit(STAMP_UNIT_LIMIT), encodeSetComputeUnitPrice(price)]))
  const responses = await Promise.all(variants.map((edited) => ctx.submit(edited)))
  const statuses = responses.map((res) => res.status).sort()
  assert.deepEqual(statuses, [200, 409, 409, 409, 409])
  for (const res of responses.filter((r) => r.status === 409)) { const body = await res.json(); assert.equal(body.error?.code ?? body.code, 'stamp_used') }
  assert.equal(ctx.broadcasts.length, 1)
  // A later variant is still refused.
  const late = await ctx.submit(withBudget(ctx.message, [encodeSetComputeUnitPrice(120_000)]))
  assert.equal(late.status, 409)
  assert.equal(ctx.broadcasts.length, 1)
})

test('the same signed stamp sent again is a retry: same answer, one broadcast, one quota slot', async () => {
  const ctx = await setup()
  const [first, again] = await Promise.all([ctx.submit(ctx.message), ctx.submit(ctx.message)])
  assert.equal(first.status, 200)
  assert.equal(again.status, 200)
  assert.deepEqual(await first.json(), await again.json())
  const third = await ctx.submit(ctx.message)
  assert.equal(third.status, 200)
  assert.equal(ctx.broadcasts.length, 1)
})

test('a failed send can be retried with the same message, but not with another fee variant', async () => {
  let fail = true
  const ctx = await setup({}, {
    sendTransaction: () => {
      if (fail) throw new Error('Transaction simulation failed: node is behind')
      return '6'.repeat(88)
    },
  })
  const first = await ctx.submit(ctx.message)
  assert.notEqual(first.status, 200)
  const variant = await ctx.submit(withBudget(ctx.message, [encodeSetComputeUnitPrice(150_000)]))
  assert.equal(variant.status, 409)
  fail = false
  const retry = await ctx.submit(ctx.message)
  assert.equal(retry.status, 200, await retry.clone().text())
})

test('the daily cap is taken before broadcasting: concurrent submits cannot all pass it', async () => {
  const relayer = await makeWallet()
  const env = { ...DEMO, STAMP_RELAYER_SECRET_KEY: relayer.secretBase58, STAMP_GLOBAL_DAILY_CAP: '2' }
  let broadcasts = 0
  const fetchFn = mockFetch({ rpc: { sendTransaction: () => (broadcasts++, '5'.repeat(88)) } })
  const users = await Promise.all([makeWallet(), makeWallet(), makeWallet(), makeWallet()])
  const prepared = []
  for (const user of users) {
    const res = await call(env, fetchFn, 'POST', '/v1/stamp/prepare', { wallet: user.address, mint: SKR })
    const stamp = await res.json()
    assert.equal(stamp.sponsored, true)
    prepared.push({ user, stamp, message: decodeWireTransaction(base64ToBytes(stamp.transaction)).message })
  }
  const responses = await Promise.all(
    prepared.map(async ({ user, stamp, message }) => {
      const wire = encodeWireTransaction([new Uint8Array(64), await user.sign(message)], message)
      return call(env, fetchFn, 'POST', '/v1/stamp/submit', { transaction: b64(wire), ticket: stamp.ticket })
    }),
  )
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 200, 429, 429])
  assert.equal(broadcasts, 2)
})

test('a price-only compute budget is accepted (the runtime default limit counts only in the fee)', async () => {
  for (const price of [0, 100_000, 400_000]) {
    const ctx = await setup()
    const edited = withBudget(ctx.message, [encodeSetComputeUnitPrice(price)])
    await expectBroadcastOf(ctx, await ctx.submit(edited), edited)
  }
})

test('hostile: a memo with a leading byte-order mark is not the prepared memo', async () => {
  const ctx = await setup()
  const tx = decompile(ctx.message)
  tx.instructions = tx.instructions.map((ix) => (ix.programId === MEMO_PROGRAM ? { ...ix, data: concatBytes(new Uint8Array([0xef, 0xbb, 0xbf]), ix.data) } : ix))
  await expectRefused(ctx, await ctx.submit(compile(tx)), 403, 'ticket_mismatch')
})

test('a retry after a failed send reuses the slot its ticket already holds (F1)', async () => {
  let fail = true
  const ctx = await setup({}, {
    sendTransaction: () => {
      if (fail) throw new Error('Transaction simulation failed: node is behind')
      return '6'.repeat(88)
    },
  })
  const writes = memoryStoreWritesForTests()
  assert.notEqual((await ctx.submit(ctx.message)).status, 200)
  assert.notEqual((await ctx.submit(ctx.message)).status, 200)
  fail = false
  assert.equal((await ctx.submit(ctx.message)).status, 200)
  assert.equal(memoryStoreWritesForTests() - writes, 1, 'one quota slot for one ticket')
})
