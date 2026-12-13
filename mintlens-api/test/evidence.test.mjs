// What the X-Ray reads from CoinGecko and the chain, and how honestly it reports what it could not read.
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { handleRequest } from '../src/worker.ts'
import { encodeBase58 } from '../src/solana.ts'
import { pickTopPool, rankPools } from '../src/xray.ts'
import { GHOST, SKR, SKR_POOL, TEST_KEY, analystFixtures, fixture, jsonResponse, mockFetch, resetAll } from './helpers.mjs'

beforeEach(resetAll)

const get = (path, env, fetchFn) => handleRequest(new Request(`https://api.test${path}`), env, fetchFn)
const ANALYST = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'analyst', SESSION_SECRET: 'test-secret' }
const DEMO = { COINGECKO_API_KEY: TEST_KEY, COINGECKO_API_TIER: 'demo', SESSION_SECRET: 'test-secret' }
const RAYDIUM_AMM_AUTHORITY = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1'
const rateLimited = () => jsonResponse({ status: { error_code: 429, error_message: 'Rate limit exceeded' } }, 429)
const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString()
const xray = async (fetchFn, env = ANALYST) => (await get(`/v1/xray/${SKR}`, env, fetchFn)).json()

/** Serves a modified copy of one SKR fixture. */
function override(suffix, edit) {
  return (call) => {
    if (call.path.endsWith(`/tokens/${SKR}${suffix}`)) {
      const name = { '': 'fx_skr_token.json', '/info': 'fx_skr_info.json', '/pools': 'fx_skr_pools.json' }[suffix]
      const body = fixture(name)
      edit(body)
      return jsonResponse(body)
    }
    return undefined
  }
}

test('a failed token-info call is a gap in the scan, never a pass', async () => {
  const x = await xray(mockFetch({ cg: (call) => (call.path.endsWith(`/tokens/${SKR}/info`) ? rateLimited() : undefined) }))
  assert.ok(x.risk.gaps.includes('token security info'))
  assert.equal(x.risk.incomplete, true)
  assert.notEqual(x.risk.verdict, 'SAFE')
  assert.ok(x.risk.coverage.available < x.risk.coverage.total)
})

test('a source that answers with nothing usable does not count as covered', async () => {
  const empty = { data: { id: 'x', type: 'top_holder', attributes: { holders: [] } } }
  const x = await xray(mockFetch({ cg: (call) => (call.path.endsWith('/top_holders') ? jsonResponse(empty) : undefined) }))
  assert.equal(x.sources.find((s) => s.id === 'top_holders').state, 'not_found')
  assert.ok(x.risk.coverage.available < x.risk.coverage.total)
})

test('liquidity is the token-level figure only: missing means unknown and a gap, not a sum of pool reserves', async () => {
  const x = await xray(mockFetch({ cg: override('', (body) => delete body.data.attributes.total_reserve_in_usd) }))
  assert.equal(x.market.liquidityUsd, null)
  assert.ok(x.risk.gaps.includes('token liquidity'))
  assert.equal(x.risk.checks.find((c) => c.id === 'liquidity').label, 'Liquidity unknown')
  assert.notEqual(x.risk.verdict, 'SAFE')
})

test('a pool with an absurd reserve is neither the main pool nor listed', async () => {
  const fetchFn = mockFetch({
    cg: override('/pools', (body) => {
      const junk = structuredClone(body.data[0])
      junk.id = `solana_${GHOST}`
      junk.attributes.address = GHOST
      junk.attributes.name = 'SKR / GRAM'
      junk.attributes.reserve_in_usd = '9820000000'
      junk.attributes.volume_usd.h24 = '150'
      junk.attributes.community_sus_report = 40
      body.data.unshift(junk)
    }),
  })
  const x = await xray(fetchFn)
  assert.equal(x.pools[0].address, SKR_POOL)
  assert.ok(!x.pools.some((p) => p.address === GHOST))
  assert.equal(x.security.communitySusReports, 4, 'reports are read from the real main pool')
  const liquidityCall = fetchFn.cgCalls().find((c) => c.path.endsWith('/liquidity_events'))
  assert.match(liquidityCall.path, new RegExp(SKR_POOL))
})

test('a full page of pools makes the oldest pool age a lower bound', async () => {
  const x = await xray(mockFetch())
  assert.equal(x.market.poolCount, 20)
  assert.equal(x.market.oldestPoolAgeIsLowerBound, true)
  assert.match(x.risk.checks.find((c) => c.id === 'age').label, /^Trading for at least/)
  assert.equal(x.risk.trusted, true)
  assert.equal(x.token.verified, true)
  assert.equal(x.token.gtVerified, true)
})

test('"Listed on CoinGecko" means listed: GeckoTerminal verification is reported on its own', async () => {
  const unlist = (body) => {
    body.data.attributes.coingecko_coin_id = null
    body.data.attributes.gt_verified = true
  }
  const fetchFn = mockFetch({ cg: (call) => override('/info', unlist)(call) ?? override('', unlist)(call) })
  const x = await xray(fetchFn)
  assert.equal(x.token.verified, false)
  assert.equal(x.token.gtVerified, true)
  assert.equal(x.risk.trusted, false)
})

test('an empty launchpad block is not reported as a bonding curve', async () => {
  const none = await xray(mockFetch({ cg: override('/info', (body) => (body.data.attributes.launchpad_details = { completed: false, completed_at: null, graduation_percentage: null, migrated_destination_pool_address: null })) }))
  assert.equal(none.security.launchpad, null)
  resetAll()
  const graduated = await xray(mockFetch({ cg: override('/info', (body) => (body.data.attributes.launchpad_details = { completed: true, graduation_percentage: 100 })) }))
  assert.deepEqual(graduated.security.launchpad, { graduated: true, graduationPct: 100 })
  resetAll()
  const curve = await xray(mockFetch({ cg: override('/info', (body) => (body.data.attributes.launchpad_details = { completed: false, graduation_percentage: '42.5' })) }))
  assert.deepEqual(curve.security.launchpad, { graduated: false, graduationPct: 42.5 })
})

test('a holder table shorter than ten rows is the whole top ten', async () => {
  const table = { data: { id: 'x', type: 'top_holder', attributes: { holders: [30, 20, 10, 5].map((p, i) => ({ rank: i + 1, address: encodeBase58(new Uint8Array(32).fill(i + 1)), percentage: String(p) })) } } }
  const fetchFn = mockFetch({
    cg: (call) => (call.path.endsWith('/top_holders') ? jsonResponse(table) : override('/info', (body) => delete body.data.attributes.holders.distribution_percentage)(call)),
  })
  const x = await xray(fetchFn)
  assert.equal(x.holders.top10Pct, 65)
})

test('without a CoinGecko holder table the chain is read, and pool vaults are not counted as holders', async () => {
  const accounts = Array.from({ length: 12 }, (_, i) => ({ address: encodeBase58(new Uint8Array(32).fill(100 + i)), uiAmount: 1_000_000_000 / (i + 1) }))
  const owners = accounts.map((_, i) => (i === 0 ? SKR_POOL : i === 1 ? RAYDIUM_AMM_AUTHORITY : encodeBase58(new Uint8Array(32).fill(150 + i))))
  const rpc = (ownersAvailable) => ({
    getTokenLargestAccounts: () => ({ value: accounts }),
    getMultipleAccounts: ([addresses]) =>
      ownersAvailable ? { value: addresses.map((a) => ({ data: { parsed: { info: { owner: owners[accounts.findIndex((x) => x.address === a)] } } } })) } : { error: 'rpc down' },
  })
  const cg = (call) =>
    call.path.endsWith('/top_holders') ? jsonResponse({ data: { id: 'x', type: 'top_holder', attributes: { holders: [] } } }) : override('/info', (body) => delete body.data.attributes.holders.distribution_percentage)(call)

  const x = await xray(mockFetch({ cg, rpc: rpc(true) }))
  assert.equal(x.holders.topHoldersSource, 'solana-rpc')
  assert.equal(x.sources.find((s) => s.id === 'onchain_holders').state, 'ok')
  assert.ok(!x.holders.topHolders.some((h) => h.address === SKR_POOL || h.address === RAYDIUM_AMM_AUTHORITY))
  assert.equal(x.holders.topHolders[0].address, owners[2], 'rows show the owning wallet')
  const supply = fixture('fx_skr_token.json').data.attributes.normalized_total_supply
  const expected = accounts.slice(2, 12).reduce((sum, a) => sum + (a.uiAmount / Number(supply)) * 100, 0)
  assert.ok(Math.abs(x.holders.top10Pct - expected) < 0.01, `${x.holders.top10Pct} vs ${expected}`)

  // If the owners cannot be read, the vaults cannot be told apart: no share is claimed.
  resetAll()
  const blind = await xray(mockFetch({ cg, rpc: rpc(false) }))
  assert.equal(blind.holders.top10Pct, null)
  assert.ok(blind.risk.gaps.includes('holder concentration'))
})

test('the Token-2022 transfer fee is the higher of the two configured fees, and an adjustable fee says so', async () => {
  const mintWith = (state) => ({
    getAccountInfo: () => ({
      value: {
        owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
        data: { parsed: { type: 'mint', info: { decimals: 6, supply: '1000', mintAuthority: null, freezeAuthority: null, extensions: [{ extension: 'transferFeeConfig', state }] } } },
      },
    }),
  })
  const rising = await xray(mockFetch({ rpc: mintWith({ olderTransferFee: { transferFeeBasisPoints: 1200 }, newerTransferFee: { transferFeeBasisPoints: 300 }, transferFeeConfigAuthority: GHOST }) }), DEMO)
  const fee = rising.security.extensions.find((e) => e.id === 'transfer_fee')
  assert.equal(fee.label, 'Transfer tax 12%')
  assert.equal(fee.feeBps, 1200)
  assert.match(fee.detail, /can raise it/)
  assert.notEqual(rising.risk.verdict, 'SAFE')

  resetAll()
  const dormant = await xray(mockFetch({ rpc: mintWith({ olderTransferFee: { transferFeeBasisPoints: 0 }, newerTransferFee: { transferFeeBasisPoints: 0 }, transferFeeConfigAuthority: GHOST }) }), DEMO)
  const off = dormant.security.extensions.find((e) => e.id === 'transfer_fee')
  assert.equal(off.label, 'Transfer fee can be enabled')
  assert.equal(off.severity, 'info')
})

test('sell pressure needs real trading behind it: enough volume and at least ten sellers', async () => {
  const thin = await xray(
    mockFetch({
      cg: override('/pools', (body) => {
        // Ten pools at $90 a day: $900 in all, under the $1K floor.
        for (const pool of body.data) pool.attributes.volume_usd = { m5: '1', h1: '40', h6: '60', h24: '90' }
      }),
    }),
  )
  assert.equal(thin.flow.sellPressure, null)
  assert.equal(thin.risk.checks.find((c) => c.id === 'sell_pressure'), undefined)

  resetAll()
  const fewSellers = await xray(
    mockFetch({
      cg: override('/pools', (body) => {
        for (const pool of body.data) for (const w of ['h1', 'h24']) pool.attributes.transactions[w] = { buys: 200, sells: 900, buyers: 40, sellers: 0, unique_traders: 40 }
      }),
    }),
  )
  assert.equal(fewSellers.flow.sellPressure, null)
})

test('liquidity removal is measured against what the pool held, with the token figure doubled for the pool lag', async () => {
  const fetchFn = mockFetch({
    cg: (call) =>
      call.path.endsWith('/liquidity_events') ? jsonResponse(analystFixtures.liquidityEvents(100_000, 0)) : override('', (body) => (body.data.attributes.total_reserve_in_usd = '100000'))(call),
  })
  const x = await xray(fetchFn)
  // reserve now = min(pool 477,977, 2 × 100,000) = 200,000; drain = 100,000 / 300,000
  assert.ok(Math.abs(x.liquidity.drainPct - 33.33) < 0.01, `${x.liquidity.drainPct}`)
  assert.equal(x.liquidity.windowHours, 24)
})

test('when the latest 50 liquidity events all fall inside the day, the window they cover is stated', async () => {
  const events = { data: Array.from({ length: 50 }, (_, i) => ({ id: `e${i}`, type: 'liquidity_event', attributes: { kind: 'add', volume_in_usd: '10', block_timestamp: hoursAgo(i * 0.1), tx_hash: `t${i}`, tx_from_address: GHOST } })) }
  const x = await xray(mockFetch({ cg: (call) => (call.path.endsWith('/liquidity_events') ? jsonResponse(events) : undefined) }))
  assert.ok(x.liquidity.windowHours > 4.5 && x.liquidity.windowHours < 5.5, `${x.liquidity.windowHours}`)
})

test('the holder trend of a token younger than eight days is not turned into a percentage', async () => {
  const x = await xray(
    mockFetch({
      cg: (call) =>
        call.path.endsWith('/holders_chart')
          ? jsonResponse(analystFixtures.holdersChart(40, 3000))
          : override('/pools', (body) => {
              for (const pool of body.data) pool.attributes.pool_created_at = hoursAgo(120)
            })(call),
    }),
  )
  assert.equal(x.holders.trend.length, 8, 'the chart is still there')
  assert.equal(x.holders.trendChangePct, null)
  assert.equal(x.risk.checks.find((c) => c.id === 'holder_trend'), undefined)
})

test('the main pool is the busiest real pool: junk reserves and churned tiny pools do not win', () => {
  const pool = (address, reserve, volume, base = 'T') => ({ address, name: address, dex: 'DEX', createdAt: null, ageHours: 500, reserveUsd: reserve, baseAddress: base, quoteAddress: 'Q', base: null, quote: null, attrs: { volume_usd: { h24: String(volume) } } })
  // Shapes seen live on 2026-12-08.
  const skr = [pool('orca', 481_000, 42_000), pool('byreal', 345_000, 28_900), pool('churn', 6_600, 55_000)]
  assert.equal(pickTopPool(skr, 'T', 504_000).address, 'orca')
  const liang = [pool('meteora', 63_800, 111_000), pool('pumpswap', 60_000, 1_700_000)]
  assert.equal(pickTopPool(liang, 'T', 34_700).address, 'pumpswap')
  const sol = [pool('monero', 932_000_000, 3_990_000, 'M'), pool('orca', 14_100_000, 66_600_000), pool('gram', 9_820_000_000, 150_000, 'G')]
  assert.equal(pickTopPool(sol, 'T', 16_000_000_000).address, 'orca')
  const usdc = [pool('gram', 9_820_000_000, 150_000), pool('sol-usdc', 14_100_000, 66_600_000, 'S')]
  assert.deepEqual(rankPools(usdc, 297_000_000).map((p) => p.address), ['sol-usdc'], 'a pool claiming over 3x the token liquidity is dropped')
  // A pool whose reserve figure lags a pull is still recognised (the bound never drops under $1M).
  const pulled = [pool('drained', 900_000, 400_000), pool('side', 2_000, 500)]
  assert.equal(pickTopPool(pulled, 'T', 50).address, 'drained')
})

/**
 * SKR as a brand-new token: CoinGecko has not published its own liquidity figure yet, and it has one pool per entry
 * of `reserves` (null: a pool without a reserve). `listed: false` takes the CoinGecko listing away as well.
 */
function freshSkr(reserves, { listed = true, tokenDown = false } = {}) {
  return mockFetch({
    cg: (call) => {
      if (call.path.endsWith(`/tokens/${SKR}`)) {
        if (tokenDown) return rateLimited()
        const body = fixture('fx_skr_token.json')
        delete body.data.attributes.total_reserve_in_usd
        if (!listed) body.data.attributes.coingecko_coin_id = null
        return jsonResponse(body)
      }
      if (!listed && call.path.endsWith(`/tokens/${SKR}/info`)) {
        const body = fixture('fx_skr_info.json')
        body.data.attributes.coingecko_coin_id = null
        return jsonResponse(body)
      }
      if (call.path.endsWith(`/tokens/${SKR}/pools`)) {
        const body = fixture('fx_skr_pools.json')
        body.data = body.data.slice(0, reserves.length)
        body.data.forEach((pool, i) => {
          pool.attributes.reserve_in_usd = reserves[i] === null ? null : String(reserves[i])
        })
        return jsonResponse(body)
      }
      return undefined
    },
  })
}

test('without the token figure, a complete pool list caps liquidity: under $5K is High risk and not left unchecked', async () => {
  const x = await xray(freshSkr([900, 480]))
  assert.equal(x.market.liquidityUsd, null, 'the token figure is never made up from the pools')
  assert.equal(x.market.poolReserveUsd, 1380)
  const liq = x.risk.checks.find((c) => c.id === 'liquidity')
  assert.equal(liq.label, 'Liquidity at most $1.38K')
  assert.equal(liq.severity, 'fail')
  assert.ok(x.risk.criticalFlags.includes('Liquidity under $5K (at most $1.38K)'))
  assert.equal(x.risk.verdict, 'DANGER')
  assert.ok(!x.risk.gaps.includes('token liquidity'), 'the liquidity check reached a conclusion')
  assert.equal(x.risk.recommendedSlippageBps, 500)
})

test('a pool ceiling of $25K or more is reported but decides nothing: liquidity stays an open gap', async () => {
  const x = await xray(freshSkr([50_000, 24_000]))
  assert.equal(x.market.poolReserveUsd, 74_000)
  const liq = x.risk.checks.find((c) => c.id === 'liquidity')
  assert.equal(liq.label, 'Liquidity unknown')
  assert.match(liq.detail, /Its pools hold \$74\.0K in total, counting both sides\.$/)
  assert.ok(x.risk.gaps.includes('token liquidity'))
  assert.notEqual(x.risk.verdict, 'SAFE')
  assert.equal(x.risk.recommendedSlippageBps, 300)
})

test('no ceiling from a pool list that is cut off or has a pool without a reserve', async () => {
  // A full page of pools (20): more may exist beyond it.
  const page = await xray(mockFetch({ cg: override('', (body) => delete body.data.attributes.total_reserve_in_usd) }))
  assert.equal(page.market.poolCount, 20)
  assert.equal('poolReserveUsd' in page.market, false)
  resetAll()
  const partial = await xray(freshSkr([900, null]))
  assert.equal('poolReserveUsd' in partial.market, false)
  assert.equal(partial.risk.checks.find((c) => c.id === 'liquidity').label, 'Liquidity unknown')
  assert.ok(partial.risk.gaps.includes('token liquidity'))
  resetAll()
  // With the token figure present there is no ceiling either.
  const known = await xray(mockFetch())
  assert.ok(known.market.liquidityUsd > 0)
  assert.equal('poolReserveUsd' in known.market, false)
})

test('an unlisted token with no liquidity figure anywhere is High risk; a listed one stays "Liquidity unknown"', async () => {
  const unlisted = await xray(freshSkr([null, null], { listed: false }))
  assert.equal(unlisted.token.verified, false)
  const liq = unlisted.risk.checks.find((c) => c.id === 'liquidity')
  assert.equal(liq.label, 'No liquidity figure')
  assert.ok(unlisted.risk.criticalFlags.includes('No reported liquidity on an unlisted token'))
  assert.equal(unlisted.risk.verdict, 'DANGER')
  resetAll()
  const listed = await xray(freshSkr([null, null]))
  assert.equal(listed.token.verified, true)
  assert.equal(listed.risk.checks.find((c) => c.id === 'liquidity').label, 'Liquidity unknown')
  assert.ok(!listed.risk.criticalFlags.includes('No reported liquidity on an unlisted token'))
  resetAll()
  // When the token's own endpoint failed, its figure was never asked: absence is not evidence then.
  const down = await xray(freshSkr([null, null], { listed: false, tokenDown: true }))
  assert.ok(down.risk.gaps.includes('price data'))
  assert.equal(down.risk.checks.find((c) => c.id === 'liquidity').label, 'Liquidity unknown')
})

/**
 * SKR's pool list with SKR moved to the quote side of the pools `toQuote(i)` picks (pools that already have it there
 * stay as they are). Base-side pools report one price change and quote-side pools another, so the test can tell
 * which one the X-Ray used.
 */
function skrPools(toQuote, { busiest = false } = {}) {
  const skrId = `solana_${SKR}`
  return (call) => {
    if (!call.path.endsWith(`/tokens/${SKR}/pools`)) return undefined
    const body = fixture('fx_skr_pools.json')
    body.data.forEach((pool, i) => {
      const a = pool.attributes
      const r = pool.relationships
      if (toQuote(i) && r.base_token.data.id === skrId) {
        ;[r.base_token, r.quote_token] = [r.quote_token, r.base_token]
        ;[a.base_token_price_usd, a.quote_token_price_usd] = [a.quote_token_price_usd, a.base_token_price_usd]
        if (busiest) {
          a.reserve_in_usd = '1000000'
          a.volume_usd = { ...a.volume_usd, h24: '3000000' }
        }
      }
      a.price_change_percentage = r.base_token.data.id === skrId ? { m5: '0.1', h1: '-1.2', h6: '2.5', h24: '-3.3' } : { m5: '9', h1: '9', h6: '9', h24: '55' }
    })
    return jsonResponse(body)
  }
}

const simplePrice = (h24) => (call) =>
  call.path.includes('/simple/networks/solana/token_price/')
    ? jsonResponse({ data: { id: 'p', type: 'simple_token_price', attributes: { token_prices: { [SKR]: '0.03' }, h24_price_change_percentage: { [SKR]: h24 } } } })
    : undefined

test('the price change is the token\'s own: from a pool where it is the base, even when the busiest pool has it as the quote', async () => {
  const fetchFn = mockFetch({ cg: skrPools((i) => i === 0, { busiest: true }) })
  const x = await xray(fetchFn)
  assert.deepEqual(x.market.change, { m5: 0.1, h1: -1.2, h6: 2.5, h24: -3.3 })
  assert.equal(fetchFn.cgCalls().some((c) => c.path.includes('/simple/')), false, 'no extra call when a pool has it')
})

test('a token that is only ever the quote side gets its 24h change from the simple price; shorter windows stay unknown', async () => {
  const pools = skrPools(() => true)
  const fetchFn = mockFetch({ cg: (call) => simplePrice('-0.0916')(call) ?? pools(call) })
  const x = await xray(fetchFn)
  assert.deepEqual(x.market.change, { m5: null, h1: null, h6: null, h24: -0.0916 })
  const asked = fetchFn.cgCalls().find((c) => c.path.includes('/simple/networks/solana/token_price/'))
  assert.equal(asked.path.endsWith(`/token_price/${SKR}`), true)
  assert.equal(asked.query.include_24hr_price_change, 'true')
  assert.equal(x.market.priceUsd, Number(fixture('fx_skr_token.json').data.attributes.price_usd), 'the price is still the token figure')
  resetAll()
  // No answer from the simple price: the change is unknown, never borrowed from a pool where the token is the quote.
  const none = await xray(mockFetch({ cg: skrPools(() => true) }))
  assert.deepEqual(none.market.change, { m5: null, h1: null, h6: null, h24: null })
})
