import type { FlowWindow, PoolCard, PoolSummary, QuickRiskLevel } from './contract.ts'
import { addressFromId, ageHours, fmtUsd, num } from './util.ts'

type Json = Record<string, any>

export interface TokenRef {
  address: string
  symbol: string
  name: string
  imageUrl: string | null
  coingeckoCoinId: string | null
}

export interface PoolView {
  address: string
  name: string
  dex: string
  /** CoinGecko's id for the DEX (`pumpswap`, `pump-fun`, `orca`…), when the pool names one. */
  dexId?: string | null
  createdAt: string | null
  ageHours: number | null
  reserveUsd: number | null
  baseAddress: string | null
  quoteAddress: string | null
  base: TokenRef | null
  quote: TokenRef | null
  attrs: Json
}

export function cleanImage(url: unknown): string | null {
  if (typeof url !== 'string' || !/^https:\/\//.test(url)) return null
  if (/missing(_\w+)?\.png/i.test(url)) return null
  return url
}

function tokenRefOf(resource: Json | undefined): TokenRef | null {
  const a = resource?.attributes
  if (!a?.address) return null
  return {
    address: String(a.address),
    symbol: String(a.symbol ?? '').trim() || '???',
    name: String(a.name ?? '').trim() || 'Unknown token',
    imageUrl: cleanImage(a.image_url),
    coingeckoCoinId: typeof a.coingecko_coin_id === 'string' ? a.coingecko_coin_id : null,
  }
}

/** Parses a JSON:API pool list (`data` + `included`) into flat views. */
export function parsePools(payload: Json | null | undefined, now = Date.now()): PoolView[] {
  const data: Json[] = Array.isArray(payload?.data) ? payload.data : payload?.data ? [payload.data] : []
  const included: Json[] = Array.isArray(payload?.included) ? payload.included : []
  const tokens = new Map<string, Json>()
  const dexes = new Map<string, string>()
  for (const item of included) {
    if (item?.type === 'token') tokens.set(String(item.id), item)
    else if (item?.type === 'dex') dexes.set(String(item.id), String(item.attributes?.name ?? item.id))
  }

  const out: PoolView[] = []
  for (const pool of data) {
    const a: Json | undefined = pool?.attributes
    if (!a?.address) continue
    const baseId = pool.relationships?.base_token?.data?.id
    const quoteId = pool.relationships?.quote_token?.data?.id
    const dexId = pool.relationships?.dex?.data?.id
    out.push({
      address: String(a.address),
      name: String(a.name ?? ''),
      dex: dexes.get(String(dexId)) ?? prettifyDex(dexId),
      dexId: typeof dexId === 'string' && dexId ? dexId : null,
      createdAt: typeof a.pool_created_at === 'string' ? a.pool_created_at : null,
      ageHours: ageHours(a.pool_created_at, now),
      reserveUsd: num(a.reserve_in_usd),
      baseAddress: addressFromId(baseId),
      quoteAddress: addressFromId(quoteId),
      base: tokenRefOf(tokens.get(String(baseId))),
      quote: tokenRefOf(tokens.get(String(quoteId))),
      attrs: a,
    })
  }
  return out
}

function prettifyDex(id: unknown): string {
  if (typeof id !== 'string' || !id) return 'DEX'
  return id
    .split(/[-_]/)
    .map((p) => (p.length <= 4 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1)))
    .join(' ')
}

export function symbolsFromName(name: string): { base: string | null; quote: string | null } {
  const [base, rest] = name.split(' / ')
  const quote = rest ? rest.replace(/\s+\d+(\.\d+)?%$/, '').trim() : null
  return { base: base?.trim() || null, quote: quote || null }
}

/** True when `mint` is the base token of the pool (so buys/sells refer to it). */
export function isBaseOf(pool: PoolView, mint: string): boolean {
  return pool.baseAddress === mint
}

export function poolPriceFor(pool: PoolView, mint: string): number | null {
  return isBaseOf(pool, mint) ? num(pool.attrs.base_token_price_usd) : num(pool.attrs.quote_token_price_usd)
}

export function toPoolSummary(pool: PoolView, mint: string): PoolSummary {
  const base = isBaseOf(pool, mint)
  const other = base ? pool.quote : pool.base
  const names = symbolsFromName(pool.name)
  return {
    address: pool.address,
    name: pool.name,
    dex: pool.dex,
    createdAt: pool.createdAt,
    ageHours: pool.ageHours,
    liquidityUsd: pool.reserveUsd,
    volume24hUsd: num(pool.attrs.volume_usd?.h24),
    priceUsd: poolPriceFor(pool, mint),
    change24h: base ? num(pool.attrs.price_change_percentage?.h24) : null,
    quoteSymbol: other?.symbol ?? (base ? names.quote : names.base),
  }
}

type WindowKey = 'm5' | 'h1' | 'h6' | 'h24'

/** Sums one trading window across pools, flipping buys/sells where `mint` is the quote token. */
export function aggregateFlow(pools: PoolView[], mint: string, window: WindowKey): FlowWindow | null {
  let any = false
  const total: FlowWindow = { buys: 0, sells: 0, buyers: 0, sellers: 0, volumeUsd: null }
  for (const pool of pools) {
    const tx = pool.attrs.transactions?.[window]
    if (!tx) continue
    any = true
    const flip = !isBaseOf(pool, mint)
    total.buys += Number((flip ? tx.sells : tx.buys) ?? 0)
    total.sells += Number((flip ? tx.buys : tx.sells) ?? 0)
    total.buyers += Number((flip ? tx.sellers : tx.buyers) ?? 0)
    total.sellers += Number((flip ? tx.buyers : tx.sellers) ?? 0)
    const vol = num(pool.attrs.volume_usd?.[window])
    if (vol !== null) total.volumeUsd = (total.volumeUsd ?? 0) + vol
  }
  return any ? total : null
}

export function quickRisk(pool: PoolView): { level: QuickRiskLevel; reasons: string[] } {
  const found: { text: string; level: 'high' | 'warn' }[] = []
  let level: QuickRiskLevel = 'ok'
  const flag = (text: string, to: 'high' | 'warn') => {
    found.push({ text, level: to })
    if (to === 'high' || level === 'ok') level = to
  }
  const liq = pool.reserveUsd
  const tx = pool.attrs.transactions?.h24
  const fdv = num(pool.attrs.fdv_usd)

  if (liq === null || liq < 5_000) flag(liq === null ? 'No liquidity data' : `Liquidity ${fmtUsd(liq)}`, 'high')
  else if (liq < 25_000) flag(`Thin liquidity ${fmtUsd(liq)}`, 'warn')
  if (pool.ageHours !== null && pool.ageHours < 1) flag('Minutes old', 'warn')
  else if (pool.ageHours !== null && pool.ageHours < 24) flag('Under a day old', 'warn')
  if (tx) {
    const buys = Number(tx.buys ?? 0)
    const sells = Number(tx.sells ?? 0)
    const zeroSells = buys >= 30 && sells === 0
    if (zeroSells) flag('Zero sells', 'high')
    else if (buys + sells >= 20 && sells / (buys + sells) >= 0.8) flag('Heavy selling', 'warn')
    // The full scan's line on distinct wallets: plenty of buyers, (almost) nobody who managed to sell. Wash-traded
    // and honeypot launches look like this while their trade counts still look two-sided.
    const buyers = num(tx.buyers)
    const sellers = num(tx.sellers)
    if (!zeroSells && buyers !== null && sellers !== null && buyers >= 200 && sellers / buyers < 0.05) {
      const text = `${sellers.toLocaleString('en-US')} seller${sellers === 1 ? '' : 's'} vs ${buyers.toLocaleString('en-US')} buyers`
      flag(text, sellers / buyers < 0.02 ? 'high' : 'warn')
    }
  }
  // Same guard as the full scan: a listed token, or one with real depth, is not flagged for its valuation.
  const listed = pool.base?.coingeckoCoinId != null
  if (!listed && fdv !== null && liq !== null && liq > 0 && liq < 250_000 && fdv / liq >= 500) {
    const ratio = fdv / liq
    flag(ratio >= 10_000 ? 'FDV over 10,000× liquidity' : `FDV ${Math.round(ratio).toLocaleString('en-US')}× liquidity`, 'warn')
  }
  const h1 = num(pool.attrs.price_change_percentage?.h1)
  if (h1 !== null && h1 <= -40) flag(`${Math.round(h1)}% in 1h`, 'high')
  // A card shows three reasons: the ones that made it high risk come first, so none of them is cut off.
  const reasons = [...found.filter((r) => r.level === 'high'), ...found.filter((r) => r.level !== 'high')].map((r) => r.text)
  return { level, reasons: reasons.slice(0, 3) }
}

export function toPoolCard(pool: PoolView): PoolCard | null {
  if (!pool.baseAddress) return null
  const names = symbolsFromName(pool.name)
  const change = pool.attrs.price_change_percentage ?? {}
  const tx = pool.attrs.transactions?.h24
  return {
    poolAddress: pool.address,
    name: pool.name,
    dex: pool.dex,
    token: {
      address: pool.baseAddress,
      symbol: pool.base?.symbol ?? names.base ?? '???',
      name: pool.base?.name ?? names.base ?? 'Unknown token',
      imageUrl: pool.base?.imageUrl ?? null,
    },
    quoteSymbol: pool.quote?.symbol ?? names.quote,
    priceUsd: num(pool.attrs.base_token_price_usd),
    change: { m5: num(change.m5), h1: num(change.h1), h6: num(change.h6), h24: num(change.h24) },
    volume24hUsd: num(pool.attrs.volume_usd?.h24),
    liquidityUsd: pool.reserveUsd,
    fdvUsd: num(pool.attrs.fdv_usd),
    ageHours: pool.ageHours,
    tx24h: tx ? { buys: Number(tx.buys ?? 0), sells: Number(tx.sells ?? 0) } : null,
    quickRisk: quickRisk(pool),
  }
}

/** One card per base token, keeping the deepest pool; preserves the upstream ranking. */
export function dedupeByToken(cards: PoolCard[]): PoolCard[] {
  const best = new Map<string, PoolCard>()
  const order: string[] = []
  for (const card of cards) {
    const prev = best.get(card.token.address)
    if (!prev) {
      best.set(card.token.address, card)
      order.push(card.token.address)
    } else if ((card.liquidityUsd ?? 0) > (prev.liquidityUsd ?? 0)) {
      best.set(card.token.address, card)
    }
  }
  return order.map((address) => best.get(address) as PoolCard)
}
