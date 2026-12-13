import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, test } from 'node:test'
import { createCtx } from '../src/ctx.ts'
import { LOOKALIKE_METHOD, lookalikeCheck, lookalikeKey, rankLookalikes } from '../src/lookalike.ts'
import { handleRequest } from '../src/worker.ts'
import { PUMPSWAP_PROGRAM, decodePumpSwapPool, fmtPct, pumpPoolAuthority } from '../src/lp.ts'
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM, decodeBase58, encodeBase58, findProgramAddress } from '../src/solana.ts'
import { buildXRay, buildXRayExtra, extraCacheControl } from '../src/xray.ts'
import { SKR, TEST_KEY, WSOL, b64, jsonResponse, mockFetch, resetAll } from './helpers.mjs'

const realNow = Date.now
beforeEach(resetAll)
afterEach(() => {
  Date.now = realNow
})

const ANALYST = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'analyst', SESSION_SECRET: 'test-secret', SOURCE_TIMEOUT_MS: '2000' }
const addr = (byte) => encodeBase58(new Uint8Array(32).fill(byte))
const MINT = addr(21)
const POOL = addr(22)
const LP_MINT = addr(23)
const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString()
const short = (m) => `${m.slice(0, 4)}…${m.slice(-4)}`

/** A token record, its info and a one-pool list on the given DEX; `extra` adds attributes to the pool. */
function tokenPayloads({ symbol = 'TST', name = 'Test token', reserve = 50_000, dexId = 'pumpswap', listed = false, gtScore = 40, extra = {} } = {}) {
  return {
    token: { data: { id: `solana_${MINT}`, type: 'token', attributes: { address: MINT, symbol, name, decimals: 6, total_reserve_in_usd: String(reserve), price_usd: '0.01', coingecko_coin_id: listed ? 'test-token' : null } } },
    info: { data: { id: `solana_${MINT}`, type: 'token_info', attributes: { address: MINT, symbol, name, gt_score: gtScore, coingecko_coin_id: listed ? 'test-token' : null } } },
    pools: {
      data: [
        {
          id: `solana_${POOL}`,
          type: 'pool',
          attributes: { address: POOL, name: `${symbol} / SOL`, pool_created_at: hoursAgo(48), reserve_in_usd: String(reserve * 2), base_token_price_usd: '0.01', volume_usd: { h24: '10000' }, ...extra },
          relationships: { base_token: { data: { id: `solana_${MINT}` } }, quote_token: { data: { id: `solana_${WSOL}` } }, dex: { data: { id: dexId, type: 'dex' } } },
        },
      ],
      included: [
        { id: `solana_${MINT}`, type: 'token', attributes: { address: MINT, symbol, name, coingecko_coin_id: listed ? 'test-token' : null } },
        { id: `solana_${WSOL}`, type: 'token', attributes: { address: WSOL, symbol: 'SOL', name: 'Wrapped SOL', coingecko_coin_id: 'wrapped-solana' } },
      ],
    },
  }
}

/** The bytes of a PumpSwap `Pool` account. `lpSupply` is the pool's own LP counter. */
function poolAccount(creator, { base = MINT, quote = WSOL, lpSupply = 1_000_000n } = {}) {
  const bytes = new Uint8Array(243)
  bytes.set([0xf1, 0x9a, 0x6d, 0x04, 0x11, 0xb1, 0x6d, 0xbc], 0)
  bytes[8] = 254
  bytes.set(decodeBase58(creator), 11)
  bytes.set(decodeBase58(base), 43)
  bytes.set(decodeBase58(quote), 75)
  bytes.set(decodeBase58(LP_MINT), 107)
  new DataView(bytes.buffer).setBigUint64(203, lpSupply, true)
  return bytes
}

/** The LP mint (supply) and, for a wallet creator, its two associated LP accounts, as `getMultipleAccounts` returns them. */
const lpAccounts = (supply, held = null) => () => ({
  value: [{ data: { parsed: { info: { supply: String(supply) } } } }, null, held === null ? null : { data: { parsed: { info: { tokenAmount: { amount: String(held) } } } } }],
})

/** A fake fetch serving the token, its pools, the pool's CoinGecko record and the chain reads. */
function world({ payloads = tokenPayloads(), poolLocked, account, owner = PUMPSWAP_PROGRAM, lp, search, multi, rpcDown = false } = {}) {
  return mockFetch({
    cg: (call) => {
      const path = call.path.replace(/^\/api\/v3\/onchain/, '')
      if (path === `/networks/solana/tokens/${MINT}`) return jsonResponse(payloads.token)
      if (path === `/networks/solana/tokens/${MINT}/info`) return jsonResponse(payloads.info)
      if (path === `/networks/solana/tokens/${MINT}/pools`) return jsonResponse(payloads.pools)
      if (path === `/networks/solana/pools/${POOL}`) {
        const record = structuredClone(payloads.pools.data[0])
        if (poolLocked !== undefined) record.attributes.locked_liquidity_percentage = poolLocked
        return jsonResponse({ data: record })
      }
      if (path === '/search/pools') return search ? search(call) : jsonResponse({ data: [], included: [] })
      if (path.startsWith('/networks/solana/tokens/multi/')) return multi ? multi(call) : jsonResponse({ data: [] })
      const info = /^\/networks\/solana\/tokens\/([^/]+)\/info$/.exec(path)
      if (info) return jsonResponse({ data: { attributes: { address: info[1], gt_score: 88.123 } } })
      return undefined
    },
    rpc: {
      getAccountInfo: ([address]) => {
        if (rpcDown) return { error: 'Service unavailable' }
        return address === POOL && account ? { value: { owner, data: [b64(account), 'base64'] } } : { value: null }
      },
      getMultipleAccounts: () => (lp ? lp() : { value: [null, null, null] }),
      getTokenLargestAccounts: () => ({ error: 'Too many requests' }),
    },
  })
}

const extra = (fetchFn, mint = MINT) => buildXRayExtra(createCtx(ANALYST, fetchFn), mint)
const subrequests = (fetchFn) => fetchFn.calls.length
const rpcCalls = (fetchFn, method) => fetchFn.calls.filter((c) => c.rpcMethod === method).length

// ── Exit: PumpSwap, read on chain ──

test('a graduation pool whose LP is burned is locked, measured against the pool counter', async () => {
  const pda = await pumpPoolAuthority(decodeBase58(MINT))
  const fetchFn = world({ account: poolAccount(pda), poolLocked: '100.0', lp: lpAccounts(50) })
  const x = await extra(fetchFn)
  assert.equal(x.scored, false)
  assert.equal(x.exit.status, 'locked')
  assert.deepEqual(x.exit.creator, { address: pda, kind: 'pumpfun_graduation' })
  assert.equal(x.exit.lockedPct, 100)
  assert.match(x.exit.summary, /^On-chain: pump\.fun's graduation created this pool and 99\.9% of its LP is burned\. No wallet can pull/)
  assert.deepEqual(x.exit.evidence.map((e) => e.source), ['solana-rpc', 'solana-rpc', 'coingecko'])
  // Only the LP mint is read for a graduation pool: no wallet holds its launch LP.
  const asked = fetchFn.calls.find((c) => c.rpcMethod === 'getMultipleAccounts').rpcParams[0]
  assert.deepEqual(asked, [LP_MINT])
})

test('CR-1: a graduation pool with later deposits says what share can be withdrawn, whatever CoinGecko says', async () => {
  const pda = await pumpPoolAuthority(decodeBase58(MINT))
  // 20.35% of the counter still exists as LP tokens (later depositors), as on a live pool.
  const x = await extra(world({ account: poolAccount(pda), poolLocked: '100.0', lp: lpAccounts(203_500) }))
  assert.equal(x.exit.status, 'partial')
  assert.match(x.exit.summary, /graduation created this pool\. 20% of its LP remains outstanding.*lock programs/)
  assert.ok(x.exit.evidence.some((e) => e.text === "On-chain: 79% of the pool's LP has been burned and can never be withdrawn."))
})

test('the pool-authority PDA matches a real graduation pool (LIANG, mainnet, 2026-12-09)', async () => {
  const pda = await pumpPoolAuthority(decodeBase58('h649hRTwuLGWh68BzEq8EZqburVdLoiX8ckRcV3pump'))
  assert.equal(pda, '3tugkf49MD9QqK6Kp3wr3DLaxsbfytokJw3rGuoAWKZy')
})

test('a wallet-created PumpSwap pool whose creator holds most of the LP is pullable in one transaction', async () => {
  const creator = addr(9) // on the curve: a wallet
  const fetchFn = world({ account: poolAccount(creator), lp: lpAccounts(1_000_000, 990_000) })
  const x = await extra(fetchFn)
  assert.equal(x.exit.status, 'pullable')
  assert.equal(x.exit.creator.kind, 'wallet')
  assert.equal(x.exit.creatorLpPct, 99)
  assert.match(x.exit.summary, /creator wallet holds 99\.0% of its LP and can withdraw that share in one transaction/)
  // It read the LP mint and the creator's associated accounts under both token programs.
  const asked = fetchFn.calls.find((c) => c.rpcMethod === 'getMultipleAccounts').rpcParams[0]
  const ataOf = async (program) => (await findProgramAddress([decodeBase58(creator), decodeBase58(program), decodeBase58(LP_MINT)], 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')).address
  assert.deepEqual(asked, [LP_MINT, await ataOf(TOKEN_PROGRAM), await ataOf(TOKEN_2022_PROGRAM)])
})

test('LP-1: a creator that burned all its LP is locked, never "already pulled" (LIANG J7SLUM… figures)', async () => {
  // The pool counter keeps 4,193,551,850,907 while the LP mint's supply is 163,518,027: the rest was burned.
  const x = await extra(world({ account: poolAccount(addr(9), { lpSupply: 4_193_551_850_907n }), lp: lpAccounts(163_518_027, 163_518_027) }))
  assert.equal(x.exit.status, 'locked')
  assert.equal(x.exit.creatorLpPct, 0)
  assert.match(x.exit.summary, /^On-chain: 99\.9% of the pool's LP is burned\. The creator wallet holds 0%\.$/)
  resetAll()
  // Every LP token burned: the mint's supply is zero but the counter is not. Still locked, not withdrawn.
  const burnedAll = await extra(world({ account: poolAccount(addr(9), { lpSupply: 4_193_551_850_907n }), lp: lpAccounts(0, 0) }))
  assert.equal(burnedAll.exit.status, 'locked')
})

test('LP-1: burn 90% and keep 10% is partly locked with the 10% named, not "pullable 100%"', async () => {
  const x = await extra(world({ account: poolAccount(addr(9), { lpSupply: 1_000_000n }), lp: lpAccounts(100_000, 100_000) }))
  assert.equal(x.exit.status, 'partial')
  assert.equal(x.exit.creatorLpPct, 10)
  assert.match(x.exit.summary, /10% of the pool's LP remains outstanding.*lock programs.*creator wallet holds 10%/)
})

test('a pool whose counter is down to its locked minimum was already withdrawn (DAnMu… and ArsSEd… figures)', async () => {
  const fetchFn = world({ account: poolAccount(addr(9), { lpSupply: 100n }), poolLocked: '100.0', lp: lpAccounts(0, 0) })
  const x = await extra(fetchFn)
  assert.equal(x.exit.status, 'withdrawn')
  assert.ok(x.exit.evidence.some((e) => /down to the minimum PumpSwap keeps locked/.test(e.text)))
  // CoinGecko's figure is still shown beside the chain's answer, which wins.
  assert.ok(x.exit.evidence.some((e) => e.source === 'coingecko' && /100/.test(e.text)))
  assert.equal(rpcCalls(fetchFn, 'getMultipleAccounts'), 0, 'an emptied pool needs no LP read')
})

test('a wallet whose LP is neither burned nor held is unlocked on chain; an unreadable LP mint falls back and is not kept', async () => {
  const moved = await extra(world({ account: poolAccount(addr(9)), lp: lpAccounts(1_000_000, 0), poolLocked: '97.5' }))
  assert.equal(moved.exit.status, 'unlocked', 'the chain wins over CoinGecko')
  assert.equal(moved.exit.creatorLpPct, 0)
  assert.ok(moved.exit.evidence.some((line) => /uses the on-chain burned share/.test(line.text)))
  assert.ok(!moved.exit.evidence.some((line) => /0% of the pool's LP has been burned/.test(line.text)))
  resetAll()
  const fetchFn = world({ account: poolAccount(addr(9)), lp: () => ({ error: 'Too many requests' }) })
  const unread = await extra(fetchFn)
  assert.equal(unread.exit.status, 'unclear')
  assert.match(unread.exit.summary, /Its LP holdings could not be read/)
  await extra(fetchFn)
  assert.equal(rpcCalls(fetchFn, 'getAccountInfo'), 2, 'a partial chain read is asked again, not cached')
  resetAll()
  const withLock = await extra(world({ account: poolAccount(addr(9)), lp: () => ({ error: 'x' }), poolLocked: '97.5' }))
  assert.equal(withLock.exit.status, 'locked')
  assert.equal(extraCacheControl(withLock), 'no-store')
})

test('CR-3: a failed pool read falls back to CoinGecko, says so, and is asked again next time', async () => {
  const fetchFn = world({ rpcDown: true, poolLocked: '98' })
  const x = await extra(fetchFn)
  assert.equal(x.exit.status, 'locked')
  assert.ok(x.exit.evidence.some((e) => e.source === 'solana-rpc' && e.text === 'On-chain: the pool account could not be read.'))
  const firstReads = rpcCalls(fetchFn, 'getAccountInfo')
  assert.ok(firstReads >= 1)
  await extra(fetchFn)
  assert.equal(rpcCalls(fetchFn, 'getAccountInfo'), 2 * firstReads, 'read again on the next request')
  resetAll()
  const none = await extra(world({ rpcDown: true }))
  assert.equal(none.exit.status, 'not_checked')
  assert.match(none.exit.summary, /could not be read on chain/)
})

test('CR-2: a pullable answer is read again after a minute; a locked one is kept for ten', async () => {
  let now = realNow()
  Date.now = () => now
  const pullable = world({ account: poolAccount(addr(9)), lp: lpAccounts(1_000_000, 900_000) })
  await extra(pullable)
  now += 61_000
  await extra(pullable)
  assert.equal(rpcCalls(pullable, 'getAccountInfo'), 2)
  resetAll()
  const pda = await pumpPoolAuthority(decodeBase58(MINT))
  const locked = world({ account: poolAccount(pda), lp: lpAccounts(10) })
  await extra(locked)
  now += 5 * 60_000
  await extra(locked)
  assert.equal(rpcCalls(locked, 'getAccountInfo'), 1)
})

test('an account PumpSwap does not own is not decoded as a pool', async () => {
  const x = await extra(world({ account: poolAccount(addr(9)), owner: TOKEN_PROGRAM }))
  assert.equal(x.exit.status, 'not_checked')
  assert.equal(x.exit.creator, null)
  assert.equal(decodePumpSwapPool(new Uint8Array(100)), null)
})

// ── Exit: other pools ──

test('other pools use CoinGecko locked_liquidity_percentage, name it, and do not repeat the summary as evidence', async () => {
  const cases = [
    ['0.0', 'unlocked'],
    ['62', 'partial'],
    ['98.43', 'locked'],
  ]
  for (const [pct, status] of cases) {
    resetAll()
    const fetchFn = world({ payloads: tokenPayloads({ dexId: 'raydium' }), poolLocked: pct })
    const x = await extra(fetchFn)
    assert.equal(x.exit.status, status, pct)
    assert.match(x.exit.summary, /^CoinGecko: /)
    assert.deepEqual(x.exit.evidence, [{ source: 'coingecko', text: `CoinGecko's pool record: locked_liquidity_percentage ${Number(pct)}.` }])
    assert.equal(x.exit.creator, null)
    assert.equal(fetchFn.calls.filter((c) => c.rpcMethod).length, 0, 'no chain read for a non-PumpSwap pool')
  }
})

test('P2: a concentrated-liquidity pool is unclear and never uses the lock figure (SKR main pool is Orca)', async () => {
  const fetchFn = world({ payloads: tokenPayloads({ dexId: 'orca' }), poolLocked: '0' })
  const x = await extra(fetchFn)
  assert.equal(x.exit.status, 'unclear')
  assert.match(x.exit.summary, /concentrated liquidity.*individual positions/)
  assert.equal(x.exit.lockedPct, null)
  assert.equal(fetchFn.calls.filter((c) => c.path.endsWith(`/pools/${POOL}`)).length, 0)
  resetAll()
  // CoinGecko's "meteora" id mixes DLMM and older LP-token pools: the account's owner decides.
  const dlmm = await extra(world({ payloads: tokenPayloads({ dexId: 'meteora' }), account: new Uint8Array(0), owner: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', poolLocked: '0' }))
  assert.equal(dlmm.exit.status, 'unclear')
  assert.match(dlmm.exit.evidence[0].text, /Meteora DLMM, a concentrated-liquidity program/)
  resetAll()
  const damm = await extra(world({ payloads: tokenPayloads({ dexId: 'meteora' }), account: new Uint8Array(0), owner: 'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB', poolLocked: '100' }))
  assert.equal(damm.exit.status, 'locked')
})

test('unverified DEXes and concentrated liquidity ignore even a 100% lock figure', async () => {
  for (const dexId of ['defituna', 'saros-amm', 'fluxbeam', 'new-dex', 'meteora']) {
    resetAll()
    const fetchFn = world({ payloads: tokenPayloads({ dexId }), account: new Uint8Array(0), owner: TOKEN_PROGRAM, poolLocked: '100' })
    const { exit } = await extra(fetchFn)
    assert.equal(exit.status, 'unclear', dexId)
    assert.equal(exit.lockedPct, null)
    assert.equal(fetchFn.calls.filter((c) => c.path.endsWith(`/pools/${POOL}`)).length, 0)
  }
})

test('the public extra route retries an unreadable Meteora owner instead of serving a cached lock', async () => {
  const request = new Request(`https://example.test/v1/xray/${MINT}/extra`)
  const payloads = tokenPayloads({ dexId: 'meteora', extra: { locked_liquidity_percentage: '0' } })
  const down = await handleRequest(request, ANALYST, world({ payloads, rpcDown: true }))
  assert.equal(down.status, 200)
  assert.equal(down.headers.get('cache-control'), 'no-store')
  const failed = await down.json()
  assert.equal(failed.exit.status, 'not_checked')
  assert.match(failed.exit.summary, /program could not be read/)
  const recovered = await handleRequest(request, ANALYST, world({ payloads, account: new Uint8Array(0), owner: 'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB' }))
  assert.equal(recovered.headers.get('cache-control'), 'public, max-age=60')
  const result = await recovered.json()
  assert.equal(result.scored, false)
  assert.equal(result.exit.status, 'unlocked')
})

test('a lock figure already on the pool list is used without another call', async () => {
  const fetchFn = world({ payloads: tokenPayloads({ dexId: 'raydium', extra: { locked_liquidity_percentage: '100' } }) })
  const x = await extra(fetchFn)
  assert.equal(x.exit.status, 'locked')
  assert.equal(fetchFn.calls.filter((c) => c.path.endsWith(`/pools/${POOL}`)).length, 0)
})

test('no lock figure and no chain answer is "not checked", never a guess', async () => {
  const none = await extra(world({ payloads: tokenPayloads({ dexId: 'raydium' }) }))
  assert.equal(none.exit.status, 'not_checked')
  assert.match(none.exit.summary, /^Not checked: CoinGecko reports no lock figure/)
})

test('bonding-curve pools, launchpads included, have no LP to pull', async () => {
  for (const [dexId, name] of [
    ['pump-fun', /pump\.fun/],
    ['bags-fm', /Bags/],
    ['boop-fun', /Boop/],
    ['virtuals-solana', /Virtuals/],
  ]) {
    resetAll()
    const x = await extra(world({ payloads: tokenPayloads({ dexId }) }))
    assert.equal(x.exit.status, 'curve', dexId)
    assert.match(x.exit.summary, name)
  }
})

test('LP-5: shares between 99% and 100% keep a decimal and never round up', () => {
  assert.equal(fmtPct(99.73), '99.7%')
  assert.equal(fmtPct(99.999), '99.9%')
  assert.equal(fmtPct(99), '99.0%')
  assert.equal(fmtPct(100), '100%')
  assert.equal(fmtPct(98.6), '98%')
  assert.equal(fmtPct(94.99), '94%')
  assert.equal(fmtPct(49.6), '49%')
  assert.equal(fmtPct(0.01), '<0.1%')
  assert.equal(fmtPct(0), '0%')
  assert.equal(fmtPct(5.2), '5.2%')
})

// ── Lookalikes ──

const A = addr(31)
const B = addr(32)
const C = addr(33)

function searchOf(tokens) {
  return () =>
    jsonResponse({
      data: tokens.map((t, i) => ({
        id: `p${i}`,
        type: 'pool',
        attributes: { address: addr(60 + i), name: `${t.symbol} / SOL`, pool_created_at: hoursAgo(t.ageHours), reserve_in_usd: String(t.reserve) },
        relationships: { base_token: { data: { id: `solana_${t.mint}` } }, quote_token: { data: { id: `solana_${WSOL}` } }, dex: { data: { id: 'pumpswap' } } },
      })),
      included: [
        ...tokens.map((t) => ({ id: `solana_${t.mint}`, type: 'token', attributes: { address: t.mint, symbol: t.symbol, name: t.name ?? 'Copy', coingecko_coin_id: t.listed ? 'x' : null } })),
        { id: `solana_${WSOL}`, type: 'token', attributes: { address: WSOL, symbol: 'SOL', name: 'Wrapped SOL', coingecko_coin_id: 'wrapped-solana' } },
      ],
    })
}
const multiOf = (liq) => (call) => {
  const wanted = call.path.split('/tokens/multi/')[1].split(',')
  return jsonResponse({ data: wanted.filter((m) => m in liq).map((m) => ({ attributes: { address: m, total_reserve_in_usd: String(liq[m]) } })) })
}
const sameTicker = (listedA) => [
  { mint: A, symbol: '$TST', name: 'Test token', reserve: 900_000, ageHours: 900, listed: listedA },
  { mint: B, symbol: 'tst', reserve: 3_000, ageHours: 2 },
  { mint: C, symbol: 'TSTX', reserve: 50_000, ageHours: 10 }, // a different ticker
  { mint: MINT, symbol: 'TST', reserve: 16_000, ageHours: 48 },
]

test('lookalikes (caution): an unlisted token while a listed one holds the ticker, with a tap target', async () => {
  const fetchFn = world({ payloads: tokenPayloads({ dexId: 'raydium', reserve: 8_000 }), search: searchOf(sameTicker(true)), multi: multiOf({ [A]: 450_000, [B]: 1_500, [MINT]: 8_000 }) })
  const l = (await extra(fetchFn)).lookalikes
  assert.equal(l.status, 'lookalikes')
  assert.equal(l.count, 2)
  assert.equal(l.rank, 2)
  assert.equal(l.leader.mint, A)
  assert.equal(l.leader.liquidityUsd, 450_000)
  assert.equal(l.leader.gtScore, 88.1)
  assert.equal(l.summary, `This token is unlisted. CoinGecko lists ${short(A)} with the same ticker and name ($450.0K liquidity). 2 other Solana tokens share the ticker TST.`)
  assert.deepEqual(l.ranked.map((t) => t.mint), [A, MINT, B])
  assert.equal(l.method, LOOKALIKE_METHOD)
  assert.ok(subrequests(fetchFn) <= 12, `subrequests ${subrequests(fetchFn)}`)
})

test('LK-1/LK-3: two unlisted tokens sharing a ticker are neutral: "shared" for the smaller, "largest" for the deeper', async () => {
  const smaller = (await extra(world({ payloads: tokenPayloads({ dexId: 'raydium' }), search: searchOf(sameTicker(false)), multi: multiOf({ [A]: 450_000, [B]: 1_500, [MINT]: 8_000 }) }))).lookalikes
  assert.equal(smaller.status, 'shared')
  assert.equal(smaller.summary, `Shares the ticker TST with 2 other Solana tokens; the largest is ${short(A)} ($450.0K liquidity). None is listed on CoinGecko.`)
  resetAll()
  const deeper = (await extra(world({ payloads: tokenPayloads({ dexId: 'raydium' }), search: searchOf(sameTicker(false)), multi: multiOf({ [A]: 4_500, [B]: 1_500, [MINT]: 80_000 }) }))).lookalikes
  assert.equal(deeper.status, 'largest')
  assert.equal(deeper.summary, 'Largest of 3 Solana tokens with the ticker TST by liquidity; none is listed on CoinGecko.')
  assert.doesNotMatch(deeper.summary, /Original/)
})

test('LK-1: a token listed on CoinGecko is never a lookalike, even behind a bigger listed one', async () => {
  const l = (await extra(world({ payloads: tokenPayloads({ dexId: 'raydium', listed: true }), search: searchOf(sameTicker(true)), multi: multiOf({ [A]: 450_000, [B]: 1_500, [MINT]: 8_000 }) }))).lookalikes
  assert.equal(l.status, 'shared')
  assert.match(l.summary, /ranks first \(\$450\.0K liquidity, also listed on CoinGecko\)\.$/)
})

test('original: listed and first, and says so when an unlisted token reports more liquidity', async () => {
  const fetchFn = world({
    payloads: tokenPayloads({ dexId: 'raydium', reserve: 20_000, listed: true }),
    search: searchOf([{ mint: A, symbol: 'TST', reserve: 300_000, ageHours: 30 }]),
    multi: multiOf({ [A]: 150_000 }),
  })
  const l = (await extra(fetchFn)).lookalikes
  assert.equal(l.status, 'original')
  assert.equal(l.rank, 1)
  assert.equal(l.summary, `Original: listed on CoinGecko and first of 2 Solana tokens with the ticker TST; ${short(A)} reports more liquidity ($150.0K).`)
})

test('LK-2: a failed multi read is "not checked" and not kept; pool reserves never stand in for liquidity', async () => {
  let multiOk = false
  const fetchFn = world({
    payloads: tokenPayloads({ dexId: 'raydium' }),
    search: searchOf(sameTicker(false)),
    multi: (call) => (multiOk ? multiOf({ [B]: 1_500 })(call) : jsonResponse({ status: { error_code: 500 } }, 500)),
  })
  const failed = (await extra(fetchFn)).lookalikes
  assert.equal(failed.status, 'not_checked')
  assert.match(failed.summary, /liquidity records/)
  multiOk = true
  const again = (await extra(fetchFn)).lookalikes
  assert.notEqual(again.status, 'not_checked', 'asked again, not cached')
  const a = again.ranked.find((t) => t.mint === A)
  assert.equal(a.liquidityUsd, null, 'CoinGecko gave no figure for A: unknown, not its pool reserve')
  assert.equal(again.ranked.at(-1).mint, A, 'unknown liquidity sorts last')
})

test('LK-4: homoglyphs and full-width letters match the ticker', async () => {
  assert.equal(lookalikeKey('ВОNK'), 'bonk') // Cyrillic В and О
  assert.equal(lookalikeKey('ＢＯＮＫ'), 'bonk') // full-width
  assert.equal(lookalikeKey('ΤЅΤ'), 'tst') // Greek Τ, Cyrillic Ѕ
  const l = (await extra(world({ payloads: tokenPayloads({ dexId: 'raydium' }), search: searchOf([{ mint: A, symbol: 'ТЅТ', reserve: 10, ageHours: 1, listed: true }]), multi: multiOf({ [A]: 5 }) }))).lookalikes
  assert.equal(l.count, 1)
  assert.equal(l.leader.mint, A)
})

test('a homoglyph query finds the listed ticker and leaves usable candidates for an ASCII scan', async () => {
  const matches = searchOf([{ mint: A, symbol: 'BONK', listed: true, reserve: 50, ageHours: 5 }])
  const fetchFn = world({
    search: (call) => call.query.query.toLowerCase() === 'bonk' ? matches() : jsonResponse({ data: [], included: [] }),
    multi: multiOf({ [A]: 5 }),
  })
  const ctx = createCtx(ANALYST, fetchFn)
  for (const symbol of ['ВОNK', 'BONK', 'ＢＯＮＫ']) {
    const result = await lookalikeCheck(ctx, { mint: MINT, name: 'example', symbol, listed: false, ageHours: 48, liquidityUsd: 500, gtScore: null })
    assert.equal(result.status, 'lookalikes')
    assert.match(result.summary, /1 other Solana token shares/)
    assert.match(result.summary, /more liquidity .* and older pools/)
  }
  assert.equal(fetchFn.calls.filter((c) => c.path.endsWith('/search/pools')).length, 1)
})

test('a rank based on incomplete liquidity is labelled as such', async () => {
  const result = await extra(world({ payloads: tokenPayloads({ dexId: 'raydium' }), search: searchOf(sameTicker(false)) }))
  assert.equal(result.lookalikes.status, 'largest')
  assert.match(result.lookalikes.summary, /liquidity figures are missing/)
  assert.doesNotMatch(result.lookalikes.summary, /by liquidity/)
})

test('a missing CoinGecko token gets a different explanation than a temporary failure', async () => {
  const fetchFn = mockFetch({ cg: () => jsonResponse({}, 404) })
  const result = await extra(fetchFn)
  assert.match(result.lookalikes.summary, /no token record/)
  assert.equal(extraCacheControl(result), 'no-store')
})

test('LK-5: "unique" says how far the search reached; not checked when the search fails', async () => {
  const unique = (await extra(world({ payloads: tokenPayloads({ dexId: 'raydium' }), search: searchOf([{ mint: MINT, symbol: 'TST', reserve: 1, ageHours: 1 }]), multi: multiOf({ [MINT]: 1 }) }))).lookalikes
  assert.equal(unique.status, 'unique')
  assert.equal(unique.rank, 1)
  assert.match(unique.summary, /^No other Solana token with the exact ticker TST among the pools CoinGecko's search returned \(it covers 20 pools\)\.$/)
  resetAll()
  const nothing = (await extra(world({ payloads: tokenPayloads({ dexId: 'raydium' }), search: searchOf([{ mint: C, symbol: 'TSTX', reserve: 1, ageHours: 1 }]) }))).lookalikes
  assert.equal(nothing.status, 'unique')
  assert.match(nothing.summary, /^CoinGecko's pool search returned no token with the exact ticker TST/)
  resetAll()
  const failed = await extra(world({ payloads: tokenPayloads({ dexId: 'raydium' }), search: () => jsonResponse({ status: { error_code: 500 } }, 500) }))
  assert.equal(failed.lookalikes.status, 'not_checked')
  assert.match(failed.lookalikes.summary, /^Not checked/)
})

test('lookalike candidates are cached per ticker, and the search shares the app search cache life', async () => {
  const fetchFn = world({ payloads: tokenPayloads({ dexId: 'raydium' }), search: searchOf([{ mint: A, symbol: 'TST', reserve: 10, ageHours: 1 }]), multi: multiOf({ [A]: 5 }) })
  await extra(fetchFn)
  const searches = () => fetchFn.calls.filter((c) => c.path.endsWith('/search/pools'))
  assert.equal(searches().length, 1)
  assert.deepEqual(searches()[0].query, { query: 'TST', network: 'solana', include: 'base_token,quote_token,dex', page: '1' })
  await buildXRayExtra(createCtx(ANALYST, fetchFn), MINT)
  assert.equal(searches().length, 1)
  const source = readFileSync(new URL('../src/lookalike.ts', import.meta.url), 'utf8')
  assert.match(source, /const SEARCH_TTL = 60\b/)
  assert.match(readFileSync(new URL('../src/market.ts', import.meta.url), 'utf8'), /'\/onchain\/search\/pools', \{ ttl: 60,/)
})

test('rankLookalikes: listed, then liquidity, then age; unknown liquidity last', () => {
  const t = (mint, listed, liquidityUsd, ageHours) => ({ mint, symbol: 'X', name: 'X', listed, liquidityUsd, ageHours, gtScore: null })
  const ranked = rankLookalikes([t('a', false, null, 900), t('b', false, 10, 1), t('c', true, 1, 1), t('d', false, 10, 5)])
  assert.deepEqual(ranked.map((x) => x.mint), ['c', 'd', 'b', 'a'])
})

// ── The combined response ──

test('C1/P4: a response with a check that did not answer is neither kept nor cached at the edge', async () => {
  let searchUp = false
  const fetchFn = world({
    payloads: tokenPayloads({ dexId: 'raydium', extra: { locked_liquidity_percentage: '100' } }),
    search: (call) => (searchUp ? searchOf([{ mint: A, symbol: 'TST', reserve: 10, ageHours: 1 }])(call) : jsonResponse({ status: { error_code: 500 } }, 500)),
    multi: multiOf({ [A]: 5 }),
  })
  const first = await extra(fetchFn)
  assert.equal(first.exit.status, 'locked')
  assert.equal(first.lookalikes.status, 'not_checked')
  assert.equal(extraCacheControl(first), 'no-store')
  searchUp = true
  const second = await extra(fetchFn)
  assert.notEqual(second.lookalikes.status, 'not_checked', 'the half that failed is asked again at once')
  assert.equal(extraCacheControl(second), 'public, max-age=60')
})

// ── Guarantees ──

test('the extras never touch the X-Ray: same verdict, and the X-Ray makes no extra-check call', async () => {
  const fetchFn = mockFetch()
  const ctx = createCtx(ANALYST, fetchFn)
  const xray = await buildXRay(ctx, SKR)
  assert.ok(xray)
  assert.equal(fetchFn.calls.filter((c) => c.path.endsWith('/search/pools') || /\/pools\/[^/]+$/.test(c.path)).length, 0)
  const before = JSON.stringify(xray.risk)
  await buildXRayExtra(ctx, SKR)
  resetAll()
  const again = await buildXRay(createCtx(ANALYST, mockFetch()), SKR)
  assert.equal(JSON.stringify(again.risk), before)
})

test('the extra checks are not scored: scoring.ts and the track record never import them', () => {
  for (const file of ['scoring.ts', 'trackrecord.ts']) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /from '\.\/(lp|lookalike)\.ts'/, file)
    assert.doesNotMatch(source, /buildXRayExtra/, file)
  }
})

test('P3: the worst case stays under the 50-subrequest limit, Cache API reads and writes counted', async () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ mint: addr(100 + i), symbol: 'TST', reserve: 1000 * (i + 1), ageHours: i + 1 }))
  const liq = Object.fromEntries(many.map((t) => [t.mint, t.reserve]))
  const fetchFn = world({ account: poolAccount(addr(9)), lp: lpAccounts(1_000_000, 1_000), search: searchOf(many), multi: multiOf(liq) })
  await extra(fetchFn)
  // Workers count Cache API calls like fetches: every CoinGecko call that misses memory is an edge-cache read, the
  // call, and an edge-cache write. RPC reads are plain fetches.
  const cg = fetchFn.cgCalls().length
  const rpc = fetchFn.calls.filter((c) => c.rpcMethod).length
  const spent = 3 * cg + rpc
  assert.ok(spent <= 35, `worst case ${spent} subrequests (${cg} CoinGecko × 3 + ${rpc} RPC)`)
})
