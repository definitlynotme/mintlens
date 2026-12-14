// node --test scripts/swap.test.mjs (Node 24). Real Solana v0 wire codecs & Jupiter swap fixture, no network or wallet.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import * as kit from '@solana/kit'
import ts from 'typescript'

const JUP_QUOTE = JSON.parse(
  readFileSync(new URL('../../mintlens-api/test/fixtures/jup_quote.json', import.meta.url), 'utf8'),
)
const JUP_SWAP = JSON.parse(
  readFileSync(new URL('../../mintlens-api/test/fixtures/jup_swap.json', import.meta.url), 'utf8'),
)
const JUP_REQ = JSON.parse(
  readFileSync(new URL('../../mintlens-api/test/fixtures/jup_swap_req.json', import.meta.url), 'utf8'),
)

const WALLET = JUP_REQ.userPublicKey
const WSOL = JUP_QUOTE.inputMint
const SKR = JUP_QUOTE.outputMint
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const LOOKALIKE_SKR = '2Q1vCw4hD1x5Q1y3z7N8b9C2d3E4f5G6h7J8k9Qpeyo2'

function load(path, modules) {
  const source = readFileSync(new URL('../src/' + path + '.ts', import.meta.url), 'utf8')
  const exports = {}
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  runInNewContext(outputText, { exports, require: (id) => modules[id], Date, BigInt, Uint8Array, DataView, Set, Map })
  return exports
}

function makeHarness({ swapTx = JUP_SWAP.swapTransaction } = {}) {
  const calls = []
  const api = {
    async swapBuild(req) {
      calls.push({ stage: 'build', req })
      return { transaction: swapTx, lastValidBlockHeight: 456662111 }
    },
  }
  const modules = {
    '@solana/kit': kit,
    '@/lib/api/client': { api, ApiError: class extends Error {} },
    '@/lib/config': { WSOL_MINT: WSOL },
    '@/lib/rpc': { readRpc: (read) => read(), RpcTimeoutError: class extends Error {} },
    '@/lib/theme': {},
  }
  modules['@/lib/format'] = load('lib/format', modules)
  modules['@/lib/errors'] = load('lib/errors', modules)
  const quoteState = load('features/swap/quote-state', modules)
  const swap = load('features/wallet/util/execute-swap', modules)
  const client = { rpc: { getSlot: () => ({ send: async () => 200n }) } }
  const getWallet = async () => ({
    signAndSendTransactions: async (tx, minSlot) => {
      calls.push({ stage: 'sign', tx, minSlot })
      return new Uint8Array(64).fill(7)
    },
  })
  return { ...swap, ...quoteState, calls, client, getWallet }
}

function makeQuote(overrides = {}) {
  const futureExpiry = Math.floor(Date.now() / 1000) + 180
  return {
    inputMint: WSOL,
    outputMint: SKR,
    inAmount: JUP_QUOTE.inAmount,
    outAmount: JUP_QUOTE.outAmount,
    minOutAmount: JUP_QUOTE.otherAmountThreshold,
    inUsd: 6.1,
    outUsd: 6.09,
    route: ['Meteora DLMM'],
    guard: {
      verdict: 'SAFE',
      score: 85,
      priceImpactPct: 0.4,
      liquiditySharePct: 0.01,
      slippageBps: JUP_QUOTE.slippageBps,
      warnings: [],
      requiresOverride: false,
      blocked: false,
      blockReason: null,
    },
    quote: { ...JUP_QUOTE, _mintlens: { expiry: futureExpiry, tag: 'sig' } },
    ...overrides,
  }
}

/** Decodes the real Jupiter v0 fixture, applies a mutator to its compiled message, and re-encodes to base64 wire bytes. */
function mutateFixture(mutate) {
  const tx = kit.getTransactionDecoder().decode(kit.getBase64Encoder().encode(JUP_SWAP.swapTransaction))
  const msg = kit.getCompiledTransactionMessageDecoder().decode(tx.messageBytes)
  const cloned = {
    ...msg,
    header: { ...msg.header },
    staticAccounts: [...msg.staticAccounts],
    instructions: msg.instructions.map((ix) => ({
      ...ix,
      accountIndices: ix.accountIndices ? [...ix.accountIndices] : undefined,
      data: ix.data ? new Uint8Array(ix.data) : undefined,
    })),
  }
  mutate(cloned)
  const messageBytes = kit.getCompiledTransactionMessageEncoder().encode(cloned)
  const sigCount = cloned.header.numSignerAccounts
  const signatures = {}
  for (let i = 0; i < sigCount; i += 1) signatures[cloned.staticAccounts[i]] = null
  const rebuilt = kit.getTransactionEncoder().encode({ messageBytes, signatures })
  return kit.getBase64Decoder().decode(rebuilt)
}

test('pre-sign verification passes on the real recorded Jupiter v0 swap transaction', async () => {
  const h = makeHarness()
  const quote = makeQuote()
  const verified = await h.verifySwapTransaction({
    quote,
    transactionBase64: JUP_SWAP.swapTransaction,
    walletAddress: WALLET,
  })
  assert.ok(verified.messageBytes.length > 100)

  const sent = await h.executeSwap({
    client: h.client,
    getWallet: h.getWallet,
    override: false,
    quote,
    walletAddress: WALLET,
  })
  assert.equal(h.calls.map((c) => c.stage).join(','), 'build,sign')
  assert.ok(sent.signature.length > 40)
})

test('pre-sign verification refuses blocked and expired quotes before building or signing', async () => {
  const h = makeHarness()
  const blockedQuote = makeQuote({ guard: { ...makeQuote().guard, blocked: true, blockReason: 'extreme_impact' } })
  await assert.rejects(
    h.executeSwap({
      client: h.client,
      getWallet: h.getWallet,
      override: true,
      quote: blockedQuote,
      walletAddress: WALLET,
    }),
    h.SwapVerificationError,
  )
  assert.equal(h.calls.length, 0, 'blocked buy never calls swapBuild or wallet')

  const expiredQuote = makeQuote({
    quote: { ...JUP_QUOTE, _mintlens: { expiry: Math.floor(Date.now() / 1000) - 30, tag: 'sig' } },
  })
  await assert.rejects(
    h.verifySwapTransaction({
      quote: expiredQuote,
      transactionBase64: JUP_SWAP.swapTransaction,
      walletAddress: WALLET,
    }),
    /expired/,
  )
})

test('pre-sign verification rejects wrong wallet fee payer and unexpected extra signers', async () => {
  const h = makeHarness()
  const quote = makeQuote()
  const wrongWallet = kit.getBase58Decoder().decode(new Uint8Array(32).fill(9))
  await assert.rejects(
    h.verifySwapTransaction({ quote, transactionBase64: JUP_SWAP.swapTransaction, walletAddress: wrongWallet }),
    /fee payer/,
  )

  const extraSignerTx = mutateFixture((msg) => {
    msg.header.numSignerAccounts = 2
  })
  await assert.rejects(
    h.verifySwapTransaction({ quote, transactionBase64: extraSignerTx, walletAddress: WALLET }),
    /extra signers/,
  )
})

test('pre-sign verification catches lookalike target-asset substitution before signing', async () => {
  const h = makeHarness()
  // User thinks they are buying LOOKALIKE_SKR (or vice versa), while transaction ATAs point to a different mint.
  const swappedTarget = makeQuote({ outputMint: LOOKALIKE_SKR })
  await assert.rejects(
    h.verifySwapTransaction({
      quote: swappedTarget,
      transactionBase64: JUP_SWAP.swapTransaction,
      walletAddress: WALLET,
    }),
    /expected input and output tokens/,
  )
})

test('pre-sign verification rejects disallowed programs before signing', async () => {
  const h = makeHarness()
  const evilProgram = kit.getBase58Decoder().decode(new Uint8Array(32).fill(42))
  const evilTx = mutateFixture((msg) => {
    const idx = msg.staticAccounts.length
    msg.staticAccounts.push(kit.address(evilProgram))
    msg.instructions.push({ programAddressIndex: idx, accountIndices: [0], data: new Uint8Array([1, 2, 3]) })
  })
  await assert.rejects(
    h.verifySwapTransaction({ quote: makeQuote(), transactionBase64: evilTx, walletAddress: WALLET }),
    /unexpected program/,
  )
})

test('pre-sign verification rejects inflated SOL transfers, diverted CloseAccount rent, and altered Jupiter params', async () => {
  const h = makeHarness()
  const quote = makeQuote()

  // Inflate SystemProgram.Transfer lamports beyond quoted inAmount
  const inflatedSol = mutateFixture((msg) => {
    const sysIx = msg.instructions[2]
    const view = new DataView(sysIx.data.buffer, sysIx.data.byteOffset, sysIx.data.byteLength)
    view.setBigUint64(4, BigInt(quote.inAmount) + 50_000_000n, true)
  })
  await assert.rejects(
    h.verifySwapTransaction({ quote, transactionBase64: inflatedSol, walletAddress: WALLET }),
    /more SOL than the quoted amount/,
  )

  // Divert CloseAccount destination away from user wallet
  const stolenRent = mutateFixture((msg) => {
    const closeIx = msg.instructions[6]
    closeIx.accountIndices[1] = 2 // not staticAccounts[0]
  })
  await assert.rejects(
    h.verifySwapTransaction({ quote, transactionBase64: stolenRent, walletAddress: WALLET }),
    /rent to another address/,
  )

  // Tamper Jupiter instruction input amount
  const badInAmount = mutateFixture((msg) => {
    const jupIx = msg.instructions[5]
    const view = new DataView(jupIx.data.buffer, jupIx.data.byteOffset, jupIx.data.byteLength)
    view.setBigUint64(jupIx.data.length - 19, BigInt(quote.inAmount) + 1n, true)
  })
  await assert.rejects(
    h.verifySwapTransaction({ quote, transactionBase64: badInAmount, walletAddress: WALLET }),
    /input amount does not match/,
  )

  // Tamper Jupiter slippage above guard limit
  const badSlippage = mutateFixture((msg) => {
    const jupIx = msg.instructions[5]
    const view = new DataView(jupIx.data.buffer, jupIx.data.byteOffset, jupIx.data.byteLength)
    view.setUint16(jupIx.data.length - 3, quote.guard.slippageBps + 500, true)
  })
  await assert.rejects(
    h.verifySwapTransaction({ quote, transactionBase64: badSlippage, walletAddress: WALLET }),
    /slippage exceeds/,
  )

  // Sneak a hidden platform fee into Jupiter instruction
  const hiddenFee = mutateFixture((msg) => {
    const jupIx = msg.instructions[5]
    jupIx.data[jupIx.data.length - 1] = 50
  })
  await assert.rejects(
    h.verifySwapTransaction({ quote, transactionBase64: hiddenFee, walletAddress: WALLET }),
    /platform fee/,
  )

  // Verify executeSwap never calls wallet when built transaction fails pre-sign verification
  const badHarness = makeHarness({ swapTx: hiddenFee })
  await assert.rejects(
    badHarness.executeSwap({
      client: badHarness.client,
      getWallet: badHarness.getWallet,
      override: false,
      quote,
      walletAddress: WALLET,
    }),
    badHarness.SwapVerificationError,
  )
  assert.deepEqual(
    badHarness.calls.map((c) => c.stage),
    ['build'],
    'wallet signAndSendTransactions is never called on verification failure',
  )
})

test('quote state: rapid 1 SOL -> 0.05 SOL switch, slow out-of-order responses, and expiry immediately invalidate stale quotes', async () => {
  const h = makeHarness()
  const now = Date.now()
  const quote1Sol = makeQuote({
    inAmount: '1000000000',
    outAmount: '6854950000',
    minOutAmount: '6786400000',
  })
  const quote005Sol = makeQuote({
    inAmount: '50000000',
    outAmount: '343120000',
    minOutAmount: '339690000',
  })

  // Stable at 1 SOL: active quote matches.
  const intent1 = { mint: SKR, side: 'buy', inputMint: WSOL, outputMint: SKR, baseAmount: '1000000000' }
  const stable = h.resolveActiveQuote({ quote: quote1Sol, intent: intent1, settledBaseAmount: '1000000000', now })
  assert.equal(stable.staleReason, 'none')
  assert.equal(stable.active.inAmount, '1000000000')

  // Frame 0 when user switches from 1 SOL -> 0.05 SOL (before debounce settles): old 1 SOL quote is immediately cleared.
  const intent005 = { mint: SKR, side: 'buy', inputMint: WSOL, outputMint: SKR, baseAmount: '50000000' }
  const duringDebounce = h.resolveActiveQuote({
    quote: quote1Sol,
    intent: intent005,
    settledBaseAmount: '1000000000',
    now,
  })
  assert.equal(duringDebounce.active, null)
  assert.equal(duringDebounce.staleReason, 'updating')

  // Slow out-of-order response for 1 SOL arriving after settledBaseAmount moved to 0.05 SOL is rejected as mismatch.
  const slowStale = h.resolveActiveQuote({
    quote: quote1Sol,
    intent: intent005,
    settledBaseAmount: '50000000',
    now,
  })
  assert.equal(slowStale.active, null)
  assert.equal(slowStale.staleReason, 'mismatch')

  // Matching fresh 0.05 SOL quote becomes active.
  const fresh = h.resolveActiveQuote({
    quote: quote005Sol,
    intent: intent005,
    settledBaseAmount: '50000000',
    now,
  })
  assert.equal(fresh.staleReason, 'none')
  assert.equal(fresh.active.outAmount, '343120000')

  // Expired quote is rejected immediately and never reaches swapBuild.
  const expired = makeQuote({
    inAmount: '50000000',
    quote: { ...JUP_QUOTE, _mintlens: { expiry: Math.floor(now / 1000) - 5, tag: 'sig' } },
  })
  assert.equal(
    h.resolveActiveQuote({ quote: expired, intent: intent005, settledBaseAmount: '50000000', now }).staleReason,
    'expired',
  )
  assert.equal(h.validateSwapBeforeBuild({ quote: expired, intent: intent005, confirmed: null, now }).reason, 'expired')

  // executeSwap also enforces expectedIntent and expiry BEFORE calling api.swapBuild.
  await assert.rejects(
    h.executeSwap({
      client: h.client,
      expectedIntent: { inputMint: WSOL, outputMint: SKR, inAmount: '50000000' },
      getWallet: h.getWallet,
      override: false,
      quote: quote1Sol,
      walletAddress: WALLET,
    }),
    /no longer matches/,
  )
  await assert.rejects(
    h.executeSwap({
      client: h.client,
      expectedIntent: { inputMint: WSOL, outputMint: SKR, inAmount: '50000000' },
      getWallet: h.getWallet,
      now,
      override: false,
      quote: expired,
      walletAddress: WALLET,
    }),
    /expired/,
  )
  assert.equal(h.calls.length, 0, 'mismatched or expired quote never calls swapBuild or MWA')
})

test('quote state: confirmation binds pair, amount, and risk terms and revokes on 20s auto-refresh deterioration', () => {
  const h = makeHarness()
  const intent = { mint: SKR, side: 'buy', inputMint: WSOL, outputMint: SKR, baseAmount: '50000000' }
  const riskyQuote = makeQuote({
    inAmount: '50000000',
    outAmount: '343120000',
    minOutAmount: '339690000',
    guard: {
      ...makeQuote().guard,
      verdict: 'CAUTION',
      requiresOverride: true,
      exitUnverified: true,
      warnings: ['Immediate exit quote could not be verified right now — retry the quote or confirm before buying.'],
    },
    exitQuote: {
      status: 'unavailable',
      outputMint: WSOL,
      outAmount: null,
      outUsd: null,
      priceImpactPct: null,
      roundTripLossPct: null,
      route: [],
      summary: 'Timed out.',
    },
  })
  const confirmed = h.createConfirmation(intent, riskyQuote)
  assert.equal(h.isConfirmationValid(confirmed, intent, riskyQuote), true)
  assert.equal(h.validateSwapBeforeBuild({ quote: riskyQuote, intent, confirmed }).ok, true)

  // 20s auto-refresh with identical risk terms and tiny 0.2% output tick stays confirmed.
  const mildRefresh = { ...riskyQuote, minOutAmount: '339000000' }
  assert.equal(h.isConfirmationValid(confirmed, intent, mildRefresh), true)

  // 20s auto-refresh with >1% worse minOutAmount revokes confirmation.
  const worseOutput = { ...riskyQuote, minOutAmount: '330000000' }
  assert.equal(h.isConfirmationValid(confirmed, intent, worseOutput), false)
  assert.equal(h.validateSwapBeforeBuild({ quote: worseOutput, intent, confirmed }).reason, 'override_required')

  // 20s auto-refresh with added warning or valuation conflict revokes confirmation.
  const newWarning = {
    ...riskyQuote,
    guard: { ...riskyQuote.guard, warnings: [...riskyQuote.guard.warnings, 'Price impact 18%'] },
  }
  assert.equal(h.isConfirmationValid(confirmed, intent, newWarning), false)

  // Changing amount or currency invalidates prior confirmation.
  const otherAmount = { ...intent, baseAmount: '100000000' }
  assert.equal(h.isConfirmationValid(confirmed, otherAmount, { ...riskyQuote, inAmount: '100000000' }), false)
  const otherCurrency = { ...intent, inputMint: USDC }
  assert.equal(h.isConfirmationValid(confirmed, otherCurrency, { ...riskyQuote, inputMint: USDC }), false)
})

test('planListedSwitch: preserves pay currency and 0.05 SOL amount on buy, clears amount when payment unit cannot carry over', () => {
  const h = makeHarness()

  // Unlisted SKR buy at 0.05 SOL -> switch to listed SKR: keeps SOL and 0.05 without resetting to 0.1 SOL.
  const buySol = h.planListedSwitch({
    currentSide: 'buy',
    currentMajorMint: WSOL,
    currentAmount: '0.05',
    targetMint: SKR,
    fallbackMajorMint: WSOL,
  })
  assert.equal(buySol.clearedBecauseIncompatible, false)
  assert.deepEqual({ ...buySol.params }, { mint: SKR, side: 'buy', out: WSOL, amount: '0.05', preserveAmount: '1' })

  // Unlisted SKR buy paying with SKR -> switching to listed SKR cannot pay SKR for SKR: clears amount, never defaults to 0.1 SOL.
  const buyWithSkr = h.planListedSwitch({
    currentSide: 'buy',
    currentMajorMint: SKR,
    currentAmount: '500',
    targetMint: SKR,
    fallbackMajorMint: WSOL,
  })
  assert.equal(buyWithSkr.clearedBecauseIncompatible, true)
  assert.deepEqual({ ...buyWithSkr.params }, { mint: SKR, side: 'buy', out: WSOL, amount: '', preserveAmount: '1' })

  // Sell unlisted SKR for USDC -> switching to listed SKR clears old token unit amount and keeps receive currency USDC.
  const sellSide = h.planListedSwitch({
    currentSide: 'sell',
    currentMajorMint: USDC,
    currentAmount: '250',
    targetMint: SKR,
    fallbackMajorMint: WSOL,
  })
  assert.equal(sellSide.clearedBecauseIncompatible, true)
  assert.deepEqual({ ...sellSide.params }, { mint: SKR, side: 'sell', out: USDC, amount: '', preserveAmount: '1' })
})

test('quote state: error takes precedence over updating, no-route offers Change amount, and zero-balance CTA offers Recheck balance', () => {
  const h = makeHarness()
  const intent = { mint: SKR, side: 'sell', inputMint: SKR, outputMint: USDC, baseAmount: '1' }

  // Settled query with error and isFetching=false resolves to 'error' (never stuck on 'updating').
  const errored = h.resolveActiveQuote({
    quote: undefined,
    intent,
    settledBaseAmount: '1',
    isFetching: false,
    hasError: true,
  })
  assert.equal(errored.active, null)
  assert.equal(errored.staleReason, 'error')

  // While actively retrying the errored query, staleReason returns to 'updating'.
  const retrying = h.resolveActiveQuote({
    quote: undefined,
    intent,
    settledBaseAmount: '1',
    isFetching: true,
    hasError: true,
  })
  assert.equal(retrying.staleReason, 'updating')

  // No-route error maps to enabled 'Change amount'; generic quote error maps to enabled 'Retry quote'.
  assert.equal(
    h.isNoRouteQuoteError({ code: 'no_route', message: 'No swap route exists for this pair right now' }),
    true,
  )
  assert.equal(h.isNoRouteQuoteError({ message: 'No swap route exists for this pair right now' }), true)
  assert.equal(h.isNoRouteQuoteError({ message: 'Request timed out' }), false)

  const noRouteCta = h.resolveSwapCta({
    blocked: false,
    isConnected: true,
    isNoRoute: true,
    needsOverride: false,
    onMainnet: true,
    shortfall: null,
    side: 'sell',
    staleReason: 'error',
  })
  assert.deepEqual({ ...noRouteCta }, { mode: 'edit_amount', disabled: false, label: 'Change amount' })

  const genericErrCta = h.resolveSwapCta({
    blocked: false,
    isConnected: true,
    isNoRoute: false,
    needsOverride: false,
    onMainnet: true,
    shortfall: null,
    side: 'sell',
    staleReason: 'error',
  })
  assert.deepEqual({ ...genericErrCta }, { mode: 'retry_quote', disabled: false, label: 'Retry quote' })

  // Empty wallet with live quote promises 'Recheck balance', never 'Review in wallet'.
  const emptyWalletCta = h.resolveSwapCta({
    balanceStatus: 'shortfall',
    blocked: false,
    isConnected: true,
    isNoRoute: false,
    needsOverride: false,
    onMainnet: true,
    shortfall: 'This wallet has 0 SOL on mainnet. Fund it to swap — the quote and risk check above are live.',
    side: 'buy',
    staleReason: 'none',
  })
  assert.deepEqual({ ...emptyWalletCta }, { mode: 'recheck_balance', disabled: false, label: 'Recheck balance' })

  // While balance check is in flight (initial load, slow network, or switching amount), CTA shows 'Checking balance…' and NEVER flashes 'Review in wallet'.
  const checkingCta = h.resolveSwapCta({
    balanceStatus: 'checking',
    blocked: false,
    isConnected: true,
    isNoRoute: false,
    needsOverride: false,
    onMainnet: true,
    shortfall: null,
    side: 'buy',
    staleReason: 'none',
  })
  assert.deepEqual({ ...checkingCta }, { mode: 'checking_balance', disabled: true, label: 'Checking balance…' })

  // When RPC balance read fails, CTA surfaces unverified balance and invites recheck instead of promising wallet review.
  const unknownCta = h.resolveSwapCta({
    balanceStatus: 'unknown',
    blocked: false,
    isConnected: true,
    isNoRoute: false,
    needsOverride: false,
    onMainnet: true,
    shortfall: null,
    side: 'buy',
    staleReason: 'none',
  })
  assert.deepEqual(
    { ...unknownCta },
    { mode: 'recheck_balance', disabled: false, label: 'Balance unverified · Recheck' },
  )

  // Under needsOverride while balance is still checking, CTA stays 'Confirm warnings to continue' instead of flashing 'Review in wallet'.
  const overrideWhileChecking = h.resolveSwapCta({
    balanceStatus: 'checking',
    blocked: false,
    isConnected: true,
    isNoRoute: false,
    needsOverride: true,
    onMainnet: true,
    shortfall: null,
    side: 'buy',
    staleReason: 'none',
  })
  assert.deepEqual(
    { ...overrideWhileChecking },
    { mode: 'needs_override', disabled: true, label: 'Confirm warnings to continue' },
  )

  // Only once balance is confirmed sufficient does a connected wallet show 'Review in wallet'.
  const sufficientCta = h.resolveSwapCta({
    balanceStatus: 'sufficient',
    blocked: false,
    isConnected: true,
    isNoRoute: false,
    needsOverride: false,
    onMainnet: true,
    shortfall: null,
    side: 'buy',
    staleReason: 'none',
  })
  assert.deepEqual({ ...sufficientCta }, { mode: 'swap', disabled: false, label: 'Review in wallet' })

  // Same-ticker detection distinguishes unlisted SKR vs listed SKR while rejecting identical mints.
  const unlistedSkr = h.describeSwapAsset({ mint: LOOKALIKE_SKR, symbol: 'SKR', shortMint: '2Q1v…eyo2', listed: false })
  const listedSkr = h.describeSwapAsset({ mint: SKR, symbol: 'SKR', shortMint: 'SKRb…ZhW3', listed: true })
  assert.equal(unlistedSkr.statusLabel, 'Unlisted')
  assert.equal(listedSkr.statusLabel, 'CoinGecko listed')
  assert.equal(h.isSameTickerSwap(unlistedSkr, listedSkr), true)
  assert.equal(h.isSameTickerSwap(listedSkr, listedSkr), false)
})

test('quote state: 100 -> 97 -> 100 refresh permanently revokes confirmation and post-wait risk changes return to review', () => {
  const h = makeHarness()
  const intent = { mint: SKR, side: 'buy', inputMint: WSOL, outputMint: SKR, baseAmount: '50000000' }
  const q100 = makeQuote({
    inAmount: '50000000',
    minOutAmount: '100000000',
    guard: { ...makeQuote().guard, verdict: 'CAUTION', requiresOverride: true, warnings: ['Thin liquidity'] },
  })
  const q97 = { ...q100, minOutAmount: '97000000' }

  // Reconcile state across 100 -> 97 -> 100: confirmation drops at 97 and does NOT auto-restore at 100.
  let stored = h.createConfirmation(intent, q100)
  const states = []
  for (const nextQuote of [q100, q97, q100]) {
    stored = h.reconcileConfirmation(stored, intent, nextQuote)
    states.push(h.isConfirmationValid(stored, intent, nextQuote))
  }
  assert.deepEqual(states, [true, false, false])
  assert.equal(stored, null)

  // Post-wait check: clicked snapshot was clean SAFE, but while waiting for wallet a newer quote added risk or blocked.
  const safeSnap = makeQuote({ inAmount: '50000000', minOutAmount: '100000000' })
  const newlyRisky = makeQuote({
    inAmount: '50000000',
    minOutAmount: '100000000',
    guard: { ...safeSnap.guard, verdict: 'CAUTION', requiresOverride: true, warnings: ['Price impact jumped to 12%'] },
  })
  const newlyBlocked = makeQuote({
    inAmount: '50000000',
    minOutAmount: '100000000',
    guard: {
      ...safeSnap.guard,
      verdict: 'DANGER',
      blocked: true,
      blockReason: 'no_exit_route',
      warnings: ['No exit route found.'],
    },
  })
  const worseOut = makeQuote({ inAmount: '50000000', minOutAmount: '97000000' })

  assert.equal(
    h.validateSwapBeforeBuild({
      quote: safeSnap,
      latestQuote: safeSnap,
      latestStaleReason: 'none',
      intent,
      confirmed: null,
    }).ok,
    true,
  )
  assert.equal(
    h.validateSwapBeforeBuild({
      quote: safeSnap,
      latestQuote: newlyRisky,
      latestStaleReason: 'none',
      intent,
      confirmed: null,
    }).reason,
    'override_required',
  )
  assert.equal(
    h.validateSwapBeforeBuild({
      quote: safeSnap,
      latestQuote: newlyBlocked,
      latestStaleReason: 'none',
      intent,
      confirmed: null,
    }).reason,
    'blocked',
  )
  assert.equal(
    h.validateSwapBeforeBuild({
      quote: safeSnap,
      latestQuote: worseOut,
      latestStaleReason: 'none',
      intent,
      confirmed: null,
    }).reason,
    'override_required',
  )
  assert.equal(
    h.validateSwapBeforeBuild({
      quote: safeSnap,
      latestQuote: null,
      latestStaleReason: 'error',
      intent,
      confirmed: null,
    }).reason,
    'stale',
  )
})
