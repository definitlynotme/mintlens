import { memo, recall, remember, type Ctx } from './ctx.ts'
import type { SeekerProfileResponse as SeekerProfileContract } from './contract.ts'
import type { Env } from './env.ts'
import { TOKEN_2022_PROGRAM, base64ToBytes, bytesEqual, decodeBase58, encodeBase58, findProgramAddress, isSolanaAddress, rpcCall, sha256 } from './solana.ts'
import { getStore } from './store.ts'
import { HttpError } from './util.ts'
import { fetchSkrBalance } from './wallet.ts'

/*
 * Seeker identity, checked on the server as Solana Mobile recommends: "never decide entitlement
 * client-side". Ports of @solana-mobile/skr-genesis-token and @solana-mobile/skr-domain (both
 * Apache-2.0) to plain JSON-RPC, so the Worker keeps zero runtime dependencies.
 *
 *  - Seeker Genesis Token (SGT): one Token-2022 NFT per device. A mint is an SGT when both its
 *    TokenGroupMember group and its MetadataPointer point at the SGT group. The mint is the device id.
 *  - .skr names: the primary name first (two account reads), else the names the wallet holds
 *    (getProgramAccounts, which public RPCs may refuse; then only the primary name is known).
 *    A name is not proof of identity: show it next to the address.
 *
 * KV budget (Workers Free: 1,000 writes a day): a result is stored for 24 h only when the wallet
 * actually holds an SGT or a name, so looking up random addresses writes nothing. Everything else
 * lives in the isolate's memo for 6 h.
 */

export const SGT_GROUP = 'GT22s89nU4iWFkNXj1Bw6uYhJJWDRPpShHt4Bk8f99Te'
const ANS_PROGRAM = 'ALTNSZ46uaAUU7XUV6awvdorLGqAsPwa9shm7h4uP2FK'
const TLD_HOUSE_PROGRAM = 'TLDHkysf5pCnKsVA4gXpNvmy7psXLPEu4LAdDJthT9S'
const SKR_PARENT = 'F3A8kuikEiu6k2399oSJ1PWfcJYDHqpwoQ2e8psSDNuF'
const SKR_TLD_HOUSE = '4RKP4BEMu5sXBfXSH7xN2owtQrnAJvhhwtBBmj9JEYkA'
const NAME_HOUSE_PROGRAM = 'NH3uX6FtVE2fNREAioP7hm5RaozotZxeL6khU1EHx51'

const CACHE_TTL_SECONDS = 24 * 3600
const MEMO_TTL_MS = 6 * 3_600_000
/** An answer whose owned-name scan was refused is kept briefly only: the next scan may well answer. */
const PARTIAL_MEMO_TTL_MS = 10 * 60_000
const CACHE_VERSION = 1
/** SKR that unlocks the Seeker tier for wallets without an SGT (SKR_PERK_MIN_BALANCE, default 100). */
const DEFAULT_SKR_THRESHOLD = 100
export const SEEKER_ALERT_LIMIT = 25
export const FREE_TIER_ALERT_LIMIT = 5

export interface SgtHolding {
  /** The SGT mint: Solana Mobile's device identity. */
  mint: string
  memberNumber: number
}

export interface SkrNameInfo {
  /** `alice.skr`. */
  name: string
  /** True when the wallet picked it as its primary name. */
  primary: boolean
  /** How many other names the wallet holds (0 when the primary name was found, or the list could not be read). */
  others: number
}

/** What is stored per wallet: chain facts that change rarely. The SKR balance is read live. */
export interface SeekerIdentity {
  v: number
  wallet: string
  /** Null when Token-2022 accounts could not be read. */
  sgt: SgtHolding[] | null
  skrName: SkrNameInfo | null
  /**
   * `full`: the primary name and the owned names were read. `primary-only`: the owned-name scan was refused
   * (many public RPCs block getProgramAccounts), so only a primary name would show. `incomplete`: the primary
   * name could not be read; the answer may be missing it.
   */
  skrNameLookup: 'full' | 'primary-only' | 'incomplete'
  /** `chain`, or `test-allowlist` when SGT_TEST_WALLETS vouched for the wallet (development only). */
  sgtSource: 'chain' | 'test-allowlist'
  /**
   * Set when `sgt` is null only because the wallet holds more single-token Token-2022 accounts than are checked, and
   * none of those checked is an SGT. The chain was read; the answer is just too costly to finish. Never stored.
   */
  sgtCapped?: true
  checkedAt: string
}

export interface SeekerTier {
  level: 'seeker' | 'skr' | 'free'
  alertLimit: number
  reason: string
}

export interface SeekerProfileResponse extends Omit<SeekerIdentity, 'v'> {
  /** The device ids, for convenience: the SGT mints, by member number. */
  sgtMints: string[]
  /** Null when the balance could not be read right now. */
  skrBalance: number | null
  tier: SeekerTier
  /** True when the identity came from storage rather than a fresh chain read. */
  cached: boolean
}

type SeekerEnv = Env & { SGT_TEST_WALLETS?: string }

function testAllowlist(env: Env): Set<string> {
  return new Set(
    ((env as SeekerEnv).SGT_TEST_WALLETS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(isSolanaAddress),
  )
}

function skrThreshold(env: Env): number {
  const min = Number(env.SKR_PERK_MIN_BALANCE)
  return Number.isFinite(min) && min > 0 ? min : DEFAULT_SKR_THRESHOLD
}

// ── Seeker Genesis Token ─────────────────────────────────────────────────────

const MINT_ACCOUNT_TYPE_OFFSET = 165
const MINT_EXTENSIONS_OFFSET = 166
const EXT_METADATA_POINTER = 18
const EXT_TOKEN_GROUP_MEMBER = 23

const SGT_GROUP_BYTES = decodeBase58(SGT_GROUP)

/** The SGT fields of a raw Token-2022 mint account, or null when it is not an SGT. */
export function decodeSgtMint(data: Uint8Array): { memberNumber: number } | null {
  if (data.length < MINT_EXTENSIONS_OFFSET || data[MINT_ACCOUNT_TYPE_OFFSET] !== 1) return null
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  let groupMatches = false
  let metadataMatches = false
  let memberNumber: number | null = null
  let offset = MINT_EXTENSIONS_OFFSET
  while (offset + 4 <= data.length) {
    const type = view.getUint16(offset, true)
    const length = view.getUint16(offset + 2, true)
    const start = offset + 4
    const end = start + length
    if (type === 0 || end > data.length) break
    if (type === EXT_METADATA_POINTER && length === 64) metadataMatches = bytesEqual(data.subarray(start + 32, start + 64), SGT_GROUP_BYTES)
    else if (type === EXT_TOKEN_GROUP_MEMBER && length === 72) {
      groupMatches = bytesEqual(data.subarray(start + 32, start + 64), SGT_GROUP_BYTES)
      memberNumber = Number(view.getBigUint64(start + 64, true))
    }
    offset = end
  }
  return groupMatches && metadataMatches && memberNumber !== null ? { memberNumber } : null
}

/** How many Token-2022 mints of one wallet are checked for an SGT (3 requests of 100). */
const MAX_SGT_CANDIDATES = 300
/** A token account's mint (bytes 0..32) and amount (u64 LE at 64..72): all the SGT check needs of it. */
const TOKEN_ACCOUNT_SLICE = 72

/**
 * The SGTs a wallet holds, by member number. Null when the chain could not be read, or when the wallet holds more
 * single-token Token-2022 accounts than can be checked and none of those checked is an SGT (a definite "no" would
 * drop a stored record and give the free tier).
 */
export async function fetchSgtHoldings(ctx: Ctx, wallet: string): Promise<SgtHolding[] | null> {
  return (await scanSgtHoldings(ctx, wallet)).sgt
}

/** The base64 length of a TOKEN_ACCOUNT_SLICE-byte slice (72 bytes: 96 characters, no padding). */
const SLICE_BASE64_LENGTH = (TOKEN_ACCOUNT_SLICE / 3) * 4

/** Bytes 63..72 of a token account: true when the amount (bytes 64..72, u64 LE) is exactly 1. */
function isSingleToken(tail: Uint8Array): boolean {
  if (tail.length !== 9 || tail[1] !== 1) return false
  for (let i = 2; i < 9; i++) if (tail[i] !== 0) return false
  return true
}

/** `capped`: no SGT among the first MAX_SGT_CANDIDATES candidates, and more were left unchecked. */
async function scanSgtHoldings(ctx: Ctx, wallet: string): Promise<{ sgt: SgtHolding[] | null; capped: boolean }> {
  // Raw slices, not jsonParsed: a wallet with thousands of token accounts must stay well inside the CPU limit.
  const accounts = await rpcCall<{ value: Array<{ account?: { data?: [string, string] } }> }>(
    ctx.env,
    ctx.fetchFn,
    'getTokenAccountsByOwner',
    [wallet, { programId: TOKEN_2022_PROGRAM }, { encoding: 'base64', dataSlice: { offset: 0, length: TOKEN_ACCOUNT_SLICE }, commitment: 'confirmed' }],
    { cluster: 'mainnet', timeoutMs: 6000 },
  )
  if ('error' in accounts || !Array.isArray(accounts.result?.value)) return { sgt: null, capped: false }
  // An SGT is an NFT: only accounts holding exactly one token are candidates.
  const candidates: Uint8Array[] = []
  let overflow = false
  for (const row of accounts.result.value) {
    const data = row?.account?.data
    if (!Array.isArray(data) || typeof data[0] !== 'string' || data[0].length < SLICE_BASE64_LENGTH) return { sgt: null, capped: false }
    // Only the tail is decoded for every row: characters 84..96 are bytes 63..72, so the amount is bytes 1..9 of it.
    // The mint (the first 32 bytes) is decoded for candidates only.
    let mint: Uint8Array
    try {
      if (!isSingleToken(base64ToBytes(data[0].slice(84, SLICE_BASE64_LENGTH)))) continue
      if (candidates.length >= MAX_SGT_CANDIDATES) {
        overflow = true
        break
      }
      mint = base64ToBytes(data[0].slice(0, 44)).subarray(0, 32)
    } catch {
      return { sgt: null, capped: false }
    }
    candidates.push(mint)
  }
  if (candidates.length === 0) return { sgt: [], capped: false }
  // One request covers 100 mints; up to MAX_SGT_CANDIDATES are checked, in parallel requests.
  const held = [...new Set(candidates.map((mint) => encodeBase58(mint)))]
  const chunks: string[][] = []
  for (let i = 0; i < held.length; i += 100) chunks.push(held.slice(i, i + 100))
  const pages = await Promise.all(
    chunks.map((chunk) =>
      rpcCall<{ value: Array<{ owner?: string; data?: [string, string] } | null> }>(ctx.env, ctx.fetchFn, 'getMultipleAccounts', [chunk, { encoding: 'base64', commitment: 'confirmed' }], {
        cluster: 'mainnet',
        timeoutMs: 6000,
      }),
    ),
  )
  const mintAccounts: Array<{ owner?: string; data?: [string, string] } | null> = []
  for (const page of pages) {
    if ('error' in page || !Array.isArray(page.result?.value)) return { sgt: null, capped: false }
    mintAccounts.push(...page.result.value)
  }
  const out: SgtHolding[] = []
  mintAccounts.forEach((account, index) => {
    if (!account || account.owner !== TOKEN_2022_PROGRAM || !Array.isArray(account.data)) return
    try {
      const decoded = decodeSgtMint(base64ToBytes(account.data[0]))
      if (decoded) out.push({ mint: held[index], memberNumber: decoded.memberNumber })
    } catch {
      // Not base64: not an SGT.
    }
  })
  if (out.length === 0 && overflow) return { sgt: null, capped: true }
  return { sgt: out.sort((a, b) => a.memberNumber - b.memberNumber), capped: false }
}

// ── .skr names ───────────────────────────────────────────────────────────────

const MAIN_DOMAIN_DISCRIMINATOR = [109, 239, 227, 199, 98, 226, 66, 175]
const encoder = new TextEncoder()
const hashName = (name: string) => sha256(encoder.encode(`ALT Name Service${name}`))

function readString(data: Uint8Array, offset: number): [string, number] | null {
  if (offset + 4 > data.length) return null
  const length = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(offset, true)
  const end = offset + 4 + length
  if (end > data.length) return null
  return [new TextDecoder().decode(data.slice(offset + 4, end)), end]
}

async function accountData(ctx: Ctx, address: string): Promise<Uint8Array | null | 'error'> {
  const res = await rpcCall<{ value: { data?: [string, string] } | null }>(ctx.env, ctx.fetchFn, 'getAccountInfo', [address, { encoding: 'base64', commitment: 'confirmed' }], {
    cluster: 'mainnet',
    timeoutMs: 6000,
  })
  if ('error' in res) return 'error'
  const value = res.result?.value
  if (!value || !Array.isArray(value.data)) return null
  try {
    return base64ToBytes(value.data[0])
  } catch {
    return null
  }
}

/** The wallet's primary `.skr` name, after checking it still owns it. Null: none. Undefined: unreadable. */
export async function fetchPrimarySkrName(ctx: Ctx, wallet: string): Promise<string | null | undefined> {
  const { address: mainDomain } = await findProgramAddress(['main_domain', decodeBase58(wallet)], TLD_HOUSE_PROGRAM)
  const data = await accountData(ctx, mainDomain)
  if (data === 'error') return undefined
  if (!data || data.length < 40 || MAIN_DOMAIN_DISCRIMINATOR.some((byte, i) => data[i] !== byte)) return null
  const tld = readString(data, 40)
  const domain = tld && readString(data, tld[1])
  if (!tld || !domain || tld[0] !== '.skr') return null
  const label = domain[0].trim().toLowerCase()
  if (!label || label.includes('.')) return null

  // The MainDomain account is not updated when a name moves or expires: resolve it forward.
  const { address: nameAccount } = await findProgramAddress([await hashName(label), new Uint8Array(32), decodeBase58(SKR_PARENT)], ANS_PROGRAM)
  const record = await accountData(ctx, nameAccount)
  if (record === 'error') return undefined
  if (!record || record.length < 200) return null
  const view = new DataView(record.buffer, record.byteOffset, record.byteLength)
  if (encodeBase58(record.slice(8, 40)) !== SKR_PARENT) return null
  const expiresAt = view.getBigUint64(104, true)
  if (expiresAt !== 0n && expiresAt < BigInt(Math.floor(Date.now() / 1000))) return null
  const owner = encodeBase58(record.slice(40, 72))
  if (owner !== wallet) {
    // A name wrapped as an NFT is owned by its NFT record; the library does not resolve those either.
    return null
  }
  return `${label}.skr`
}

/** Every live `.skr` name the wallet holds, sorted. Undefined when the scan was refused (many public RPCs block it). */
/** Reverse records read per wallet. Each needs a PDA derivation (~0.5 ms of CPU), and a Worker request gets 10 ms. */
const MAX_REVERSE_LOOKUPS = 5

/**
 * The `.skr` names a wallet holds: the labels of at most {@link MAX_REVERSE_LOOKUPS} of them (sorted), and how many live
 * names it holds in all. Undefined when the RPC refused the scan.
 */
export async function fetchOwnedSkrNames(ctx: Ctx, wallet: string): Promise<{ names: string[]; total: number } | undefined> {
  const accounts = await rpcCall<Array<{ pubkey: string; account: { data: [string, string] } }>>(
    ctx.env,
    ctx.fetchFn,
    'getProgramAccounts',
    [
      ANS_PROGRAM,
      {
        commitment: 'confirmed',
        encoding: 'base64',
        dataSlice: { offset: 104, length: 8 },
        filters: [{ memcmp: { offset: 8, bytes: SKR_PARENT } }, { memcmp: { offset: 40, bytes: wallet } }],
      },
    ],
    { cluster: 'mainnet', timeoutMs: 8000 },
  )
  if ('error' in accounts || !Array.isArray(accounts.result)) return undefined
  const now = BigInt(Math.floor(Date.now() / 1000))
  const live = accounts.result.filter((row) => {
    try {
      const raw = base64ToBytes(row.account.data[0])
      if (raw.length < 8) return false
      const expiresAt = new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true)
      return expiresAt === 0n || expiresAt >= now
    } catch {
      return false
    }
  })
  if (live.length === 0) return { names: [], total: 0 }
  // Anyone can send names to a wallet: label only a few of them.
  const reverse = await Promise.all(live.slice(0, MAX_REVERSE_LOOKUPS).map(async (row) => (await findProgramAddress([await hashName(row.pubkey), decodeBase58(SKR_TLD_HOUSE), new Uint8Array(32)], ANS_PROGRAM)).address))
  const infos = await rpcCall<{ value: Array<{ data?: [string, string] } | null> }>(ctx.env, ctx.fetchFn, 'getMultipleAccounts', [reverse, { encoding: 'base64', commitment: 'confirmed' }], {
    cluster: 'mainnet',
    timeoutMs: 6000,
  })
  if ('error' in infos || !Array.isArray(infos.result?.value)) return undefined
  const names: string[] = []
  for (const account of infos.result.value) {
    if (!account || !Array.isArray(account.data)) continue
    try {
      const data = base64ToBytes(account.data[0])
      const end = data.indexOf(0, 200)
      const label = new TextDecoder().decode(data.slice(200, end === -1 ? undefined : end))
      if (label) names.push(`${label}.skr`)
    } catch {
      // Skipped, like the library does with a reverse record it cannot read.
    }
  }
  return { names: names.sort(), total: Math.max(live.length, names.length) }
}

/** Primary name first, then the names the wallet holds. */
async function lookUpSkrName(ctx: Ctx, wallet: string): Promise<{ skrName: SkrNameInfo | null; skrNameLookup: SeekerIdentity['skrNameLookup'] }> {
  const primary = await fetchPrimarySkrName(ctx, wallet).catch(() => undefined)
  if (primary) return { skrName: { name: primary, primary: true, others: 0 }, skrNameLookup: 'full' }
  const owned = await fetchOwnedSkrNames(ctx, wallet).catch(() => undefined)
  const first = owned?.names[0]
  const found = first ? { name: first, primary: false, others: Math.max(0, (owned?.total ?? 1) - 1) } : null
  if (primary === undefined) return { skrName: found, skrNameLookup: 'incomplete' }
  if (owned === undefined) return { skrName: null, skrNameLookup: 'primary-only' }
  return { skrName: found, skrNameLookup: 'full' }
}

// ── Identity, cached ─────────────────────────────────────────────────────────

const cacheKey = (wallet: string) => `seeker:v${CACHE_VERSION}:${wallet}`

/** True when an identity is worth a KV write: it holds something, and nothing was left unread. */
function worthStoring(identity: SeekerIdentity): boolean {
  if (identity.sgtSource !== 'chain' || identity.sgt === null || identity.skrNameLookup === 'incomplete') return false
  return identity.sgt.length > 0 || identity.skrName !== null
}

async function readCached(ctx: Ctx, wallet: string): Promise<SeekerIdentity | null> {
  try {
    const raw = await getStore(ctx.env).get(cacheKey(wallet))
    if (!raw) return null
    const parsed = JSON.parse(raw) as SeekerIdentity
    if (parsed?.v !== CACHE_VERSION || parsed.wallet !== wallet || Date.now() - Date.parse(parsed.checkedAt) > CACHE_TTL_SECONDS * 1000) return null
    return parsed
  } catch {
    return null
  }
}

/** The stored record as it is, however old, for comparing before a write. */
async function readStoredRaw(ctx: Ctx, wallet: string): Promise<SeekerIdentity | null> {
  try {
    const raw = await getStore(ctx.env).get(cacheKey(wallet))
    const parsed = raw ? (JSON.parse(raw) as SeekerIdentity) : null
    return parsed?.v === CACHE_VERSION && parsed.wallet === wallet ? parsed : null
  } catch {
    return null
  }
}

const sameFacts = (a: SeekerIdentity, b: SeekerIdentity) =>
  JSON.stringify([a.sgt, a.skrName, a.skrNameLookup]) === JSON.stringify([b.sgt, b.skrName, b.skrNameLookup])

/** A stored record younger than this is not rewritten when nothing changed. */
const REWRITE_AFTER_MS = 12 * 3600 * 1000

/**
 * Keeps storage in step with a fresh chain read after a sign-in: writes a holder's identity (skipped when the stored
 * one says the same and is under 12 h old). A partial scan updates the SGT and primary name while preserving a
 * previously known non-primary name. Only the signed-in path may update storage.
 */
async function persistIdentity(ctx: Ctx, wallet: string, identity: SeekerIdentity): Promise<SeekerIdentity | undefined> {
  if (identity.sgtSource !== 'chain' || identity.sgt === null) return
  const stored = await readStoredRaw(ctx, wallet)
  try {
    if (identity.skrNameLookup === 'primary-only') {
      // The owned-name scan was refused, but the primary name was read and there is none. A stored primary name is
      // therefore gone; any other stored name is unknown, not gone, and is kept. Only the SGT facts are updated otherwise.
      if (!stored) return
      const primaryGone = stored.skrName?.primary === true
      const merged: SeekerIdentity = primaryGone ? identity : { ...identity, skrName: stored.skrName, skrNameLookup: stored.skrNameLookup }
      if (worthStoring(merged)) {
        if (!sameFacts(stored, merged)) await getStore(ctx.env).put(cacheKey(wallet), JSON.stringify(merged), CACHE_TTL_SECONDS)
      } else {
        await getStore(ctx.env).delete(cacheKey(wallet))
      }
      return merged
    }
    if (identity.skrNameLookup !== 'full') return
    if (worthStoring(identity)) {
      if (stored && sameFacts(stored, identity) && Date.now() - Date.parse(stored.checkedAt) < REWRITE_AFTER_MS) return
      await getStore(ctx.env).put(cacheKey(wallet), JSON.stringify(identity), CACHE_TTL_SECONDS)
    } else if (stored) {
      await getStore(ctx.env).delete(cacheKey(wallet))
    }
  } catch (error) {
    console.error('mintlens-api seeker cache write failed:', error instanceof Error ? error.message : 'unknown')
  }
}

async function readChain(ctx: Ctx, wallet: string): Promise<SeekerIdentity> {
  const [scan, names] = await Promise.all([
    scanSgtHoldings(ctx, wallet).catch(() => ({ sgt: null, capped: false })),
    lookUpSkrName(ctx, wallet),
  ])
  return {
    v: CACHE_VERSION,
    wallet,
    sgt: scan.sgt,
    ...names,
    sgtSource: 'chain',
    ...(scan.capped ? { sgtCapped: true as const } : {}),
    checkedAt: new Date().toISOString(),
  }
}

/**
 * A wallet's SGTs and `.skr` name: from KV (24 h), the isolate memo (6 h), or the chain.
 * `refresh` skips both caches and brings storage up to date, as after a sign-in. Without it nothing is written.
 */
export async function seekerIdentity(ctx: Ctx, wallet: string, { refresh = false } = {}): Promise<{ identity: SeekerIdentity; cached: boolean }> {
  if (!isSolanaAddress(wallet)) throw new HttpError(400, 'wallet must be a Solana address', 'bad_wallet')
  const key = `seeker:${wallet}`
  let revalidate = refresh
  if (!refresh) {
    const local = recall<SeekerIdentity>(key)
    if (local && Date.now() - Date.parse(local.checkedAt) < PARTIAL_MEMO_TTL_MS) return withTestAllowlist(ctx.env, wallet, local, true)
    const stored = await readCached(ctx, wallet)
    if (stored && (!local || Date.parse(stored.checkedAt) > Date.parse(local.checkedAt))) {
      return withTestAllowlist(ctx.env, wallet, stored, true)
    }
    // A different isolate may have deleted a former holder's record after a fresh sign-in.
    if (local && (stored || !worthStoring(local))) return withTestAllowlist(ctx.env, wallet, local, true)
    // A still-live local memo must not short-circuit the chain read when KV lost a positive record.
    revalidate = Boolean(local)
  }
  let fresh = false
  const load = async () => {
    fresh = true
    return readChain(ctx, wallet)
  }
  // Full answers are remembered for 6 h; one whose owned-name scan was refused for 10 minutes; others not at all.
  const full = (identity: SeekerIdentity) => identity.sgt !== null && identity.skrNameLookup === 'full'
  const identity = revalidate ? await load() : await memo(key, MEMO_TTL_MS, load, full)
  const merged = refresh ? await persistIdentity(ctx, wallet, identity) : undefined
  if (fresh && identity.sgt !== null) {
    // After a sign-in the fresh read replaces what this isolate remembered, so the next lookup is a hit.
    if (revalidate && full(identity)) remember(key, identity, MEMO_TTL_MS)
    else if (identity.skrNameLookup === 'primary-only' && !stillTrue(recall<SeekerIdentity>(key), identity)) {
      remember(key, merged ?? identity, PARTIAL_MEMO_TTL_MS)
    }
  }
  return withTestAllowlist(ctx.env, wallet, merged ?? identity, !fresh)
}

/**
 * Whether a remembered full answer still holds after a partial read (owned-name scan refused): same SGTs, and its name
 * is not a primary name, which the partial read found absent. Then the 6 h answer is kept, not cut to 10 minutes.
 */
function stillTrue(remembered: SeekerIdentity | undefined, partial: SeekerIdentity): boolean {
  if (!remembered || remembered.sgt === null || remembered.skrNameLookup !== 'full') return false
  return JSON.stringify(remembered.sgt) === JSON.stringify(partial.sgt) && remembered.skrName?.primary !== true
}

/** A development allowlist stands in for an SGT, so the Seeker tier can be tested without a Seeker. */
function withTestAllowlist(env: Env, wallet: string, identity: SeekerIdentity, cached: boolean): { identity: SeekerIdentity; cached: boolean } {
  if (testAllowlist(env).has(wallet) && !(identity.sgt?.length ?? 0)) {
    return { identity: { ...identity, sgt: [{ mint: wallet, memberNumber: 0 }], sgtSource: 'test-allowlist' }, cached }
  }
  return { identity, cached }
}

export function tierFor(env: Env, identity: SeekerIdentity | null, skrBalance: number | null): SeekerTier {
  if (identity?.sgt && identity.sgt.length > 0) {
    return { level: 'seeker', alertLimit: SEEKER_ALERT_LIMIT, reason: identity.sgtSource === 'chain' ? 'Holds a Seeker Genesis Token' : 'Test allowlist (development only)' }
  }
  const threshold = skrThreshold(env)
  if (skrBalance !== null && skrBalance >= threshold) return { level: 'skr', alertLimit: SEEKER_ALERT_LIMIT, reason: `Holds ${threshold} SKR or more` }
  if (identity?.sgt === null && identity.sgtCapped) {
    return {
      level: 'free',
      alertLimit: FREE_TIER_ALERT_LIMIT,
      reason: `This wallet holds too many tokens to finish checking for a Seeker Genesis Token. Hold ${threshold} SKR to unlock ${SEEKER_ALERT_LIMIT} watchdogs`,
    }
  }
  return { level: 'free', alertLimit: FREE_TIER_ALERT_LIMIT, reason: `Hold ${threshold} SKR or a Seeker Genesis Token to unlock ${SEEKER_ALERT_LIMIT} watchdogs` }
}

/** GET /v1/seeker/:wallet — public chain facts about a wallet; never an entitlement by itself. */
export async function seekerProfile(ctx: Ctx, wallet: string): Promise<SeekerProfileResponse & SeekerProfileContract> {
  const [{ identity, cached }, skrBalance] = await Promise.all([seekerIdentity(ctx, wallet), fetchSkrBalance(ctx, wallet).catch(() => null)])
  const { wallet: address, sgt, skrName, skrNameLookup, sgtSource, checkedAt } = identity
  return { wallet: address, sgt, skrName, skrNameLookup, sgtSource, checkedAt, sgtMints: (identity.sgt ?? []).map((holding) => holding.mint), skrBalance, tier: tierFor(ctx.env, identity, skrBalance), cached }
}

/**
 * The watchdog limit of a signed-in wallet: SGT holders and wallets with enough SKR get the higher one.
 * The SKR balance is read first (one call); the SGT only when that is not enough.
 * Throws a 503 when neither can be read: an RPC outage must never look like "no perk". A wallet with too many tokens
 * to finish the SGT check was read, so it gets the base limit, not a 503 it could never get past.
 */
export async function seekerAlertLimit(ctx: Ctx, wallet: string): Promise<number> {
  const balance = await fetchSkrBalance(ctx, wallet).catch(() => null)
  if (balance !== null && balance >= skrThreshold(ctx.env)) return SEEKER_ALERT_LIMIT
  const { identity } = await seekerIdentity(ctx, wallet)
  const tier = tierFor(ctx.env, identity, balance)
  if (tier.level === 'free' && (balance === null || (identity.sgt === null && !identity.sgtCapped))) {
    throw new HttpError(503, 'Could not verify your SKR balance or Seeker Genesis Token right now. Try again shortly.', 'skr_unverified')
  }
  return tier.alertLimit
}
