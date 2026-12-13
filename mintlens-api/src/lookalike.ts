import type { LookalikeCheck, LookalikeToken } from './contract.ts'
import { memo, type Ctx } from './ctx.ts'
import { tickerKey } from './market.ts'
import { parsePools, type PoolView, type TokenRef } from './pools.ts'
import { fmtUsd, num, round, shortAddress, withDeadline } from './util.ts'

/**
 * Lookalikes: other Solana tokens using the same ticker, ranked against the scanned one.
 *
 * Evidence shown beside the X-Ray, never scored. One CoinGecko pool search by ticker, one multi-token read for the
 * candidates' own liquidity figures and listing, and the GeckoTerminal score of the top few: at most 5 subrequests,
 * cached per ticker.
 *
 * Sharing a ticker is common and proves nothing on its own. Caution is raised only when the scanned token is not
 * listed on CoinGecko while a listed token holds the same ticker. "Original" is said only of a listed token that ranks
 * first. Everything else is neutral.
 */

type Json = Record<string, any>

const NET = '/onchain/networks/solana'
/** The same include list and cache life as the app's search (`buildSearch`), so the two share one cache entry. */
const SEARCH_INCLUDE = 'base_token,quote_token,dex'
const SEARCH_TTL = 60
/** Candidates read in the multi-token call: one call takes up to 30 addresses. */
const MAX_CANDIDATES = 12
/** GT Scores read for the top of the ranking (one `info` call each, cached for 5 minutes). */
const GT_SCORE_READS = 3
const RANKED_SHOWN = 6
const CACHE_MS = 10 * 60_000

export const LOOKALIKE_METHOD =
  "Solana tokens with the same ticker among the 20 pools CoinGecko's pool search returns, ranked by CoinGecko listing, then liquidity, then age. GT Score is shown for the top entries and is not used to rank."

/** Letters from other scripts that look like Latin ones, folded so "ВОNK" (Cyrillic В and О) matches "BONK". */
const HOMOGLYPHS: Record<string, string> = {
  // Cyrillic
  А: 'a', В: 'b', Е: 'e', К: 'k', М: 'm', Н: 'h', О: 'o', Р: 'p', С: 'c', Т: 't', У: 'y', Х: 'x', І: 'i', Ј: 'j', Ѕ: 's',
  а: 'a', е: 'e', к: 'k', м: 'm', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd',
  // Greek
  Α: 'a', Β: 'b', Ε: 'e', Ζ: 'z', Η: 'h', Ι: 'i', Κ: 'k', Μ: 'm', Ν: 'n', Ο: 'o', Ρ: 'p', Τ: 't', Υ: 'y', Χ: 'x',
  α: 'a', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u',
}

/** The comparison key: NFKC (full-width and styled letters), homoglyphs folded, then the search's ticker key. */
export const foldLookalike = (text: string): string => [...text.normalize('NFKC')].map((ch) => HOMOGLYPHS[ch] ?? ch).join('')
export const lookalikeKey = (text: string): string => tickerKey(foldLookalike(text))

interface Candidate extends LookalikeToken {
  /** Deepest pool reserve seen in the search: only orders which candidates the multi read covers. */
  poolReserveUsd: number | null
}

export interface ScannedToken {
  mint: string
  symbol: string
  name: string
  liquidityUsd: number | null
  ageHours: number | null
  gtScore: number | null
  listed: boolean
}

function collect(pools: PoolView[], key: string): Map<string, Candidate> {
  const out = new Map<string, Candidate>()
  const see = (token: TokenRef | null, pool: PoolView) => {
    if (!token || lookalikeKey(token.symbol) !== key) return
    const prev = out.get(token.address)
    const reserve = pool.reserveUsd
    if (!prev) {
      out.set(token.address, {
        mint: token.address,
        symbol: token.symbol,
        name: token.name,
        liquidityUsd: null,
        poolReserveUsd: reserve,
        ageHours: pool.ageHours,
        gtScore: null,
        listed: token.coingeckoCoinId !== null,
      })
      return
    }
    if (reserve !== null && (prev.poolReserveUsd === null || reserve > prev.poolReserveUsd)) prev.poolReserveUsd = reserve
    if (pool.ageHours !== null && (prev.ageHours === null || pool.ageHours > prev.ageHours)) prev.ageHours = pool.ageHours
    prev.listed ||= token.coingeckoCoinId !== null
  }
  for (const pool of pools) {
    see(pool.base, pool)
    see(pool.quote, pool)
  }
  for (const c of out.values()) if (c.ageHours !== null) c.ageHours = round(c.ageHours, 1)
  return out
}

/** Listed first, then deeper liquidity, then older. Unknown liquidity sorts last. */
export function rankLookalikes<T extends LookalikeToken>(list: T[]): T[] {
  return [...list].sort(
    (a, b) =>
      Number(b.listed) - Number(a.listed) ||
      (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1) ||
      (b.ageHours ?? -1) - (a.ageHours ?? -1) ||
      (a.mint < b.mint ? -1 : 1),
  )
}

/**
 * Keep the failed data source so the UI can distinguish a missing search from missing liquidity records.
 */
async function candidatesFor(ctx: Ctx, symbol: string, key: string): Promise<Candidate[] | 'search' | 'liquidity'> {
  const query = symbol.replace(/^\$+/, '').trim() || symbol
  const res = await ctx.cg.get<Json>('/onchain/search/pools', { ttl: SEARCH_TTL, query: { query, network: 'solana', include: SEARCH_INCLUDE, page: 1 } }).catch(() => null)
  if (!res?.ok || !Array.isArray(res.data?.data)) return 'search'
  const found = [...collect(parsePools(res.data), key).values()]
  // The deepest pools first, so the multi read covers the candidates most likely to lead.
  found.sort((a, b) => (b.poolReserveUsd ?? -1) - (a.poolReserveUsd ?? -1))
  const list = found.slice(0, MAX_CANDIDATES)
  if (list.length > 0) {
    const multi = await ctx.cg.get<Json>(`${NET}/tokens/multi/${list.map((c) => c.mint).join(',')}`, { ttl: 300 }).catch(() => null)
    if (!multi?.ok || !Array.isArray(multi.data?.data)) return 'liquidity'
    const byMint = new Map((multi.data.data as Json[]).map((row) => [String(row?.attributes?.address ?? ''), row?.attributes as Json]))
    for (const c of list) {
      const a = byMint.get(c.mint)
      const liquidity = num(a?.total_reserve_in_usd)
      c.liquidityUsd = liquidity === null ? null : round(liquidity, 2)
      if (typeof a?.coingecko_coin_id === 'string' && a.coingecko_coin_id) c.listed = true
    }
  }
  return list
}

const liquidityText = (usd: number | null) => (usd === null ? 'liquidity not reported' : `${fmtUsd(usd)} liquidity`)
const others = (n: number) => `${n} other Solana ${n === 1 ? 'token' : 'tokens'}`

/** Ranked first on its CoinGecko listing while another token reports more liquidity: said, not hidden. */
function richer(ranked: LookalikeToken[], scanned: Pick<ScannedToken, 'mint' | 'liquidityUsd'>): string {
  const deepest = ranked
    .filter((c) => c.mint !== scanned.mint && c.liquidityUsd !== null)
    .sort((a, b) => (b.liquidityUsd as number) - (a.liquidityUsd as number))[0]
  return deepest && scanned.liquidityUsd !== null && (deepest.liquidityUsd as number) > scanned.liquidityUsd
    ? `; ${shortAddress(deepest.mint)} reports more liquidity (${fmtUsd(deepest.liquidityUsd)})`
    : ''
}

const strip = ({ poolReserveUsd: _drop, ...token }: Candidate | (LookalikeToken & { poolReserveUsd?: number | null })): LookalikeToken => token

/** The lookalike check for a scanned token. Never throws. */
export async function lookalikeCheck(ctx: Ctx, scanned: ScannedToken): Promise<LookalikeCheck> {
  const symbol = scanned.symbol.trim()
  const key = lookalikeKey(symbol)
  const base = { symbol, count: 0, rank: null, leader: null, ranked: [], method: LOOKALIKE_METHOD }
  // A token without a ticker of its own is shown under its shortened address: nothing to search for.
  if (!symbol || symbol === shortAddress(scanned.mint) || key.length === 0) {
    return { ...base, status: 'not_checked', summary: 'Not checked: the token reports no ticker.' }
  }

  const found = await memo(`lookalike:${key}`, CACHE_MS, () => candidatesFor(ctx, foldLookalike(symbol), key).catch(() => 'unavailable' as const), Array.isArray)
  if (!Array.isArray(found)) {
    const source = found === 'liquidity' ? 'token liquidity records' : found === 'search' ? 'pool search' : 'token data'
    return { ...base, status: 'not_checked', summary: `Not checked: CoinGecko did not return the ${source}.` }
  }

  // The scanned token is ranked with its own X-Ray figures, whether or not the search returned it.
  // Its liquidity comes from the same multi-token read as the others when the search returned it, so the ranking
  // compares like with like (CoinGecko's single-token and multi-token figures can differ).
  const inSearch = found.find((c) => c.mint === scanned.mint)
  const self: Candidate = { ...scanned, liquidityUsd: inSearch?.liquidityUsd ?? scanned.liquidityUsd, poolReserveUsd: null }
  const rest = found.filter((c) => c.mint !== scanned.mint).map((c) => ({ ...c }))
  if (rest.length === 0) {
    return {
      ...base,
      status: 'unique',
      rank: 1,
      ranked: [strip(self)],
      summary: inSearch
        ? `No other Solana token with the exact ticker ${symbol} among the pools CoinGecko's search returned (it covers 20 pools).`
        : `CoinGecko's pool search returned no token with the exact ticker ${symbol}, so nothing was compared. It covers 20 pools only.`,
    }
  }
  const ranked = rankLookalikes([self, ...rest])

  // GT Scores for the top of the ranking. The scanned token's comes from its X-Ray.
  const reads = ranked.slice(0, GT_SCORE_READS).filter((c) => c.mint !== scanned.mint && c.gtScore === null)
  await Promise.all(
    reads.map(async (c) => {
      const res = await withDeadline(ctx.cg.get<Json>(`${NET}/tokens/${c.mint}/info`, { ttl: 300 }), ctx.sourceTimeoutMs, null)
      if (res?.ok) c.gtScore = num(res.data?.data?.attributes?.gt_score)
      if (c.gtScore !== null) c.gtScore = round(c.gtScore, 1)
    }),
  )

  const rank = ranked.findIndex((c) => c.mint === scanned.mint) + 1
  const count = rest.length
  const shown = ranked.slice(0, RANKED_SHOWN)
  if (!shown.some((c) => c.mint === scanned.mint)) shown[shown.length - 1] = self
  const top = ranked.find((c) => c.mint !== scanned.mint) as Candidate
  const listedOther = ranked.find((c) => c.mint !== scanned.mint && c.listed) ?? null
  const out = (status: LookalikeCheck['status'], leader: Candidate, summary: string): LookalikeCheck => ({
    ...base,
    status,
    count,
    rank,
    leader: strip(leader),
    ranked: shown.map(strip),
    summary,
  })

  if (self.listed) {
    // A token CoinGecko lists is never called a lookalike.
    if (rank === 1) return out('original', top, `Original: listed on CoinGecko and first of ${count + 1} Solana tokens with the ticker ${symbol}${richer(ranked, self)}.`)
    return out(
      'shared',
      top,
      `Shares the ticker ${symbol} with ${others(count)}; ${shortAddress(top.mint)} ranks first (${liquidityText(top.liquidityUsd)}${top.listed ? ', also listed on CoinGecko' : ''}).`,
    )
  }
  if (listedOther) {
    const nameKey = lookalikeKey(scanned.name)
    const sameName = nameKey !== '' && lookalikeKey(listedOther.name) === nameKey
    const olderAndDeeper = self.ageHours !== null && listedOther.ageHours !== null && self.ageHours > listedOther.ageHours
      && self.liquidityUsd !== null && listedOther.liquidityUsd !== null && self.liquidityUsd > listedOther.liquidityUsd
    const comparison = olderAndDeeper ? ` This token reports more liquidity (${fmtUsd(self.liquidityUsd)}) and older pools.` : ''
    return out(
      'lookalikes',
      listedOther,
      `This token is unlisted. CoinGecko lists ${shortAddress(listedOther.mint)} with the same ticker${sameName ? ' and name' : ''} (${liquidityText(listedOther.liquidityUsd)}). ${others(count)} ${count === 1 ? 'shares' : 'share'} the ticker ${symbol}.${comparison}`,
    )
  }
  const knownLiquidity = ranked.every((candidate) => candidate.liquidityUsd !== null)
  if (rank === 1) {
    const basis = knownLiquidity ? `Largest of ${count + 1} Solana tokens with the ticker ${symbol} by liquidity` : `Ranked first of ${count + 1} Solana tokens with the ticker ${symbol}. Some liquidity figures are missing`
    return out('largest', top, `${basis}; none is listed on CoinGecko.`)
  }
  return out('shared', top, `Shares the ticker ${symbol} with ${others(count)}; ${knownLiquidity ? 'the largest is' : 'the first-ranked is'} ${shortAddress(top.mint)} (${liquidityText(top.liquidityUsd)}). None is listed on CoinGecko.`)
}
