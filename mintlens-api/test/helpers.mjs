// Shared test harness: fixtures recorded from the live API plus a routable fake `fetch`.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resetMemoForTests } from '../src/ctx.ts'
import { encodeBase58, resetRpcStateForTests } from '../src/solana.ts'
import { resetMemoryStoreForTests } from '../src/store.ts'
import { resetUpstreamStateForTests } from '../src/upstream.ts'
import { resetRateLimitsForTests } from '../src/worker.ts'

export const SKR = 'SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3'
export const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'
export const WSOL = 'So11111111111111111111111111111111111111112'
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
export const SKR_POOL = 'VY1ZQXjqBwvuWgVfTfhqanJe96GGoQrX7xZZDrWPGiT'
/** A syntactically valid address CoinGecko has never heard of. */
export const GHOST = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T'
export const TEST_KEY = 'CG-test-secret-key-do-not-leak'

const dir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
const cache = new Map()
export function fixture(name) {
  if (!cache.has(name)) cache.set(name, JSON.parse(readFileSync(join(dir, name), 'utf8')))
  return structuredClone(cache.get(name))
}

export function resetAll() {
  resetUpstreamStateForTests()
  resetMemoForTests()
  resetMemoryStoreForTests()
  resetRateLimitsForTests()
  resetRpcStateForTests()
}

export function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

export const planError = () => jsonResponse({ status: { error_code: 10005, error_message: 'This request is limited to PRO API subscribers. Please upgrade your plan.' } }, 401)

// ── Synthetic Analyst-plan payloads, shaped after CoinGecko's official OpenAPI examples ──
const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString()

export const analystFixtures = {
  topHolders: () => ({
    data: {
      id: `solana_${SKR}`,
      type: 'top_holder',
      attributes: {
        last_updated_at: hoursAgo(1),
        holders: Array.from({ length: 12 }, (_, i) => ({
          rank: i + 1,
          address: encodeBase58(new Uint8Array(32).fill(i + 1)),
          label: i === 0 ? 'Staking Vault' : null,
          amount: String(1_000_000_000 / (i + 1)),
          percentage: String((24 / (i + 1)).toFixed(4)),
          value: String(9_000_000 / (i + 1)),
          realized_pnl_usd: i % 2 ? '1250.5' : '-310.2',
          unrealized_pnl_usd: '420.0',
        })),
      },
    },
  }),
  holdersChart: (first = 45_000, last = 46_239) => ({
    data: {
      id: 'chart',
      type: 'token_holder_chart',
      attributes: { token_holders_list: Array.from({ length: 8 }, (_, i) => [hoursAgo((7 - i) * 24), Math.round(first + ((last - first) * i) / 7)]) },
    },
  }),
  topTraders: (sellHeavy = false) => ({
    data: {
      id: 'traders',
      type: 'top_trader',
      attributes: {
        traders: Array.from({ length: 6 }, (_, i) => ({
          address: encodeBase58(new Uint8Array(32).fill(40 + i)),
          name: i === 0 ? 'smart.sol' : null,
          label: null,
          type: 'address',
          realized_pnl_usd: String(50_000 / (i + 1)),
          unrealized_pnl_usd: String(8_000 / (i + 1)),
          total_buy_usd: sellHeavy ? '1000' : '90000',
          total_sell_usd: sellHeavy ? '95000' : '40000',
          total_buy_count: 12,
          total_sell_count: 7,
        })),
      },
    },
  }),
  liquidityEvents: (removedUsd = 1200, addedUsd = 5000) => ({
    data: [
      { id: 'e1', type: 'liquidity_event', attributes: { kind: 'add', volume_in_usd: String(addedUsd), block_timestamp: hoursAgo(2), tx_hash: 'tx-add', tx_from_address: encodeBase58(new Uint8Array(32).fill(7)) } },
      { id: 'e2', type: 'liquidity_event', attributes: { kind: 'remove', volume_in_usd: String(removedUsd), block_timestamp: hoursAgo(3), tx_hash: 'tx-remove', tx_from_address: encodeBase58(new Uint8Array(32).fill(8)) } },
      { id: 'e3', type: 'liquidity_event', attributes: { kind: 'remove', volume_in_usd: '999999', block_timestamp: hoursAgo(90), tx_hash: 'tx-old', tx_from_address: encodeBase58(new Uint8Array(32).fill(9)) } },
    ],
  }),
  walletBalances: (wallet) => ({
    data: {
      id: wallet,
      type: 'wallet_balance',
      attributes: {
        total_value_usd: '1500',
        total_holdings: 3,
        balances: [
          { network: 'solana', address: null, token_type: 'native', name: 'Solana', symbol: 'SOL', decimals: 9, balance: '10', price_usd: '61', value_usd: '610', h24_price_change_percentage: '1.2', total_reserve_in_usd: '250000000' },
          { network: 'solana', address: SKR, token_type: 'spl', name: 'Seeker', symbol: 'SKR', decimals: 6, balance: '50000', price_usd: '0.0087', value_usd: '435', h24_price_change_percentage: '5.6', total_reserve_in_usd: '504000' },
          { network: 'solana', address: GHOST, token_type: 'spl', name: 'Rug Coin', symbol: 'RUG', decimals: 6, balance: '1000000', price_usd: '0.000455', value_usd: '455', h24_price_change_percentage: '-62', total_reserve_in_usd: '2100' },
        ],
      },
    },
  }),
  walletPnl: () => ({
    data: {
      id: 'pnl',
      type: 'wallet_pnl',
      attributes: {
        total_realized_pnl_usd: '820.5',
        total_unrealized_pnl_usd: '-140.25',
        total_tokens: 2,
        token_stats: [{ address: SKR, symbol: 'SKR', realized_pnl_usd: '900', unrealized_pnl_usd: '-40', total_buy_usd: '2000', total_sell_usd: '2900' }],
      },
    },
  }),
}

const SKR_MINT_ACCOUNT = {
  value: {
    owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    data: { parsed: { type: 'mint', info: { decimals: 6, supply: '10772278162964735', mintAuthority: '2MxP3zLy9PNegRAwSfG6WeErEiKoU8Ai8dLb6z3ECPrv', freezeAuthority: null } } },
  },
}

/**
 * Builds a fake `fetch`. Every outgoing request is recorded in `fn.calls`.
 *   cg(call)  → optional override for CoinGecko / GeckoTerminal requests (return a Response or undefined)
 *   rpc       → map of JSON-RPC method → (params, call) => result | { error }
 *   jupiter(call) → optional override for Jupiter requests
 */
export function mockFetch({ cg, rpc = {}, jupiter } = {}) {
  const calls = []
  const fn = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    const headers = Object.fromEntries(new Headers(init.headers ?? {}).entries())
    const call = { url: url.toString(), host: url.host, path: url.pathname, query: Object.fromEntries(url.searchParams), headers, method: init.method ?? 'GET', body: init.body ? String(init.body) : null }
    calls.push(call)

    if (/coingecko\.com$|geckoterminal\.com$/.test(url.host)) {
      const custom = cg ? await cg(call) : undefined
      if (custom) return custom
      return defaultCoinGecko(call)
    }
    if (url.host === 'lite-api.jup.ag' || url.host === 'api.jup.ag') {
      const custom = jupiter ? await jupiter(call) : undefined
      if (custom) return custom
      if (url.pathname.endsWith('/quote')) {
        const fx = fixture('jup_quote.json')
        if (call.query.inputMint === fx.outputMint && call.query.outputMint === fx.inputMint) {
          return jsonResponse({
            ...fx,
            inputMint: call.query.inputMint,
            outputMint: call.query.outputMint,
            inAmount: call.query.amount ?? fx.outAmount,
            outAmount: '99500000',
            otherAmountThreshold: '98505000',
            priceImpactPct: '0.005',
          })
        }
        return jsonResponse(fx)
      }
      if (url.pathname.endsWith('/swap')) return jsonResponse(fixture('jup_swap.json'))
      return jsonResponse({ error: 'not found' }, 404)
    }
    // Everything else is treated as a Solana JSON-RPC endpoint.
    const request = JSON.parse(call.body ?? '{}')
    call.rpcMethod = request.method
    call.rpcParams = request.params
    const handler = rpc[request.method] ?? defaultRpc[request.method]
    if (!handler) return jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } })
    const result = await handler(request.params, call)
    if (result && typeof result === 'object' && 'error' in result) return jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: result.error } })
    return jsonResponse({ jsonrpc: '2.0', id: 1, result })
  }
  fn.calls = calls
  fn.cgCalls = () => calls.filter((c) => /coingecko\.com$|geckoterminal\.com$/.test(c.host))
  return fn
}

const defaultRpc = {
  getAccountInfo: ([address]) => (address === SKR ? SKR_MINT_ACCOUNT : { value: null }),
  getTokenLargestAccounts: () => ({ error: 'Too many requests' }),
  getLatestBlockhash: () => ({ value: { blockhash: encodeBase58(new Uint8Array(32).fill(3)), lastValidBlockHeight: 123456 } }),
  getBalance: () => ({ value: 2_000_000_000 }),
  getTokenAccountsByOwner: () => ({ value: [] }),
  sendTransaction: () => encodeBase58(new Uint8Array(64).fill(5)),
}

function defaultCoinGecko(call) {
  const isPro = Boolean(call.headers['x-cg-pro-api-key'])
  const path = call.path.replace(/^\/api\/v[23]/, '').replace(/^\/onchain/, '')
  const net = '/networks/solana'

  const tokenMatch = new RegExp(`^${net}/tokens/([^/]+)(/.*)?$`).exec(path)
  if (tokenMatch && tokenMatch[1] !== 'multi') {
    const [, mint, rest = ''] = tokenMatch
    const prefix = mint === SKR ? 'fx_skr' : mint === BONK ? 'fx_bonk' : null
    if (rest === '/top_holders') return isPro ? jsonResponse(analystFixtures.topHolders()) : planError()
    if (rest === '/holders_chart') return isPro ? jsonResponse(analystFixtures.holdersChart()) : planError()
    if (rest === '/top_traders') return isPro ? jsonResponse(analystFixtures.topTraders()) : planError()
    if (!prefix) return jsonResponse({ errors: [{ status: '404', title: 'Not Found' }] }, 404)
    if (rest === '') return jsonResponse(fixture(`${prefix}_token.json`))
    if (rest === '/info') return jsonResponse(fixture(`${prefix}_info.json`))
    if (rest === '/pools') return jsonResponse(fixture(`${prefix}_pools.json`))
  }
  if (path.startsWith(`${net}/tokens/multi/`)) {
    const wanted = path.slice(`${net}/tokens/multi/`.length).split(',')
    const data = []
    for (const mint of wanted) {
      if (mint === SKR) data.push(fixture('fx_skr_token.json').data)
      if (mint === BONK) data.push(fixture('fx_bonk_token.json').data)
      if (mint === WSOL) data.push({ id: `solana_${WSOL}`, type: 'token', attributes: { address: WSOL, name: 'Wrapped SOL', symbol: 'SOL', decimals: 9, image_url: 'https://coin-images.coingecko.com/sol.png', price_usd: '61.0', total_reserve_in_usd: '250000000', volume_usd: { h24: '900000000' } }, relationships: { top_pools: { data: [] } } })
    }
    return jsonResponse({ data, included: [] })
  }
  if (/^\/networks\/solana\/pools\/[^/]+\/trades$/.test(path)) {
    const trades = fixture('fx_skr_trades.json')
    trades.data = trades.data.slice(0, 40)
    return jsonResponse(trades)
  }
  if (/^\/networks\/solana\/pools\/[^/]+\/liquidity_events$/.test(path)) return isPro ? jsonResponse(analystFixtures.liquidityEvents()) : planError()
  if (/^\/networks\/solana\/pools\/[^/]+\/ohlcv\//.test(path)) return jsonResponse(fixture('fx_skr_ohlcv.json'))
  if (path === `${net}/trending_pools`) return jsonResponse(fixture('fx_trending.json'))
  if (path === `${net}/new_pools`) return jsonResponse(fixture('fx_new.json'))
  if (path === '/pools/megafilter') return isPro ? jsonResponse(fixture('fx_trending.json')) : planError()
  if (path === '/search/pools') return jsonResponse(fixture('fx_search.json'))
  if (path === '/rwas/markets') return jsonResponse(fixture('live_rwa_markets.json'))
  const wallet = /^\/wallets\/([^/]+)\/(balances|pnl)$/.exec(path)
  if (wallet) {
    if (!isPro) return planError()
    return jsonResponse(wallet[2] === 'balances' ? analystFixtures.walletBalances(wallet[1]) : analystFixtures.walletPnl())
  }
  return jsonResponse({ errors: [{ status: '404', title: 'Not Found' }] }, 404)
}

/** A throwaway Ed25519 wallet for signing SIWS messages and transactions in tests. */
export async function makeWallet() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  const secret = new Uint8Array(64)
  secret.set(pkcs8.slice(pkcs8.length - 32), 0)
  secret.set(publicKey, 32)
  return {
    address: encodeBase58(publicKey),
    publicKey,
    secretBase58: encodeBase58(secret),
    sign: async (bytes) => new Uint8Array(await crypto.subtle.sign('Ed25519', pair.privateKey, bytes)),
  }
}

export function siwsMessage(wallet, challenge, overrides = {}) {
  const c = { ...challenge, ...overrides }
  return [
    `${c.domain} wants you to sign in with your Solana account:`,
    overrides.address ?? wallet.address,
    '',
    c.statement,
    '',
    `URI: ${c.uri}`,
    'Version: 1',
    'Chain ID: solana:devnet',
    `Nonce: ${c.nonce}`,
    `Issued At: ${c.issuedAt}`,
    `Expiration Time: ${c.expirationTime}`,
  ].join('\n')
}

export const b64 = (bytes) => Buffer.from(bytes).toString('base64')
