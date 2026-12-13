import type { LpEvidence, LpExitCheck, LpExitStatus } from './contract.ts'
import { memo, type Ctx } from './ctx.ts'
import type { PoolView } from './pools.ts'
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM, base64ToBytes, bytesEqual, decodeBase58, encodeBase58, findProgramAddress, isOnEd25519Curve, rpcCall } from './solana.ts'
import { num, round, shortAddress, withDeadline } from './util.ts'

/**
 * "Can the liquidity be pulled in one transaction?"
 *
 * Evidence shown beside the X-Ray, never scored. Each answer names where it was read:
 * - PumpSwap pools: the pool account on chain. Withdrawals are priced against the pool's own `lp_supply` counter,
 *   which burning LP tokens does not lower, so every share is measured against that counter: what the creator wallet
 *   holds, and how much of the LP no longer exists (burned). A pool pump.fun's graduation created has pump.fun's
 *   `pool-authority` PDA as its creator: its launch LP was never given to a wallet.
 * - Concentrated-liquidity pools hold liquidity in separate positions, not one LP token: no lock figure applies.
 * - Other pools: CoinGecko's `locked_liquidity_percentage` (locked or burned LP), when it reports one.
 * - Launchpad bonding curves have no LP tokens until they graduate.
 * Anything else is "not checked". Nothing is inferred from silence.
 */

type Json = Record<string, any>

const NET = '/onchain/networks/solana'
/** pump.fun's bonding-curve program: it derives the graduation pool's authority. */
export const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'
/** PumpSwap, pump.fun's AMM. */
export const PUMPSWAP_PROGRAM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA'
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
/** Anchor discriminator of PumpSwap's `Pool` account. */
const POOL_DISCRIMINATOR = new Uint8Array([0xf1, 0x9a, 0x6d, 0x04, 0x11, 0xb1, 0x6d, 0xbc])
/** Bytes up to and including `lp_supply` in the `Pool` layout. */
const POOL_MIN_LENGTH = 211
/** PumpSwap keeps this much of the LP counter locked forever: a counter at or below it means an emptied pool. */
const POOL_LOCKED_MINIMUM = 100n

/** CoinGecko DEX ids whose pools are launch bonding curves: no LP tokens exist until the token graduates. */
const BONDING_CURVES: Record<string, string> = {
  'pump-fun': 'pump.fun',
  'meteora-dbc': 'Meteora Dynamic Bonding Curve',
  'raydium-launchlab': 'Raydium LaunchLab',
  'letsbonk-fun': 'LetsBonk',
  moonshot: 'Moonshot',
  'boop-fun': 'Boop.fun',
  moonit: 'Moonit',
  heaven: 'Heaven',
  'daos-fun': 'Daos.fun',
  wavebreak: 'Wavebreak',
  'token-mill': 'Token Mill',
  'printr-v2': 'Printr',
  memefun: 'Meme.fun',
  'virtuals-solana': 'Virtuals',
  'bags-fm': 'Bags (Meteora Dynamic Bonding Curve)',
}

/** CoinGecko DEX ids whose every pool is concentrated liquidity (checked against the pools' owner programs on chain). */
const CL_DEXES: Record<string, string> = {
  defituna: 'DefiTuna Fusion',
  orca: 'Orca Whirlpools',
  'raydium-clmm': 'Raydium CLMM',
  byreal: 'Byreal CLMM',
  'meteora-dlmm-pro': 'Meteora DLMM Pro',
  'saros-dlmm': 'Saros DLMM',
  'pancakeswap-v3-solana': 'PancakeSwap v3',
}
/** CoinGecko's `meteora` id lists DLMM pools (concentrated) and older DAMM pools (LP tokens) alike: the owner decides. */
const DAMM_V1_PROGRAM = 'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB'
const LP_FIGURE_DEXES = new Set(['raydium', 'meteora-damm-v2'])
const CL_PROGRAMS: Record<string, string> = {
  fUSioN9YKKSa3CUC2YUc4tPkHJ5Y6XW1yz8y6F7qWz9: 'DefiTuna Fusion',
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: 'Meteora DLMM',
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: 'Orca Whirlpools',
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: 'Raydium CLMM',
}

/** At or above this share locked or burned, nobody can take the liquidity out at once. */
const LOCKED_PCT = 95
/** At or above this share, the creator wallet controls most of the pool. */
const MAJORITY_PCT = 50

/** Answers that cannot change on their own (a burn, a curve, an emptied pool) are kept this long per isolate. */
const STABLE_CACHE_MS = 10 * 60_000
/** Everything else is read again after a minute, so a pull shows up quickly. */
const CACHE_MS = 60_000
const STABLE: ReadonlySet<LpExitStatus> = new Set<LpExitStatus>(['locked', 'curve', 'withdrawn'])
const RPC_TIMEOUT_MS = 4000

export interface PumpSwapPool {
  creator: Uint8Array
  baseMint: Uint8Array
  quoteMint: Uint8Array
  lpMint: Uint8Array
  /** The pool's own LP counter: withdrawals are priced against it. Burning LP tokens does not lower it. */
  lpSupply: bigint
}

/** Decodes a PumpSwap `Pool` account: 8-byte discriminator, bump (u8), index (u16), then the keys. */
export function decodePumpSwapPool(data: Uint8Array): PumpSwapPool | null {
  if (data.length < POOL_MIN_LENGTH || !bytesEqual(data.slice(0, 8), POOL_DISCRIMINATOR)) return null
  return {
    creator: data.slice(11, 43),
    baseMint: data.slice(43, 75),
    quoteMint: data.slice(75, 107),
    lpMint: data.slice(107, 139),
    lpSupply: new DataView(data.buffer, data.byteOffset + 203, 8).getBigUint64(0, true),
  }
}

/** pump.fun's graduation authority for a mint: the creator of every pool its migration opens on PumpSwap. */
export async function pumpPoolAuthority(mint: Uint8Array): Promise<string> {
  return (await findProgramAddress(['pool-authority', mint], PUMP_PROGRAM)).address
}

/** A share as text. Between 99% and 100% one decimal is kept and never rounded up: 99.97% reads 99.9%, not 100%. */
export function fmtPct(pct: number): string {
  if (pct >= 100) return '100%'
  if (pct >= 99) return `${(Math.floor(pct * 10) / 10).toFixed(1)}%`
  if (pct > 0 && pct < 0.05) return '<0.1%'
  return `${pct >= 10 ? Math.floor(pct) : round(pct, 1)}%`
}

/** `part / whole` in %, floored to 0.01 in integers. */
const sharePct = (part: bigint, whole: bigint): number => (whole <= 0n ? 0 : Number((part * 10_000n) / whole) / 100)

/** Status and summary from CoinGecko's locked share alone. */
function fromLockedShare(pct: number): { status: LpExitStatus; text: string } {
  if (pct >= LOCKED_PCT) return { status: 'locked', text: `CoinGecko: ${fmtPct(pct)} of the pool's LP is locked or burned.` }
  if (pct >= MAJORITY_PCT) return { status: 'partial', text: `CoinGecko: ${fmtPct(pct)} of the pool's LP is locked or burned; the rest can be withdrawn.` }
  return { status: 'unlocked', text: `CoinGecko: ${fmtPct(pct)} of the pool's LP is locked or burned; whoever holds the rest can withdraw it.` }
}

/** The evidence line for CoinGecko's figure: the raw field, so it does not repeat a summary built from it. */
const lockedEvidence = (pct: number): LpEvidence => ({ source: 'coingecko', text: `CoinGecko's pool record: locked_liquidity_percentage ${round(pct, 2)}.` })

/** Status from the on-chain burned share. */
const fromBurned = (burnedPct: number): LpExitStatus => (burnedPct >= LOCKED_PCT ? 'locked' : burnedPct >= MAJORITY_PCT ? 'partial' : 'unlocked')

/** CoinGecko's locked share for the pool: from the pool list when it carries it, else the pool's own record. */
async function lockedShare(ctx: Ctx, pool: PoolView): Promise<number | null> {
  const listed = num(pool.attrs.locked_liquidity_percentage)
  if (listed !== null) return listed
  const res = await ctx.cg.get<Json>(`${NET}/pools/${pool.address}`, { ttl: 300 })
  return res.ok ? num(res.data?.data?.attributes?.locked_liquidity_percentage) : null
}

interface OnchainRead {
  kind: 'pumpfun_graduation' | 'wallet' | 'program'
  creator: string
  /** The pool's LP counter is at its locked minimum: every LP token was redeemed. */
  drained: boolean
  /** Share of the pool's LP counter whose tokens no longer exist (burned); null when the LP mint was not read. */
  burnedPct: number | null
  /** Wallet creators only: share of the pool's LP counter in the wallet's associated LP accounts; null when not read. */
  creatorLpPct: number | null
}

type ChainAnswer = { read: OnchainRead } | { failed: string } | { notPumpSwap: true }

interface TokenAmountInfo {
  data?: { parsed?: { info?: Json } }
}

async function readPumpSwap(ctx: Ctx, pool: PoolView, mint: string): Promise<ChainAnswer> {
  const res = await rpcCall<{ value: { owner?: string; data?: [string, string] } | null }>(
    ctx.env,
    ctx.fetchFn,
    'getAccountInfo',
    [pool.address, { encoding: 'base64', dataSlice: { offset: 0, length: POOL_MIN_LENGTH }, commitment: 'confirmed' }],
    { cluster: 'mainnet', timeoutMs: RPC_TIMEOUT_MS },
  )
  if ('error' in res) return { failed: res.error }
  const account = res.result?.value
  if (!account?.data) return { failed: 'pool account not found' }
  if (account.owner !== PUMPSWAP_PROGRAM) return { notPumpSwap: true }
  const decoded = decodePumpSwapPool(base64ToBytes(account.data[0]))
  if (!decoded) return { failed: 'unexpected pool layout' }
  // The scanned token must be one side of the pool, or the account is not the pool CoinGecko meant.
  const sides = [encodeBase58(decoded.baseMint), encodeBase58(decoded.quoteMint)]
  if (!sides.includes(mint)) return { failed: 'pool does not trade this token' }

  const creator = encodeBase58(decoded.creator)
  const drained = decoded.lpSupply <= POOL_LOCKED_MINIMUM
  const kind: OnchainRead['kind'] =
    creator === (await pumpPoolAuthority(decoded.baseMint)) ? 'pumpfun_graduation' : isOnEd25519Curve(decoded.creator) ? 'wallet' : 'program'
  const read: OnchainRead = { kind, creator, drained, burnedPct: null, creatorLpPct: null }
  if (drained) return { read }

  // The LP mint's supply against the pool's counter gives the burned share. A wallet creator received the launch LP:
  // its associated LP accounts (both token programs; LP mints use Token-2022 today) say how much it can redeem now.
  const lpMint = encodeBase58(decoded.lpMint)
  const atas =
    kind === 'wallet'
      ? await Promise.all([TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map(async (program) => (await findProgramAddress([decoded.creator, decodeBase58(program), decoded.lpMint], ATA_PROGRAM)).address))
      : []
  const accounts = await rpcCall<{ value: Array<TokenAmountInfo | null> }>(ctx.env, ctx.fetchFn, 'getMultipleAccounts', [[lpMint, ...atas], { encoding: 'jsonParsed', commitment: 'confirmed' }], {
    cluster: 'mainnet',
    timeoutMs: RPC_TIMEOUT_MS,
  })
  if ('error' in accounts) return { read }
  const [mintInfo, ...ataInfos] = accounts.result?.value ?? []
  const supplyText = mintInfo?.data?.parsed?.info?.supply
  if (typeof supplyText !== 'string' || !/^\d+$/.test(supplyText)) return { read }
  const mintSupply = BigInt(supplyText)
  const burned = decoded.lpSupply > mintSupply ? decoded.lpSupply - mintSupply : 0n
  read.burnedPct = sharePct(burned, decoded.lpSupply)
  if (kind === 'wallet') {
    let held = 0n
    for (const info of ataInfos) {
      const amount = info?.data?.parsed?.info?.tokenAmount?.amount
      if (typeof amount === 'string' && /^\d+$/.test(amount)) held += BigInt(amount)
    }
    read.creatorLpPct = Math.min(100, sharePct(held, decoded.lpSupply))
  }
  return { read }
}

/** The owner program of a pool account, or null when it could not be read. One small read (no data). */
async function ownerOf(ctx: Ctx, address: string): Promise<string | null> {
  const res = await rpcCall<{ value: { owner?: string } | null }>(
    ctx.env,
    ctx.fetchFn,
    'getAccountInfo',
    [address, { encoding: 'base64', dataSlice: { offset: 0, length: 0 }, commitment: 'confirmed' }],
    { cluster: 'mainnet', timeoutMs: RPC_TIMEOUT_MS },
  )
  return 'error' in res ? null : (res.result?.value?.owner ?? null)
}

function notChecked(pool: LpExitCheck['pool'], why: string): LpExitCheck {
  return { status: 'not_checked', summary: `Not checked: ${why}`, pool, creator: null, creatorLpPct: null, lockedPct: null, evidence: [] }
}

/** Results built after an on-chain read failed: shown, but asked again next time instead of being kept. */
const transient = new WeakSet<LpExitCheck>()

/** Whether a result came from a failed or partial chain read, so no cache above this one should keep it either. */
export const isTransientExit = (check: LpExitCheck): boolean => transient.has(check)

/** The exit check for the X-Ray's main pool. Never throws. */
export async function lpExitCheck(ctx: Ctx, mint: string, pool: PoolView | null): Promise<LpExitCheck> {
  if (!pool) return notChecked(null, 'CoinGecko lists no pool for this token.')
  const ref: LpExitCheck['pool'] = { address: pool.address, dex: pool.dex, liquidityUsd: pool.reserveUsd }
  const keep = (check: LpExitCheck) => !transient.has(check) && (check.status !== 'not_checked' || check.lockedPct !== null)
  // Answers that cannot change on their own are kept for 10 minutes; the rest for a minute.
  return memo(
    `lp-exit-stable:${pool.address}`,
    STABLE_CACHE_MS,
    () =>
      memo(
        `lp-exit:${pool.address}`,
        CACHE_MS,
        () =>
          checkPool(ctx, mint, pool, ref).catch(() => {
            const failed = notChecked(ref, 'the pool could not be read.')
            transient.add(failed)
            return failed
          }),
        keep,
      ),
    (check) => keep(check) && STABLE.has(check.status),
  )
}

async function checkPool(ctx: Ctx, mint: string, pool: PoolView, ref: LpExitCheck['pool']): Promise<LpExitCheck> {
  const dexId = pool.dexId ?? ''
  const curve = BONDING_CURVES[dexId]
  if (curve) {
    return {
      status: 'curve',
      summary: `Launch curve (${curve}): there are no LP tokens to withdraw until it graduates.`,
      pool: ref,
      creator: null,
      creatorLpPct: null,
      lockedPct: null,
      evidence: [{ source: 'coingecko', text: `CoinGecko lists the main pool on ${curve}'s bonding curve.` }],
    }
  }

  // Concentrated liquidity: no single LP token, so neither a lock share nor one holder applies.
  const clDex = CL_DEXES[dexId]
  const owner = dexId === 'meteora' ? await withDeadline(ownerOf(ctx, pool.address).catch(() => null), RPC_TIMEOUT_MS + 1000, null) : null
  if (dexId === 'meteora' && !owner) {
    const failed = notChecked(ref, "the pool account's program could not be read on chain.")
    transient.add(failed)
    return failed
  }
  const clProgram = owner ? CL_PROGRAMS[owner] : undefined
  if (clDex || clProgram) {
    return {
      status: 'unclear',
      summary: 'This pool uses concentrated liquidity. Checking who can withdraw it requires inspecting the individual positions.',
      pool: ref,
      creator: null,
      creatorLpPct: null,
      lockedPct: null,
      evidence: [
        clProgram
          ? { source: 'solana-rpc', text: `On-chain: the pool account belongs to ${clProgram}, a concentrated-liquidity program.` }
          : { source: 'coingecko', text: `CoinGecko lists the main pool on ${clDex}, a concentrated-liquidity DEX.` },
      ],
    }
  }

  const isPumpSwap = dexId === 'pumpswap'
  if (!isPumpSwap && !LP_FIGURE_DEXES.has(dexId) && owner !== DAMM_V1_PROGRAM) {
    return {
      status: 'unclear', summary: `MintLens does not check lock status for ${pool.dex || dexId || 'this type of'} pools.`,
      pool: ref, creator: null, creatorLpPct: null, lockedPct: null, evidence: [],
    }
  }
  const [chain, lockedPct] = await Promise.all([
    isPumpSwap ? withDeadline<ChainAnswer>(readPumpSwap(ctx, pool, mint), 2 * RPC_TIMEOUT_MS + 1000, { failed: 'timed out' }) : Promise.resolve(null),
    withDeadline(lockedShare(ctx, pool).catch(() => null), ctx.sourceTimeoutMs, null),
  ])
  const evidence: LpEvidence[] = []
  const lockedClamped = lockedPct === null ? null : Math.max(0, Math.min(100, lockedPct))
  const locked = lockedClamped === null ? null : fromLockedShare(lockedClamped)
  const read = chain && 'read' in chain ? chain.read : null
  const chainFailed = !!chain && 'failed' in chain
  const creator: LpExitCheck['creator'] = read ? { address: read.creator, kind: read.kind } : null
  const result = (status: LpExitStatus, summary: string): LpExitCheck => {
    const check: LpExitCheck = {
      status,
      summary,
      pool: ref,
      creator,
      creatorLpPct: read?.kind === 'wallet' ? read.creatorLpPct : null,
      lockedPct: lockedPct === null ? null : round(lockedPct, 2),
      evidence,
    }
    // A read that failed on chain, or an LP mint that could not be read, is asked again next time.
    if (chainFailed || (read && !read.drained && read.burnedPct === null)) transient.add(check)
    return check
  }
  const withCoinGecko = () => {
    if (lockedClamped === null) return
    const line = lockedEvidence(lockedClamped)
    if (read?.burnedPct != null && lockedClamped >= read.burnedPct + 5) line.text += ' MintLens uses the on-chain burned share for this check.'
    evidence.push(line)
  }

  if (read) {
    const who = shortAddress(read.creator)
    evidence.push(
      read.kind === 'pumpfun_graduation'
        ? { source: 'solana-rpc', text: `On-chain: the pool's creator is pump.fun's graduation authority (${who}), not a wallet.` }
        : read.kind === 'wallet'
          ? { source: 'solana-rpc', text: `On-chain: the pool's creator is a wallet (${who}), which received its launch LP tokens.` }
          : { source: 'solana-rpc', text: `On-chain: the pool's creator (${who}) is a program account, but not pump.fun's graduation authority.` },
    )
    if (read.drained) {
      evidence.push({ source: 'solana-rpc', text: "On-chain: the pool's LP counter is down to the minimum PumpSwap keeps locked." })
      withCoinGecko()
      return result('withdrawn', 'On-chain: every withdrawable LP token has been redeemed. The liquidity has already been withdrawn.')
    }
    if (read.burnedPct !== null && read.burnedPct > 0) evidence.push({ source: 'solana-rpc', text: `On-chain: ${fmtPct(read.burnedPct)} of the pool's LP has been burned and can never be withdrawn.` })
    if (read.creatorLpPct !== null) evidence.push({ source: 'solana-rpc', text: `On-chain: the creator wallet holds ${fmtPct(read.creatorLpPct)} of the pool's LP.` })
    withCoinGecko()

    if (read.kind === 'wallet' && read.creatorLpPct !== null && read.creatorLpPct >= MAJORITY_PCT) {
      return result('pullable', `On-chain: the pool's creator wallet holds ${fmtPct(read.creatorLpPct)} of its LP and can withdraw that share in one transaction.`)
    }
    if (read.burnedPct !== null) {
      const status = fromBurned(read.burnedPct)
      const burned = fmtPct(read.burnedPct)
      const open = fmtPct(100 - read.burnedPct)
      if (read.kind === 'pumpfun_graduation') {
        return result(
          status,
          status === 'locked'
            ? `On-chain: pump.fun's graduation created this pool and ${burned} of its LP is burned. No wallet can pull the liquidity at once.`
            : `On-chain: pump.fun's graduation created this pool. ${open} of its LP remains outstanding. Some of that share may be held in lock programs.`,
        )
      }
      const held = read.kind === 'wallet' && read.creatorLpPct !== null ? ` The creator wallet holds ${fmtPct(read.creatorLpPct)}.` : ''
      const summary = status === 'locked'
        ? `On-chain: ${burned} of the pool's LP is burned.`
        : `On-chain: ${open} of the pool's LP remains outstanding. Some of that share may be held in lock programs.`
      return result(status, summary + held)
    }
    // The LP mint could not be read: CoinGecko's figure, if any, then say what is not known.
    if (locked) return result(locked.status, locked.text)
    return result(
      'unclear',
      read.kind === 'pumpfun_graduation'
        ? "On-chain: pump.fun's graduation created this pool. How much of its LP is burned could not be read."
        : read.kind === 'wallet'
          ? 'On-chain: a wallet created the pool. Its LP holdings could not be read.'
          : "On-chain: a program other than pump.fun's graduation created the pool. Its LP could not be read.",
    )
  }

  if (chainFailed) evidence.push({ source: 'solana-rpc', text: 'On-chain: the pool account could not be read.' })
  if (locked) {
    withCoinGecko()
    return result(locked.status, locked.text)
  }
  if (chainFailed) {
    const failed: LpExitCheck = { ...notChecked(ref, 'the pool account could not be read on chain, and CoinGecko reports no lock figure.'), evidence }
    transient.add(failed)
    return failed
  }
  return notChecked(ref, `CoinGecko reports no lock figure for this ${pool.dex} pool.`)
}
