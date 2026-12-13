import { ATTRIBUTION, type HoldingFlag, type SourceState, type WalletAuditResponse, type WalletHolding, type WalletPnlToken } from './contract.ts'
import { memo, type Ctx } from './ctx.ts'
import { cleanImage } from './pools.ts'
import { SKR_MINT, USDC_MINT, WRAPPED_SOL_MINT, fetchWalletTokens, isSolanaAddress, rpcCall } from './solana.ts'
import { stateOf, type UpstreamResult } from './upstream.ts'
import { HttpError, addressFromId, num, round, shortAddress, withDeadline } from './util.ts'

type Json = Record<string, any>

const NET = '/onchain/networks/solana'
const FAILED: UpstreamResult<Json> = { ok: false, state: 'unavailable', status: 0 }
/** Mints one audit prices on the Solana RPC path, SOL included: two multi-token calls of 30. */
const MAX_PRICED_MINTS = 60
const MULTI_CHUNK = 30

/**
 * Priced before anything else in the wallet, whatever the raw balance: raw units favour dust and meme
 * coins (a million of a meme coin outranks 5,000 USDC), and these are where a wallet's value usually sits.
 */
export const PRICE_FIRST_MINTS: readonly string[] = [
  SKR_MINT,
  USDC_MINT,
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', // PYUSD
  'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', // JUP
  'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', // JitoSOL
  'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So', // mSOL
  'jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v', // JupSOL
  'bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1', // bSOL
  '5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm', // INF
  'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij', // cbBTC
  '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', // WBTC (Wormhole)
  '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', // WETH (Wormhole)
  'jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL', // JTO
  'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3', // PYTH
  '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R', // RAY
]
const PRICE_FIRST_RANK = new Map(PRICE_FIRST_MINTS.map((mint, index) => [mint, index]))
const ARTWORK_DEADLINE_MS = 2500
const PNL_DEADLINE_MS = 8000

function flagsFor(h: { isNative: boolean; priceUsd: number | null; valueUsd: number | null; liquidityUsd: number | null; change24hPct: number | null; exitSharePct: number | null }): HoldingFlag[] {
  if (h.isNative) return ['ok']
  const flags: HoldingFlag[] = []
  if (h.priceUsd === null) flags.push('unpriced')
  if (h.liquidityUsd !== null && h.liquidityUsd < 10_000 && (h.valueUsd ?? 0) >= 1) flags.push('illiquid')
  if (h.exitSharePct !== null && h.exitSharePct >= 10) flags.push('hard_to_exit')
  if (h.change24hPct !== null && h.change24hPct <= -30) flags.push('dumping')
  return flags.length > 0 ? flags : ['ok']
}

function finalize(wallet: string, tier: WalletAuditResponse['tier'], source: WalletAuditResponse['source'], holdings: WalletHolding[], pnl: WalletAuditResponse['pnl']): WalletAuditResponse {
  holdings.sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1) || b.balance - a.balance)
  const risky = holdings.filter((h) => h.flags.some((f) => f === 'illiquid' || f === 'hard_to_exit' || f === 'dumping'))
  return {
    wallet,
    fetchedAt: new Date().toISOString(),
    tier,
    source,
    totalValueUsd: round(holdings.reduce((s, h) => s + (h.valueUsd ?? 0), 0), 2),
    holdingsCount: holdings.length,
    flaggedValueUsd: round(risky.reduce((s, h) => s + (h.valueUsd ?? 0), 0), 2),
    flaggedCount: risky.length,
    unpricedCount: holdings.filter((h) => h.flags.includes('unpriced')).length,
    skrBalance: holdings.find((h) => h.mint === SKR_MINT)?.balance ?? 0,
    holdings: holdings.slice(0, 80),
    pnl,
    attribution: ATTRIBUTION,
  }
}

function holdingOf(base: Omit<WalletHolding, 'exitSharePct' | 'flags'>): WalletHolding {
  const exitSharePct = base.valueUsd !== null && base.liquidityUsd !== null && base.liquidityUsd > 0 ? round((base.valueUsd / base.liquidityUsd) * 100, 2) : null
  return { ...base, exitSharePct, flags: flagsFor({ ...base, exitSharePct }) }
}

function pnlOf(res: UpstreamResult<Json>): WalletAuditResponse['pnl'] {
  if (!res.ok) return null
  const a: Json = res.data?.data?.attributes ?? {}
  const stats: Json[] = Array.isArray(a.token_stats) ? a.token_stats : []
  const tokens: WalletPnlToken[] = stats.slice(0, 20).map((row) => ({
    mint: String(row.address ?? row.token_address ?? addressFromId(row.id) ?? ''),
    symbol: String(row.symbol ?? '').trim() || '???',
    realizedPnlUsd: num(row.realized_pnl_usd),
    unrealizedPnlUsd: num(row.unrealized_pnl_usd),
    buyUsd: num(row.total_buy_usd),
    sellUsd: num(row.total_sell_usd),
  }))
  return { realizedUsd: num(a.total_realized_pnl_usd), unrealizedUsd: num(a.total_unrealized_pnl_usd), tokensTraded: num(a.total_tokens), tokens }
}

interface CoinGeckoAudit {
  /** Null when the balances did not come back: the audit then falls back to Solana RPC. */
  audit: WalletAuditResponse | null
  pnl: WalletAuditResponse['pnl']
  balancesState: SourceState
  pnlState: SourceState
}

/** Analyst plan: CoinGecko's wallet endpoints return priced balances and realised PnL directly. */
async function fromCoinGecko(ctx: Ctx, wallet: string): Promise<CoinGeckoAudit> {
  const [balRes, pnlRes] = await Promise.all([
    ctx.cg.get<Json>(`/onchain/wallets/${wallet}/balances`, { ttl: 60, analystOnly: true, query: { networks: 'solana', per_page: 100 } }),
    // An audit is asked for deliberately and the trading record is half of it: worth a longer wait than a scan's optional sources.
    withDeadline(ctx.cg.get<Json>(`/onchain/wallets/${wallet}/pnl`, { ttl: 300, analystOnly: true, query: { networks: 'solana', per_page: 50 } }), Math.max(ctx.sourceTimeoutMs, PNL_DEADLINE_MS), FAILED),
  ])
  // "Not on this plan" and "did not answer this time" are different stories for the app to tell.
  const pnl = pnlOf(pnlRes)
  const states = { balancesState: stateOf(balRes), pnlState: stateOf(pnlRes) }
  if (!balRes.ok) return { audit: null, pnl, ...states }
  const rows: Json[] = Array.isArray(balRes.data?.data?.attributes?.balances) ? balRes.data.data.attributes.balances : []
  const holdings: WalletHolding[] = []
  for (const row of rows) {
    const isNative = row?.token_type === 'native'
    const mint = isNative ? WRAPPED_SOL_MINT : String(row?.address ?? '')
    if (!isSolanaAddress(mint)) continue
    const balance = num(row.balance) ?? 0
    if (!(balance > 0)) continue
    holdings.push(
      holdingOf({
        mint,
        symbol: String(row.symbol ?? '').trim() || shortAddress(mint),
        name: String(row.name ?? '').trim() || 'Unknown token',
        imageUrl: cleanImage(row.image_url),
        isNative,
        balance,
        priceUsd: num(row.price_usd),
        valueUsd: num(row.value_usd),
        change24hPct: num(row.h24_price_change_percentage),
        liquidityUsd: num(row.total_reserve_in_usd),
      }),
    )
  }

  // The wallet endpoint carries no token artwork. One batched lookup adds it for the largest holdings;
  // it is cosmetic, so it gets a short deadline and the audit goes out without it if CoinGecko is slow.
  const artless = [...holdings]
    .sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1))
    .filter((holding) => holding.imageUrl === null)
    .slice(0, MULTI_CHUNK)
  if (artless.length > 0) {
    const mints = [...new Set(artless.map((holding) => holding.mint))].sort()
    const art = await withDeadline(ctx.cg.get<Json>(`${NET}/tokens/multi/${mints.join(',')}`, { ttl: 900 }), ARTWORK_DEADLINE_MS, FAILED)
    if (art.ok) {
      const images = new Map<string, string | null>()
      for (const row of (Array.isArray(art.data?.data) ? art.data.data : []) as Json[]) {
        if (row?.attributes?.address) images.set(String(row.attributes.address), cleanImage(row.attributes.image_url))
      }
      for (const holding of artless) holding.imageUrl = images.get(holding.mint) ?? null
    }
  }

  return { audit: finalize(wallet, ctx.cg.tier, 'coingecko', holdings, pnl), pnl, ...states }
}

/** Demo plan: read balances from Solana directly, then price them with CoinGecko's multi-token endpoint. */
async function fromRpc(ctx: Ctx, wallet: string): Promise<WalletAuditResponse> {
  const onchain = await memo(`wallet:${wallet}`, 30_000, () => fetchWalletTokens(ctx.env, ctx.fetchFn, wallet), (v) => v !== null)
  if (!onchain) throw new HttpError(503, 'Solana RPC is temporarily unavailable. Try again shortly.', 'rpc_unavailable')

  const unranked = PRICE_FIRST_MINTS.length
  const tokens = [...onchain.tokens].sort((a, b) => (PRICE_FIRST_RANK.get(a.mint) ?? unranked) - (PRICE_FIRST_RANK.get(b.mint) ?? unranked) || b.balance - a.balance)
  // SOL, then the majors this wallet holds, then the largest raw balances. Whatever does not fit is still
  // listed (unpriced), so the holdings count stays true.
  const mints = [...new Set([WRAPPED_SOL_MINT, ...tokens.map((t) => t.mint)])].slice(0, MAX_PRICED_MINTS)
  const looked = new Set(mints)

  const chunks: string[][] = []
  for (let k = 0; k < mints.length; k += MULTI_CHUNK) chunks.push(mints.slice(k, k + MULTI_CHUNK))
  const results = await Promise.all(chunks.map((chunk) => ctx.cg.get<Json>(`${NET}/tokens/multi/${chunk.join(',')}`, { ttl: 60, query: { include: 'top_pools' } })))

  const info = new Map<string, Json>()
  const poolChange = new Map<string, number | null>()
  let anyOk = false
  for (const res of results) {
    if (!res.ok) continue
    anyOk = true
    for (const pool of (Array.isArray(res.data?.included) ? res.data.included : []) as Json[]) {
      if (pool?.type === 'pool') poolChange.set(String(pool.id), num(pool.attributes?.price_change_percentage?.h24))
    }
    for (const row of (Array.isArray(res.data?.data) ? res.data.data : []) as Json[]) {
      const a = row?.attributes
      if (!a?.address) continue
      const topPoolId = row.relationships?.top_pools?.data?.[0]?.id
      info.set(String(a.address), { ...a, change24h: topPoolId ? (poolChange.get(String(topPoolId)) ?? null) : null })
    }
  }
  if (!anyOk && results.some((r) => !r.ok && r.state === 'rate_limited')) {
    throw new HttpError(503, 'CoinGecko rate limit reached. Try again in a minute.', 'rate_limited')
  }

  const holdings: WalletHolding[] = []
  const sol = onchain.lamports / 1e9
  if (sol > 0) {
    const a = info.get(WRAPPED_SOL_MINT)
    const price = num(a?.price_usd)
    holdings.push(
      holdingOf({
        mint: WRAPPED_SOL_MINT,
        symbol: 'SOL',
        name: 'Solana',
        imageUrl: cleanImage(a?.image_url),
        isNative: true,
        balance: round(sol, 6),
        priceUsd: price,
        valueUsd: price !== null ? round(sol * price, 2) : null,
        change24hPct: num(a?.change24h),
        liquidityUsd: num(a?.total_reserve_in_usd),
      }),
    )
  }
  for (const token of tokens) {
    const a = info.get(token.mint)
    const price = num(a?.price_usd)
    holdings.push(
      holdingOf({
        mint: token.mint,
        symbol: String(a?.symbol ?? '').trim() || shortAddress(token.mint),
        name: String(a?.name ?? '').trim() || (looked.has(token.mint) ? 'Unknown token' : 'Not priced: past the audit limit'),
        imageUrl: cleanImage(a?.image_url),
        isNative: false,
        balance: token.balance,
        priceUsd: price,
        valueUsd: price !== null ? round(token.balance * price, 2) : null,
        change24hPct: num(a?.change24h),
        liquidityUsd: a ? (num(a.total_reserve_in_usd) ?? 0) : null,
      }),
    )
  }
  return finalize(wallet, ctx.cg.tier, 'solana-rpc', holdings, null)
}

export async function buildWalletAudit(ctx: Ctx, wallet: string): Promise<WalletAuditResponse> {
  if (!isSolanaAddress(wallet)) throw new HttpError(400, 'Not a valid Solana wallet address', 'bad_wallet')
  return memo(`audit:${wallet}`, 20_000, async () => {
    const cg = await fromCoinGecko(ctx, wallet)
    // Balances from the chain still carry CoinGecko's trading record when that call answered.
    const audit = cg.audit ?? { ...(await fromRpc(ctx, wallet)), pnl: cg.pnl }
    return { ...audit, balancesState: cg.balancesState, pnlState: cg.pnlState }
  })
}

/** SKR balance straight from the chain — used for the SKR holder perk. Only real answers are cached. */
export async function fetchSkrBalance(ctx: Ctx, wallet: string): Promise<number> {
  return memo(`skr:${wallet}`, 120_000, async () => {
    const res = await rpcCall<{ value: Array<{ account: { data: { parsed: { info: { tokenAmount: { uiAmount: number | null } } } } } }> }>(
      ctx.env,
      ctx.fetchFn,
      'getTokenAccountsByOwner',
      [wallet, { mint: SKR_MINT }, { encoding: 'jsonParsed', commitment: 'confirmed' }],
      { cluster: 'mainnet', timeoutMs: 5000 },
    )
    // An unreadable balance is an error, not zero: holders must not lose their perk to an RPC hiccup.
    if ('error' in res || !Array.isArray(res.result?.value)) throw new HttpError(503, 'Could not verify your SKR balance right now. Try again shortly.', 'skr_unverified')
    return res.result.value.reduce((sum, row) => sum + (row?.account?.data?.parsed?.info?.tokenAmount?.uiAmount ?? 0), 0)
  })
}
