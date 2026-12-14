import { ATTRIBUTION, type Attribution, type PoolCard, type QuickRiskLevel, type RiskVerdict, type TrackCard, type TrackCardRule, type TrackCommitStatus, type TrackSnapshotMeta, type XRayResponse } from './contract.ts'
import { createCtx, memo, type Ctx } from './ctx.ts'
import { rpcUrls, type Env } from './env.ts'
import { cardsOf, loadNewPools, loadTrendingPools } from './market.ts'
import { buildMemoMessage, bytesToBase64, encodeBase58, encodeWireTransaction, explorerTxUrl, isSolanaAddress, rpcCall } from './solana.ts'
import { LOW_RISK_MIN_AGE_HOURS, THIN_LIQUIDITY_USD, TRUST_MIN_AGE_HOURS, TRUST_MIN_LIQUIDITY_USD } from './scoring.ts'
import { loadRelayer } from './stamp.ts'
import { getStore, type Store } from './store.ts'
import type { FetchLike, UpstreamResult } from './upstream.ts'
import { HttpError, num, round } from './util.ts'
import { buildXRay, loadPools } from './xray.ts'

/*
 * Track record: do MintLens verdicts predict which tokens collapse? Measured in public, from the moment it runs.
 *
 * Sampling. Each cron run that has subrequests to spare after the watchdog scans one token. When none is
 * waiting, it first reads the Radar's two lists (the Radar's own calls, so they share its cache) and picks at
 * random up to two tokens seen there for the first time: one new to Trending when there is one, the rest new
 * to Just launched. A pick is sampled for good: it is scanned with the real X-Ray within 20 minutes or kept
 * without a verdict, and never picked again. Nothing about a token decides whether it is picked.
 *
 * Outcomes. 24 h and 72 h after its verdict, each token is read again (one batched CoinGecko call per 30 tokens)
 * and its raw liquidity and price are stored. Whether it collapsed is decided when the report is built, so the
 * definition can change without touching the data. The method itself is frozen in TRACK_METHOD (v1).
 *
 * Baselines. The verdict is scored next to simple rules on the same samples (always High risk, liquidity under
 * $5K or $25K, the Radar's quick check, FDV 1,000x liquidity, GT Score under 75, active authorities): precision,
 * recall and lift with Wilson intervals, for all tokens and for those with $5K or more of liquidity at the verdict,
 * which the headline uses. The score is checked for calibration (score buckets, Brier score, AUC).
 *
 * Commitments. The method itself (this file's TRACK_METHOD, with the scoring rules) is hashed and put on Solana
 * devnet once, with the number of outcomes recorded at that moment. When an hour ends, its first-sight records (no
 * outcomes) are written as canonical JSON and hashed with SHA-256, and the hash goes on devnet in a Memo
 * transaction signed and paid by the stamp relayer, long before the hour's first outcome read. Anyone can fetch
 * either canonical JSON and check the hash.
 *
 * Storage, three kinds of KV keys:
 *  - `track:state`, written once per run: what was sampled, the scan queue, the current hour's samples, and one
 *    compact row per sample (about 70 bytes) for the hours still waiting for outcomes, about three days' worth.
 *  - `track:c:{hour}`: an hour's samples with every raw figure, written when the hour ends and when its outcomes
 *    are read. The per-day raw exports read these.
 *  - `track:d:{day}`: the rows of a day's hours once all their outcomes are in, after a rev and the day's rows
 *    pre-aggregated. The report reads the state and adds up one aggregate per day; an isolate keeps each day it
 *    has read while the state names the same rev, so a rebuild reads no day key twice.
 *
 * Budgets, sized for the Workers Free plan and a 5-minute cron (288 runs a day):
 *  - Subrequests (50 per invocation, fetch and Cache API alike): the watchdog runs first and the track record
 *    spends what is left of 45, counting a CoinGecko call as 3 (edge-cache read, the call, edge-cache write):
 *    a Radar read 6, an X-Ray up to 30, an outcome read 3. On the Free plan that is one X-Ray per run.
 *  - KV writes: the state once per run, an hour's record when the hour ends and when each horizon's outcomes are
 *    read, and its day key when its rows move there: about 288 + 24 + 48 + 24 = 384 a day. Reads: one per run,
 *    plus one per hour record with outcomes due and one per day key rows move to.
 *  - CoinGecko: at most 288 X-Rays (about 9 calls each), 144 Radar reads (2 calls) and about 48 outcome calls:
 *    under 3,000 calls a day.
 *  - Devnet RPC, for the commitments: three calls an hour (a blockhash, the transaction, one status check), and
 *    three once for the method; no extra KV writes (commitments live in the state, then in the day key).
 */

type Json = Record<string, any>

const NET = '/onchain/networks/solana'
const STATE_KEY = 'track:state'
/**
 * Each method version's confirmed commitment, written once (never changed after) when it is first seen confirmed.
 * A run that finds no state while this exists stops: it must not start over and commit the method a second time.
 */
const METHOD_KEY = 'track:method'
const cohortKey = (hour: string) => `track:c:${hour}`
const dayKey = (day: string) => `track:d:${day}`
const MINUTE = 60_000
const HOUR = 3_600_000

/** A pick is scanned within this long of first sight, or it is counted without a verdict. */
const SCAN_WINDOW_MINUTES = 20
const SCAN_WINDOW_MS = SCAN_WINDOW_MINUTES * MINUTE
/** Picks per Radar read: one new to Trending when there is one, the rest new to Just launched. */
const PICKS_PER_POLL = 2
/** Pools read from each Radar list. */
const LIST_DEPTH = 20
const COLLAPSE_DROP_PCT = 90
/** Liquidity bands: under this much pool liquidity at first sight, and this much or more. */
const LIQUIDITY_BAND_USD = 10_000
/** The headline counts tokens with at least this much liquidity at the verdict: an emptied pool flatters any method. */
const FLOOR_LIQUIDITY_USD = 5_000
/** The headline sentence needs at least this many measured tokens rated High risk, and as many rated otherwise. */
const HEADLINE_MIN_ARM_N = 30
/** The baseline rules' cut-offs. */
const BASELINE_THIN_USD = 25_000
const BASELINE_FDV_RATIO = 1_000
const BASELINE_GT_SCORE = 75
/** Calibration: score buckets this many points wide, judged at this horizon. */
const CALIBRATION_STEP = 10
const CALIBRATION_HORIZON = 72
const MAX_SCANS_PER_RUN = 3
const MAX_OUTCOME_CALLS_PER_RUN = 4
/** Day keys one run may update when finished hours leave the state. */
const MAX_DAY_WRITES_PER_RUN = 2
const MULTI_CHUNK = 30
/** An outcome no batched read could fetch for this long after it fell due is recorded as unreadable. */
const OUTCOME_GIVE_UP_MS = 6 * HOUR
/** Trending tokens are remembered (as hashes) so a token is a Trending candidate only the first time it is seen there. */
const TRENDING_MEMORY = 10_000
/** The Radar's default Trending window. */
const TRENDING_DURATION = '1h'
const DEFAULT_SUBREQUESTS = 50
/** Kept back for work still finishing in the background (late optional sources, RPC retries). */
const SUBREQUEST_RESERVE = 5
/** Newest samples the report names. */
const RECENT = 12

/** What each step may cost in subrequests, counted the way the meter counts. */
export const TRACK_COST = { cgCall: 3, poll: 6, xray: 30, outcomeCall: 3 } as const
export const HORIZONS = [24, 72] as const
export type Horizon = (typeof HORIZONS)[number]

/** A sent commitment not seen on devnet this long after sending is treated as dropped (its blockhash expired) and sent again. */
const COMMIT_DROP_MS = 3 * MINUTE
/** Waits after failed sends, so an unfunded or unreachable relayer costs a call an hour, not one a run. */
const COMMIT_BACKOFF_MS = [5 * MINUTE, 10 * MINUTE, 20 * MINUTE, 40 * MINUTE, HOUR]
/** Newest commitments the report names. */
const RECENT_COMMITS = 12

/** The first-sight fields an hour's commitment hashes, in this order. No outcome field is among them. */
export const COMMIT_FIELDS = [
  'mint',
  'sources',
  'seenAt',
  'radarQuickRisk',
  'radarLiquidityUsd',
  'radarPriceUsd',
  'verdictAt',
  'verdict',
  'score',
  'incomplete',
  'scanError',
  't0',
  'baseLiquidityUsd',
  'basePriceUsd',
  'baseFdvUsd',
  'gtScore',
  'mintAuthority',
  'freezeAuthority',
  'top10Pct',
  'lpLockedPct',
] as const

/**
 * A summary of the scoring rules behind a verdict, as `scoreRisk` in scoring.ts applies them: the verdict cut-offs,
 * the critical thresholds and the main penalty parameters. The full rules, every check and its points, are the code
 * of scoring.ts, which `sourceSha256` pins. A test checks that hash and probes `scoreRisk` at these boundaries, so
 * any change to the scoring code fails until this changes too (and with it the method's version and hash).
 */
export const SCORING_THRESHOLDS = {
  source: 'mintlens-api/src/scoring.ts (scoreRisk)',
  sourceSha256: '15b2d906fb2a6f63828c4adea730c0a385e61731506e7b2f8b4e671a8610a1eb',
  sourceHash: 'SHA-256 of mintlens-api/src/scoring.ts with LF line endings. It pins every check and its points, not only the numbers summarized here.',
  score: 'Every check has an impact of 0 or less; the score is 100 plus their sum, kept within 0 to 100.',
  verdict: {
    highRiskBelowScore: 45,
    lowRiskFromScore: 75,
    highRiskOnAnyCriticalFlag: true,
    unknownWhen: 'CoinGecko has neither market data nor token info for the token (an Unknown verdict scores 0).',
    lowRiskAlsoNeeds: `No failed check and no warning on liquidity or age (nor a near-total holder concentration on an established token), no gap in what was read (mint authority, holder concentration, core sources), and either an established token or ${LOW_RISK_MIN_AGE_HOURS / 24} days of trading history. Otherwise the verdict is Caution.`,
    scoreShown: 'A High risk score is shown as at most 44; a score kept from Low risk by those conditions, as at most 74.',
  },
  critical: {
    liquidityUnderUsd: 5_000,
    top10HoldersFromPct: { untrusted: 80, undetermined: 95 },
    priceDropIn1hFromPct: 40,
    liquidityRemovedFromPct: 50,
    buysWithZeroSellsFrom: 30,
    sellersPerBuyerUnder: 0.02,
    sellersPerBuyerMinBuyers: 200,
    transferTaxFromPct: 30,
    text: "Buys, sells, buyers and sellers are counted over 24 h; liquidity removed is the net share of the main pool removed over at most the last 24 h (read on the Analyst plan). The liquidity rule also flags pools holding under $5,000 in total while the token's own figure is missing. Also critical: no tradable liquidity; no liquidity reported for an untrusted token or any of its pools; mint and freeze authority both active on an untrusted token; a honeypot flag; a non-transferable token or accounts frozen by default; any other Token-2022 extension rated as failing, on an untrusted token.",
  },
  penalties: {
    thinLiquidityUnderUsd: THIN_LIQUIDITY_USD,
    fdvToLiquidityFrom: [500, 1_000],
    gtScoreUnder: [30, 50],
    authorityActivePoints: { untrusted: 22, undetermined: 8, established: 4 },
    text: 'Among the other penalties: liquidity under $25,000, FDV from 500 and 1,000 times liquidity (untrusted tokens only), a GT Score under 50 and under 30, and each active authority by trust tier.',
  },
  established: { listedOnCoinGecko: true, minAgeHours: TRUST_MIN_AGE_HOURS, minLiquidityUsd: TRUST_MIN_LIQUIDITY_USD },
  trust: `Established (trusted): listed on CoinGecko, oldest pool at least ${TRUST_MIN_AGE_HOURS / 24} days old and $${TRUST_MIN_LIQUIDITY_USD.toLocaleString('en-US')} of liquidity or more. Undetermined: listed, with the age or the liquidity unknown. Untrusted: everything else.`,
} as const

export type BaselineKey = 'mintlens' | 'always' | 'liq5k' | 'liq25k' | 'quick' | 'fdv' | 'gt' | 'authority'

/** The rules the verdict is compared with, on the same samples. The first is the verdict itself. */
export const BASELINES: ReadonlyArray<{ key: BaselineKey; label: string; rule: string }> = [
  { key: 'mintlens', label: 'MintLens: High risk', rule: 'The MintLens verdict is High risk.' },
  { key: 'always', label: 'Always High risk', rule: 'Every token is flagged: the base rate, and recall of 100%.' },
  { key: 'liq5k', label: 'Liquidity under $5K', rule: 'Liquidity at the verdict (CoinGecko token liquidity from the same X-Ray) under $5,000.' },
  { key: 'liq25k', label: 'Liquidity under $25K', rule: 'Liquidity at the verdict under $25,000.' },
  { key: 'quick', label: 'Radar quick check: high', rule: "The Radar card's quick check at first sight said high risk." },
  { key: 'fdv', label: 'FDV 1,000× liquidity', rule: 'FDV at the verdict at least 1,000 times the liquidity at the verdict.' },
  { key: 'gt', label: 'GT Score under 75', rule: "GeckoTerminal's GT Score at the verdict under 75 of 100." },
  { key: 'authority', label: 'Authority checklist', rule: 'Mint authority or freeze authority still active at the verdict.' },
]

/**
 * The method, frozen. The report, the exports and the page print it, and the code reads its numbers from it. Any
 * change to what is sampled, how, what counts as a collapse, or how it is scored is a new version, with its own
 * commitment on devnet.
 */
export const TRACK_METHOD = {
  name: 'mintlens-track',
  version: 'v1',
  frozenAt: '2026-12-09T17:54:00Z',
  universe: `Solana tokens on the MintLens Radar's two lists at the moments the API reads them: Trending (GeckoTerminal trending pools, 1 h window) and Just launched (GeckoTerminal new pools), up to ${LIST_DEPTH} pools each. A token is seen for the first time when it was never picked before, never seen in Trending before, and, if it is only in Just launched, was not in the previous read of that list.`,
  selection: `Every 5 minutes, after the watchdog, the API scans one waiting token if it has request budget left. With none waiting, it reads both lists and picks up to ${PICKS_PER_POLL} of the tokens seen there for the first time: one new to Trending when there is one, the rest new to Just launched, in the order of a hash of the address and the time of the read. Picks are made before any scan, so no verdict can decide what is sampled. Tokens not picked are counted and never picked later. A pick is never dropped and never picked again.`,
  verdict: `The X-Ray the app uses (same code, same CoinGecko data), run within ${SCAN_WINDOW_MINUTES} minutes of first sight. A pick not scanned by then is kept without a verdict, with the reason: no record at CoinGecko, every scan failed, or no request budget was left. Every sample stores its X-Ray delay after first sight and, from the same X-Ray, the FDV, the GT Score, whether mint and freeze authority were still active, the top-10 holders' share of supply and, when the pool reports it, the share of the main pool's liquidity that is locked.`,
  measuredFrom:
    "Outcomes are measured against the token's own liquidity and price from the X-Ray that produced the verdict (CoinGecko's token record). A token without a verdict is measured from its Radar price at first sight. Figures are kept to 6 significant digits.",
  horizonsHours: HORIZONS,
  collapse: {
    liquidityDropPct: COLLAPSE_DROP_PCT,
    priceDropPct: COLLAPSE_DROP_PCT,
    summary:
      'Collapsed: measured against its own figures at the verdict, the token lost 90% or more of its liquidity or of its price, or CoinGecko no longer returns it or no longer prices it.',
    rules: [
      'CoinGecko token liquidity (total_reserve_in_usd) at or below 10% of its value at the verdict.',
      'CoinGecko price (price_usd) at or below 10% of its value at the verdict, or no price any more.',
      'The batched token read answered without the token. For a token CoinGecko had no record of at first sight either, that counts as unknown instead.',
    ],
  },
  classes: 'survived: measured and not collapsed. unknown: nothing to compare against (no price or liquidity at the verdict) or no read succeeded. pending: not measured yet.',
  measurement:
    "Each hour's tokens are read together, one call to /onchain/networks/solana/tokens/multi per 30 tokens, in the first cron run 24 h after that hour ends and again after 72 h: 24 to 25 h and 72 to 73 h after each verdict, a little later when a read fails or waits for request budget. The time of every read is in the data. A read that keeps failing for 6 hours is recorded as unknown.",
  rates:
    "Collapse rate: collapsed / (collapsed + survived), with its 95% Wilson interval. Lift: a group's collapse rate divided by that of all measured tokens in the same row (in the headline rows, every token of that row, Unknown and no-verdict ones included; in the liquidity tables, every token in the same band). Recall: of the tokens counted as collapsed at a horizon, the share each verdict had been given at first sight. Median price change: a token CoinGecko no longer returns or prices counts as -100%.",
  headline: {
    floorLiquidityUsd: FLOOR_LIQUIDITY_USD,
    minArmN: HEADLINE_MIN_ARM_N,
    text: 'The headline counts the tokens with at least $5,000 of liquidity at the verdict (CoinGecko token liquidity from the same X-Ray), because a pool that is already nearly empty would flatter any method. All tokens follow as a second row. A token without a verdict has no liquidity at the verdict, so it is only in the second row. The headline sentence compares High risk with Caution or Low risk, each with its 95% Wilson interval. It uses the $5K row at 72 h once both of those groups have at least 30 measured tokens there, otherwise at 24 h under the same minimum; failing both, the all-tokens row by the same rule; failing that, no sentence is shown. Its last figure, all tokens in the row, also counts Unknown and no-verdict tokens.',
  },
  baselines: {
    rules: BASELINES,
    text: 'The verdict is scored next to simple rules, on the same samples and at both horizons: all tokens, and the tokens with at least $5,000 of liquidity at the verdict. A rule flags a token only when its input is known: an unknown input counts as not flagged, and each rule shows how many tokens had its input. If a rule does better than the verdict, the table shows that too.',
  },
  metrics:
    'Over the tokens measured at a horizon (collapsed or survived): precision is the share of the flagged tokens that collapsed, recall the share of the collapsed tokens that were flagged, and lift the precision divided by the collapse rate of all of them (the base rate). Precision and recall come with their 95% Wilson intervals. The range of the lift is the precision interval divided by the base rate, which it takes as exact, so it is narrower than a true interval for the ratio. The lift of the Always row is 1 by definition and has no range.',
  calibration: {
    horizonHours: CALIBRATION_HORIZON,
    bucketWidth: CALIBRATION_STEP,
    text: 'The X-Ray score (0 to 100, higher is safer) in buckets of 10 points against the collapse rate seen 72 h after the verdict, with 24 h alongside, over every verdict but Unknown (scored 0 for want of data). The score is not built as a probability; for the Brier score it is read as one, p(collapse) = (100 - score) / 100, and compared with forecasting the base rate for every token (skill = 1 - Brier / reference). AUC: the chance that a collapsed token had a lower score than one that survived, ties counted as half.',
  },
  liquidityBands: {
    thresholdUsd: LIQUIDITY_BAND_USD,
    text: 'The verdicts are also compared within two bands of the pool liquidity the Radar card showed at first sight: under $10K, and $10K and up.',
  },
  scoring: SCORING_THRESHOLDS,
  noBacktest: 'Why no backtest: CoinGecko exposes holders, liquidity, trades and GT score only as current state, so MintLens measures forward only.',
  methodCommitment: {
    cluster: 'devnet',
    memo: 'mintlens-track v1 method <sha256> outcomes <n>',
    text: 'This whole method, with the scoring summary and the SHA-256 of the scoring code (scoring.sourceSha256), is written as canonical JSON (JSON.stringify of the object, in its own key order) and hashed with SHA-256. The Worker puts the hash on Solana devnet in one Memo transaction the first time it runs this version, with the number of outcomes recorded at that moment. A changed method is a new version with its own transaction.',
  },
  commitment: {
    cluster: 'devnet',
    memo: 'mintlens-track v1 <hour> <sha256>',
    fields: COMMIT_FIELDS,
    text: 'When an hour ends, the first-sight records of its tokens are written as canonical JSON: the fields listed here in this order, tokens sorted by address, numbers as JSON.stringify writes them, and no outcome fields. Its SHA-256 goes on Solana devnet in a Memo transaction, "mintlens-track v1 <hour> <sha256>", before any outcome of that hour is read. An hour whose commitment did not land before its first outcome read is shown as missed; it is never committed late.',
  },
} as const

// ── Types ────────────────────────────────────────────────────────────────────

export type TrackSource = 'trending' | 'new'

/** The Radar card at first sight, as the app showed it. */
export interface TrackRadar {
  pool: string
  dex: string
  quickRisk: QuickRiskLevel
  reasons: string[]
  /** The pool's reserve (both sides), as the Radar card shows it. */
  liquidityUsd: number | null
  priceUsd: number | null
  fdvUsd: number | null
  ageHours: number | null
  volume24hUsd: number | null
}

/** The X-Ray verdict, and the token's own figures from the same scan. */
export interface TrackScan {
  at: string
  verdict: RiskVerdict
  score: number
  incomplete: boolean
  gaps: string[]
  critical: string[]
  /** A core source was served from cache because CoinGecko failed. */
  stale: boolean
  listed: boolean
  /** CoinGecko token liquidity (`total_reserve_in_usd`). */
  liquidityUsd: number | null
  /** Sum of the token's pool reserves, both sides; present only while the token figure is missing. */
  poolReserveUsd: number | null
  priceUsd: number | null
  fdvUsd: number | null
  /** GeckoTerminal's GT Score (0-100). Absent on samples taken before these fields were stored. */
  gtScore?: number | null
  /** Mint and freeze authority still active (true), revoked (false), or not known (null). */
  mintAuthority?: boolean | null
  freezeAuthority?: boolean | null
  /** The top 10 holders' share of supply, in %. */
  top10Pct?: number | null
  /** The share of the main pool's liquidity that is locked, in %, when CoinGecko reports it for the pool. */
  lpLockedPct?: number | null
}

/** ok: the batched read returned the token; missing: it answered without it; failed: no read succeeded in time. */
export type OutcomeRead = 'ok' | 'missing' | 'failed'

export interface TrackOutcome {
  at: string
  read: OutcomeRead
  liquidityUsd: number | null
  priceUsd: number | null
  fdvUsd: number | null
  volume24hUsd: number | null
}

export interface TrackSample {
  mint: string
  symbol: string
  name: string
  /** The Radar list(s) the token was first seen in. */
  sources: TrackSource[]
  seenAt: string
  radar: TrackRadar
  scan: TrackScan | null
  /**
   * Why there is no verdict: no token data at the address, every scan failed within 20 minutes, or none could run
   * in that time for lack of request budget.
   */
  scanError: 'not_found' | 'failed' | 'no_budget' | null
  /** Seconds from first sight to the verdict's data (`scan.at`); null without a verdict. */
  xrayDelaySec?: number | null
  /** Outcomes are measured from here: the verdict, or first sight when there is none. */
  t0: string
  /** Liquidity and price at t0: the scan's own figures (the Radar price at first sight when there is no scan). */
  base: { liquidityUsd: number | null; priceUsd: number | null }
  h24: TrackOutcome | null
  h72: TrackOutcome | null
}

/** The part of an outcome the definition compares. */
export interface MeasuredOutcome {
  read: OutcomeRead
  liquidityUsd: number | null
  priceUsd: number | null
}

/** What classifying a sample needs. A TrackSample has all of it. */
export interface Classifiable {
  base: { liquidityUsd: number | null; priceUsd: number | null }
  scanError?: TrackSample['scanError']
  h24: MeasuredOutcome | null
  h72: MeasuredOutcome | null
}

export type VerdictBucket = RiskVerdict | 'NONE'

/**
 * A sample as the report counts it, about 110 bytes: six code characters, then liquidity and price at the verdict,
 * 24 h later and 72 h later, then the Radar card's pool liquidity at first sight, the X-Ray delay in seconds, and
 * from the X-Ray the score, FDV, GT Score, authorities (AUTH_* bits), top-10 share and locked liquidity share.
 * The codes are the verdict (S C D U, N for none), the Radar's quick check (o w h), the list(s) the token was first
 * seen in (t n, b for both), a flag digit (1: the scan had gaps, 2: CoinGecko had no record of the token, 4: no
 * request budget for a scan), and each horizon's read: o(k), m(issing), f(ailed), or - while pending. Rows stored
 * before a figure existed simply end before it.
 */
export type Row = [
  codes: string,
  l0: number | null,
  p0: number | null,
  l24: number | null,
  p24: number | null,
  l72: number | null,
  p72: number | null,
  radarLiquidity?: number | null,
  xrayDelaySec?: number | null,
  score?: number | null,
  fdv0?: number | null,
  gtScore?: number | null,
  authorities?: number | null,
  top10Pct?: number | null,
  lpLockedPct?: number | null,
]

/** Authority bits in a row: active, and not known, for mint and for freeze authority. */
const AUTH_MINT = 1
const AUTH_FREEZE = 2
const AUTH_MINT_UNKNOWN = 4
const AUTH_FREEZE_UNKNOWN = 8

interface QueueItem {
  mint: string
  symbol: string
  name: string
  sources: TrackSource[]
  seenAt: string
  radar: TrackRadar
  attempts: number
}

/** An hour's on-chain commitment: the SHA-256 of its canonical first-sight JSON, and the devnet transaction carrying it. */
export interface Commit {
  sha256: string
  /**
   * The Memo transaction's signature. It is known from the signed bytes before the transaction is broadcast, and
   * saved first: a run that loses its state write sends nothing. Cleared again if it never landed.
   */
  signature: string | null
  sentAt: string | null
  confirmed: boolean
  /** Sends that failed and transactions that never landed. */
  tries: number
  /** No new send before this time (after failures). */
  retryAt: string | null
  /** Not landed before the hour's first outcome read: never sent after it. */
  missed: boolean
  /** The method version whose canonical form and memo the hash is of (absent: v1, before the field existed). */
  method?: string
  /**
   * Signed and saved, broadcast after the state write: until a status call finds it, whether it reached devnet is
   * not known. Resolved by `getSignatureStatuses`, never by sending blindly again.
   */
  sending?: boolean
  /** The slot devnet reported with the blockhash it was signed with (absent if the answer did not say). */
  slot?: number
  /** Set when a status call, after its blockhash could have expired, did not find it: a second run must agree before it is sent again. */
  unseen?: number
  /** Earlier commitments of the same hour, if its records ever had to be extended (only if the clock went back). */
  replaced?: Array<{ sha256: string; signature: string | null }>
}

/** An hour whose samples are stored and whose outcomes are not all in yet. */
export interface LiveCohort {
  /** UTC hour the samples were recorded in, `YYYY-MM-DDTHH`. */
  hour: string
  n: number
  done24: boolean
  done72: boolean
  /** The hour's samples as rows, in the order of its stored record. */
  rows: Row[]
  /** Absent for hours stored before commitments existed. Its `method` is the version the hour was collected under. */
  commit?: Commit
}

/** A UTC day whose finished hours moved to its day key, with each hour's sample count. */
export interface DayRef {
  day: string
  hours: Record<string, number>
  /** Changes with every write of the day key (absent on refs written before it existed): an isolate reuses what it parsed. */
  rev?: string
}

/** One of the newest samples, and where its row is. */
interface RecentRef {
  mint: string
  symbol: string
  sources: TrackSource[]
  t0: string
  verdict: VerdictBucket
  score: number | null
  incomplete: boolean
  quickRisk: QuickRiskLevel
  hour: string
  i: number
}

interface TrackCounts {
  /** Radar reads that answered, and ones where neither list did. */
  polls: number
  failedPolls: number
  /** Tokens seen for the first time, per list (a token in both lists counts in both). */
  firstSeen: Record<TrackSource, number>
  picked: Record<TrackSource, number>
  scans: number
  failedScans: number
  outcomeCalls: number
  /** Outcomes recorded (one per token and horizon, unreadable ones included). */
  outcomes: number
}

/** The method's commitment: the SHA-256 of its canonical JSON, and the devnet transaction carrying it. */
export interface MethodCommit {
  sha256: string
  version: string
  frozenAt: string
  signature: string | null
  sentAt: string | null
  confirmed: boolean
  tries: number
  retryAt: string | null
  /** As for an hour: signed and saved, broadcast after the state write, not yet seen by a status call. */
  sending?: boolean
  slot?: number
  unseen?: number
  /** Samples and outcomes recorded when the transaction was sent (the outcomes are in its memo). */
  samples: number | null
  outcomes: number | null
  /** Earlier methods' commitments, if the method changed since. */
  previous?: Array<{ sha256: string; version: string; frozenAt: string; signature: string | null; confirmed: boolean; outcomes: number | null }>
}

export interface TrackState {
  v: 1
  startedAt: string | null
  lastRunAt: string | null
  lastPollAt: string | null
  /** 8-hex-digit hashes of every picked mint, concatenated: a token is sampled once, ever. */
  sampled: string
  /** Hashes of the newest tokens seen in Trending. */
  trendingSeen: string
  /** Hashes of the previous Just-launched read, in case two reads overlap. */
  lastNew: string
  queue: QueueItem[]
  /** The current hour's samples; written to their own key once the hour is over. */
  open: { hour: string; samples: TrackSample[] } | null
  cohorts: LiveCohort[]
  days: DayRef[]
  /** Newest first. */
  recent: RecentRef[]
  counts: TrackCounts
  /** The method's own commitment; set by the first run of a method version. */
  methodCommit?: MethodCommit
  /** The hash whose confirmed commitment is recorded in METHOD_KEY (written once per version). */
  methodMarked?: string
}

interface CohortRecord {
  v: 1
  /** The method version the hour was collected under (absent: v1, before the field existed). */
  method?: string
  hour: string
  samples: TrackSample[]
}

interface DayRecord {
  v: 1
  day: string
  /** Matches the DayRef's `rev` once the state that names this write is saved. Absent on records written before it existed. */
  rev?: string
  /** The day's rows pre-aggregated (see StoredAgg). Absent on older records: then it is computed from the rows on read. */
  agg?: StoredAgg
  /** The commitments of the day's finished hours. */
  commits?: Record<string, Commit>
  /** Written last (see serializeDay), so the report can parse everything before it without the rows. */
  hours: Record<string, Row[]>
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const iso = (ms: number) => new Date(ms).toISOString()
/** `YYYY-MM-DDTHH` (UTC). */
export const hourOf = (ms: number) => iso(ms).slice(0, 13)
const dayOf = (hour: string) => hour.slice(0, 10)
const hourEnd = (hour: string) => Date.parse(`${hour}:00:00.000Z`) + HOUR
/** Figures are kept to 6 significant digits: plenty for a 90% threshold, at half the bytes. */
const sig = (value: number | null): number | null => (value === null || !Number.isFinite(value) ? null : Number(value.toPrecision(6)))
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** `YYYY-MM-DDTHH`, a real UTC hour. */
export function isTrackHour(hour: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}$/.test(hour) && hourOf(Date.parse(`${hour}:00:00.000Z`) || 0) === hour
}

function logTrack(what: string, error: unknown): void {
  console.error(`mintlens-api track record: ${what} failed:`, error instanceof Error ? error.message : 'unknown')
}

/** FNV-1a (32 bits) as 8 hex digits: compact, and plenty to tell the sampled tokens apart. */
export function mintHash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

function hashSet(packed: string): Set<string> {
  const out = new Set<string>()
  for (let i = 0; i + 8 <= packed.length; i += 8) out.add(packed.slice(i, i + 8))
  return out
}

const CG_HOST = /(^|\.)(coingecko\.com|geckoterminal\.com)$/i

function hostOf(input: RequestInfo | URL): string {
  try {
    return new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).host
  } catch {
    return ''
  }
}

export interface SubrequestMeter {
  fetch: FetchLike
  /** Subrequests spent so far, CoinGecko calls counted with the edge-cache read and write around them. */
  spent: () => number
}

/**
 * Counts what an invocation spends of its subrequest allowance. Workers count Cache API calls like fetches,
 * and every CoinGecko call that misses the isolate's memory is wrapped in an edge-cache read and write.
 */
export function meterFetch(inner: FetchLike): SubrequestMeter {
  let spent = 0
  const metered = ((input: RequestInfo | URL, init?: RequestInit) => {
    spent += CG_HOST.test(hostOf(input)) ? TRACK_COST.cgCall : 1
    return inner(input, init)
  }) as FetchLike
  return { fetch: metered, spent: () => spent }
}

function trackingEnabled(env: Env): boolean {
  return (env.TRACK_RECORD ?? '').trim().toLowerCase() !== 'off'
}

function subrequestLimit(env: Env): number {
  const value = Number(env.TRACK_RECORD_SUBREQUESTS)
  return Number.isFinite(value) && value >= 10 ? Math.floor(value) : DEFAULT_SUBREQUESTS
}

function emptyCounts(): TrackCounts {
  return { polls: 0, failedPolls: 0, firstSeen: { trending: 0, new: 0 }, picked: { trending: 0, new: 0 }, scans: 0, failedScans: 0, outcomeCalls: 0, outcomes: 0 }
}

export function emptyTrackState(): TrackState {
  return { v: 1, startedAt: null, lastRunAt: null, lastPollAt: null, sampled: '', trendingSeen: '', lastNew: '', queue: [], open: null, cohorts: [], days: [], recent: [], counts: emptyCounts() }
}

/** A state that cannot be read is never replaced: that would forget which tokens were already sampled. */
function parseState(raw: string | null): TrackState {
  if (raw === null) return emptyTrackState()
  const parsed = JSON.parse(raw) as Partial<TrackState> | null
  if (!parsed || parsed.v !== 1) throw new Error('unrecognised track state')
  const base = emptyTrackState()
  const counts: Partial<TrackCounts> = parsed.counts ?? {}
  return {
    ...base,
    ...parsed,
    queue: Array.isArray(parsed.queue) ? parsed.queue : [],
    cohorts: Array.isArray(parsed.cohorts) ? parsed.cohorts.map((c) => ({ ...c, rows: Array.isArray(c.rows) ? c.rows : [] })) : [],
    days: Array.isArray(parsed.days) ? parsed.days : [],
    recent: Array.isArray(parsed.recent) ? parsed.recent : [],
    counts: { ...base.counts, ...counts, firstSeen: { ...base.counts.firstSeen, ...counts.firstSeen }, picked: { ...base.counts.picked, ...counts.picked } },
  }
}

function parseCohort(raw: string | null): CohortRecord | null {
  if (raw === null) return null
  const parsed = JSON.parse(raw) as Partial<CohortRecord> | null
  if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.samples)) throw new Error('unrecognised track cohort')
  return parsed as CohortRecord
}

function parseDay(raw: string | null): DayRecord | null {
  if (raw === null) return null
  const parsed = JSON.parse(raw) as Partial<DayRecord> | null
  if (!parsed || parsed.v !== 1 || typeof parsed.hours !== 'object' || parsed.hours === null) throw new Error('unrecognised track day')
  return parsed as DayRecord
}

// ── Rows ─────────────────────────────────────────────────────────────────────

const VERDICT_CODE: Record<VerdictBucket, string> = { SAFE: 'S', CAUTION: 'C', DANGER: 'D', UNKNOWN: 'U', NONE: 'N' }
const QUICK_CODE: Record<QuickRiskLevel, string> = { ok: 'o', warn: 'w', high: 'h' }
const READ_CODE: Record<OutcomeRead, string> = { ok: 'o', missing: 'm', failed: 'f' }
const VERDICT_OF = new Map(Object.entries(VERDICT_CODE).map(([key, code]) => [code, key as VerdictBucket]))
const QUICK_OF = new Map(Object.entries(QUICK_CODE).map(([key, code]) => [code, key as QuickRiskLevel]))
const READ_OF = new Map(Object.entries(READ_CODE).map(([key, code]) => [code, key as OutcomeRead]))
/** Where each horizon's read code and figures sit in a row. */
const ROW_AT = { 24: { code: 4, liquidity: 3 }, 72: { code: 5, liquidity: 5 } } as const

const verdictOf = (sample: TrackSample): VerdictBucket => sample.scan?.verdict ?? 'NONE'

/** Seconds from first sight to the data the verdict was made from (stored with the sample; older samples by their times). */
export function xrayDelayOf(sample: TrackSample): number | null {
  if (typeof sample.xrayDelaySec === 'number') return sample.xrayDelaySec
  if (!sample.scan) return null
  const ms = Date.parse(sample.scan.at) - Date.parse(sample.seenAt)
  return Number.isFinite(ms) ? Math.round(ms / 1000) : null
}

/** Mint and freeze authority as AUTH_* bits; null without a scan. */
function authorityBits(scan: TrackScan | null): number | null {
  if (!scan) return null
  const bit = (value: boolean | null | undefined, active: number, unknown: number) => (value === true ? active : value === false ? 0 : unknown)
  return bit(scan.mintAuthority, AUTH_MINT, AUTH_MINT_UNKNOWN) + bit(scan.freezeAuthority, AUTH_FREEZE, AUTH_FREEZE_UNKNOWN)
}

/** The row the report counts a sample by. */
export function rowOf(sample: TrackSample): Row {
  const lists = sample.sources.includes('trending') ? (sample.sources.includes('new') ? 'b' : 't') : 'n'
  const flags = (sample.scan?.incomplete ? 1 : 0) + (sample.scanError === 'not_found' ? 2 : 0) + (sample.scanError === 'no_budget' ? 4 : 0)
  const read = (o: TrackOutcome | null) => (o ? READ_CODE[o.read] : '-')
  const scan = sample.scan
  return [
    `${VERDICT_CODE[verdictOf(sample)]}${QUICK_CODE[sample.radar.quickRisk]}${lists}${flags}${read(sample.h24)}${read(sample.h72)}`,
    sample.base.liquidityUsd,
    sample.base.priceUsd,
    sample.h24?.liquidityUsd ?? null,
    sample.h24?.priceUsd ?? null,
    sample.h72?.liquidityUsd ?? null,
    sample.h72?.priceUsd ?? null,
    sample.radar.liquidityUsd ?? null,
    xrayDelayOf(sample),
    scan?.score ?? null,
    scan?.fdvUsd ?? null,
    scan?.gtScore ?? null,
    authorityBits(scan),
    scan?.top10Pct ?? null,
    scan?.lpLockedPct ?? null,
  ]
}

const rowRead = (row: Row, horizon: Horizon): OutcomeRead | null => READ_OF.get(row[0][ROW_AT[horizon].code]) ?? null
const rowNotFound = (row: Row): boolean => ((Number(row[0][3]) || 0) & 2) === 2
const rowFigures = (row: Row, horizon: Horizon): [number | null, number | null] => {
  const at = ROW_AT[horizon].liquidity
  return [row[at] as number | null, row[at + 1] as number | null]
}

/** Records a horizon as read without success, for every sample of a row list still pending there. */
function markUnread(rows: Row[], horizon: Horizon): void {
  const at = ROW_AT[horizon].code
  for (const row of rows) if (row[0][at] === '-') row[0] = `${row[0].slice(0, at)}f${row[0].slice(at + 1)}`
}

/** A row read back as the figures it holds. */
export interface RowView extends Classifiable {
  verdict: VerdictBucket
  quickRisk: QuickRiskLevel
  sources: TrackSource[]
  incomplete: boolean
  radarLiquidityUsd: number | null
  xrayDelaySec: number | null
  score: number | null
  fdvUsd: number | null
  gtScore: number | null
  mintAuthority: boolean | null
  freezeAuthority: boolean | null
  top10Pct: number | null
  lpLockedPct: number | null
}

export function viewOf(row: Row): RowView {
  const flags = Number(row[0][3]) || 0
  const outcome = (horizon: Horizon): MeasuredOutcome | null => {
    const read = rowRead(row, horizon)
    const [liquidityUsd, priceUsd] = rowFigures(row, horizon)
    return read ? { read, liquidityUsd, priceUsd } : null
  }
  const auth = row[12] ?? null
  const authority = (active: number, unknown: number) => (auth === null || (auth & unknown) !== 0 ? null : (auth & active) !== 0)
  return {
    score: row[9] ?? null,
    fdvUsd: row[10] ?? null,
    gtScore: row[11] ?? null,
    mintAuthority: authority(AUTH_MINT, AUTH_MINT_UNKNOWN),
    freezeAuthority: authority(AUTH_FREEZE, AUTH_FREEZE_UNKNOWN),
    top10Pct: row[13] ?? null,
    lpLockedPct: row[14] ?? null,
    verdict: VERDICT_OF.get(row[0][0]) ?? 'NONE',
    quickRisk: QUICK_OF.get(row[0][1]) ?? 'high',
    sources: row[0][2] === 'b' ? ['trending', 'new'] : row[0][2] === 't' ? ['trending'] : ['new'],
    incomplete: (flags & 1) === 1,
    scanError: (flags & 2) === 2 ? 'not_found' : (flags & 4) === 4 ? 'no_budget' : row[0][0] === 'N' ? 'failed' : null,
    base: { liquidityUsd: row[1], priceUsd: row[2] },
    h24: outcome(24),
    h72: outcome(72),
    radarLiquidityUsd: row[7] ?? null,
    xrayDelaySec: row[8] ?? null,
  }
}

// ── Sampling ─────────────────────────────────────────────────────────────────

function radarOf(card: PoolCard): TrackRadar {
  return {
    pool: card.poolAddress,
    dex: card.dex,
    quickRisk: card.quickRisk.level,
    reasons: card.quickRisk.reasons,
    liquidityUsd: sig(card.liquidityUsd),
    priceUsd: sig(card.priceUsd),
    fdvUsd: sig(card.fdvUsd),
    ageHours: card.ageHours === null ? null : round(card.ageHours, 3),
    volume24hUsd: sig(card.volume24hUsd),
  }
}

/** A list served from cache because CoinGecko failed is not a sighting: its tokens may have been listed long ago. */
const freshList = (res: UpstreamResult<Json>): boolean => res.ok && res.stale !== true

/**
 * Reads the Radar's two lists and queues up to two tokens seen there for the first time, picked at random.
 * Returns false when neither list could be read.
 */
async function pollRadar(run: Ctx, state: TrackState, now: number): Promise<boolean> {
  const [trendingRes, newRes] = await Promise.all([loadTrendingPools(run, TRENDING_DURATION), loadNewPools(run)])
  const trending = freshList(trendingRes) ? cardsOf(trendingRes, LIST_DEPTH) : null
  const launched = freshList(newRes) ? cardsOf(newRes, LIST_DEPTH) : null
  if (!trending && !launched) {
    state.counts.failedPolls++
    return false
  }
  state.counts.polls++
  state.lastPollAt = iso(now)

  const sampled = hashSet(state.sampled)
  const seenTrending = hashSet(state.trendingSeen)
  const lastNew = hashSet(state.lastNew)

  // One sighting per token. A token in both lists keeps both sources and the deeper pool's card.
  const sightings = new Map<string, { card: PoolCard; sources: TrackSource[]; hash: string }>()
  const note = (card: PoolCard, source: TrackSource) => {
    const mint = card.token.address
    if (!isSolanaAddress(mint)) return
    const prev = sightings.get(mint)
    if (!prev) {
      sightings.set(mint, { card, sources: [source], hash: mintHash(mint) })
      return
    }
    if (!prev.sources.includes(source)) prev.sources.push(source)
    if ((card.liquidityUsd ?? 0) > (prev.card.liquidityUsd ?? 0)) prev.card = card
  }
  for (const card of trending ?? []) note(card, 'trending')
  for (const card of launched ?? []) note(card, 'new')
  const all = [...sightings.values()]

  // First sightings: never sampled, never seen in Trending, and (if only in Just launched) not in its previous read.
  const candidates = all.filter((s) => !sampled.has(s.hash) && !seenTrending.has(s.hash) && !(lastNew.has(s.hash) && !s.sources.includes('trending')))
  for (const { sources } of candidates) for (const source of sources) state.counts.firstSeen[source]++

  const newTrending = all.filter((s) => s.sources.includes('trending') && !seenTrending.has(s.hash)).map((s) => s.hash)
  state.trendingSeen = (state.trendingSeen + newTrending.join('')).slice(-TRENDING_MEMORY * 8)
  if (launched) state.lastNew = all.filter((s) => s.sources.includes('new')).map((s) => s.hash).join('')

  // At random: a hash of the address and the time orders the candidates, so nothing about a token decides.
  const salt = iso(now)
  const ranked = (list: typeof candidates) =>
    list.map((s) => ({ s, rank: mintHash(`${s.card.token.address}|${salt}`) })).sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0)).map(({ s }) => s)
  const fromTrending = ranked(candidates.filter((s) => s.sources.includes('trending')))
  const fromNew = ranked(candidates.filter((s) => !s.sources.includes('trending')))
  const picks = [...fromTrending.slice(0, 1), ...fromNew].slice(0, PICKS_PER_POLL)
  for (const { card, sources, hash } of picks) {
    state.sampled += hash
    for (const source of sources) state.counts.picked[source]++
    state.queue.push({ mint: card.token.address, symbol: card.token.symbol, name: card.token.name, sources, seenAt: iso(now), radar: radarOf(card), attempts: 0 })
  }
  return true
}

const pct2 = (value: number | null | undefined): number | null => (typeof value === 'number' && Number.isFinite(value) ? round(Math.min(100, Math.max(0, value)), 2) : null)

/**
 * The share of the X-Ray's main pool's liquidity that is locked, when CoinGecko reports it. Read from the pool list
 * the X-Ray has just fetched, which the isolate's memory cache answers; skipped when no subrequest could be spared.
 */
async function lockedShareOf(run: Ctx, mint: string, xray: XRayResponse, left: () => number): Promise<number | null> {
  const main = xray.pools[0]?.address
  if (!main || left() < TRACK_COST.cgCall) return null
  try {
    const { pools } = await loadPools(run, mint)
    return pct2(num(pools.find((p) => p.address === main)?.attrs?.locked_liquidity_percentage))
  } catch {
    return null
  }
}

function sampleOf(item: QueueItem, xray: XRayResponse | null, error: 'not_found' | 'failed' | 'no_budget', lpLockedPct: number | null = null): TrackSample {
  const scan: TrackScan | null = xray
    ? {
        at: xray.fetchedAt,
        verdict: xray.risk.verdict,
        score: xray.risk.score,
        incomplete: xray.risk.incomplete,
        gaps: xray.risk.gaps.slice(0, 6),
        critical: xray.risk.criticalFlags.slice(0, 6),
        stale: xray.stale === true,
        listed: xray.token.coingeckoCoinId !== null,
        liquidityUsd: sig(xray.market.liquidityUsd),
        poolReserveUsd: sig(xray.market.poolReserveUsd ?? null),
        priceUsd: sig(xray.market.priceUsd),
        fdvUsd: sig(xray.market.fdvUsd),
        gtScore: typeof xray.security?.gtScore === 'number' ? round(xray.security.gtScore, 1) : null,
        mintAuthority: xray.security?.mintAuthority ?? null,
        freezeAuthority: xray.security?.freezeAuthority ?? null,
        top10Pct: pct2(xray.holders?.top10Pct),
        lpLockedPct,
      }
    : null
  const delayMs = scan ? Date.parse(scan.at) - Date.parse(item.seenAt) : NaN
  return {
    mint: item.mint,
    symbol: item.symbol,
    name: item.name,
    sources: item.sources,
    seenAt: item.seenAt,
    radar: item.radar,
    scan,
    scanError: scan ? null : error,
    xrayDelaySec: Number.isFinite(delayMs) ? Math.round(delayMs / 1000) : null,
    t0: scan ? scan.at : item.seenAt,
    // A verdict is measured from its own scan only: an earlier figure could predate a pull the scan already saw.
    base: scan ? { liquidityUsd: scan.liquidityUsd, priceUsd: scan.priceUsd } : { liquidityUsd: null, priceUsd: item.radar.priceUsd },
    h24: null,
    h72: null,
  }
}

/** Samples go to the hour the run started in; the hour is written to its own key once it is over. */
function addSample(state: TrackState, sample: TrackSample, runStart: number): void {
  if (!state.open) state.open = { hour: hourOf(runStart), samples: [] }
  state.open.samples.push(sample)
  state.recent.unshift({
    mint: sample.mint,
    symbol: sample.symbol,
    sources: sample.sources,
    t0: sample.t0,
    verdict: verdictOf(sample),
    score: sample.scan?.score ?? null,
    incomplete: sample.scan?.incomplete === true,
    quickRisk: sample.radar.quickRisk,
    hour: state.open.hour,
    i: state.open.samples.length - 1,
  })
  state.recent = state.recent.slice(0, RECENT)
}

/** The hour is over: its samples get their own key, and its first-sight records a hash waiting to go on-chain. */
async function flushOpen(store: Store, state: TrackState): Promise<boolean> {
  const open = state.open
  if (!open) return false
  const hour = open.hour
  const known = state.cohorts.find((ref) => ref.hour === hour)
  const sealed = known?.commit?.signature || known?.commit?.confirmed || known?.done24 || state.days.some((day) => Object.hasOwn(day.hours, hour))
  if (!open.samples.length || sealed) {
    state.open = null
    return false
  }
  // A state write can fail after the hour was saved. Recover that exact record even if a stale
  // invocation collected different samples. Replacing it would change the public commitment.
  const existing = parseCohort(await store.get(cohortKey(hour)))
  if (existing && (existing.hour !== hour || !existing.samples.length)) throw new Error(`invalid stored hour ${hour}`)
  if (known && !existing) throw new Error(`missing stored hour ${hour}`)
  const record: CohortRecord = existing ?? { v: 1, method: TRACK_METHOD.version, hour, samples: open.samples }
  // A clock reversal can add fresh samples to an indexed hour before its first signature.
  const additions = known ? open.samples.filter((sample) => !record.samples.some((old) => old.mint === sample.mint)) : []
  record.samples.push(...additions)
  const method = versionOf(record)
  const sha256 = await sha256Hex(canonicalFirstSight(hour, record.samples, method))
  const rows = record.samples.map(rowOf)
  const wrote = !existing || additions.length > 0
  if (wrote) await store.put(cohortKey(hour), JSON.stringify(record))
  else state.recent = state.recent.filter((ref) => ref.hour !== hour || record.samples[ref.i]?.mint === ref.mint)
  const commit = known?.commit?.sha256 === sha256 ? known.commit : newCommit(sha256, method, known?.commit)
  if (known) Object.assign(known, { n: rows.length, rows, commit })
  else state.cohorts.push({ hour, n: rows.length, done24: false, done72: false, rows, commit })
  state.open = null
  return wrote
}

async function scanNext(run: Ctx, state: TrackState, runStart: number, left: () => number): Promise<'scanned' | 'retry'> {
  const item = state.queue[0]
  item.attempts++
  let xray: XRayResponse | null
  try {
    xray = await buildXRay(run, item.mint)
  } catch (error) {
    // Rate limited or unreachable: tried again on a later run, while the scan window lasts. It goes to the back
    // of the queue so the next pick is not held up behind it.
    state.counts.failedScans++
    state.queue.push(state.queue.shift() as QueueItem)
    logTrack('scan', error)
    return 'retry'
  }
  state.queue.shift()
  state.counts.scans++
  const locked = xray ? await lockedShareOf(run, item.mint, xray, left) : null
  addSample(state, sampleOf(item, xray, 'not_found', locked), runStart)
  return 'scanned'
}

// ── Outcomes ─────────────────────────────────────────────────────────────────

function outcomeFrom(attributes: Json | undefined, at: string): TrackOutcome {
  if (!attributes) return { at, read: 'missing', liquidityUsd: null, priceUsd: null, fdvUsd: null, volume24hUsd: null }
  return {
    at,
    read: 'ok',
    liquidityUsd: sig(num(attributes.total_reserve_in_usd)),
    priceUsd: sig(num(attributes.price_usd)),
    fdvUsd: sig(num(attributes.fdv_usd)),
    volume24hUsd: sig(num(attributes.volume_usd?.h24)),
  }
}

const field = (horizon: Horizon) => (horizon === 24 ? 'h24' : 'h72') as 'h24' | 'h72'
const doneKey = (horizon: Horizon) => (horizon === 24 ? 'done24' : 'done72') as 'done24' | 'done72'

interface OutcomeWork {
  calls: number
  measured: number
  writes: number
  archived: number
}

/**
 * Reads the outcomes that fell due: one batched call per 30 tokens, one write per hour record and horizon.
 * Returns true when the state changed.
 */
async function settleOutcomes(run: Ctx, store: Store, state: TrackState, now: number, left: () => number, work: OutcomeWork): Promise<boolean> {
  let changed = false
  const canCall = () => work.calls < MAX_OUTCOME_CALLS_PER_RUN && left() >= TRACK_COST.outcomeCall
  for (const ref of state.cohorts) {
    for (const horizon of HORIZONS) {
      if (ref[doneKey(horizon)] || now < hourEnd(ref.hour) + horizon * HOUR) continue
      if (!canCall()) return changed
      let cohort: CohortRecord | null
      try {
        cohort = parseCohort(await store.get(cohortKey(ref.hour)))
      } catch (error) {
        logTrack('cohort read', error)
        return changed
      }
      const key = field(horizon)
      changed = true
      if (!cohort) {
        // The hour's record is gone (it should not happen): its tokens stay counted, as unread at this horizon.
        logTrack('cohort lookup', new Error(`no record for ${ref.hour}`))
        markUnread(ref.rows, horizon)
        ref[doneKey(horizon)] = true
        continue
      }
      const due = cohort.samples.filter((s) => s[key] === null && now - Date.parse(s.t0) >= horizon * HOUR)
      let wrote = false
      for (let k = 0; k < due.length && canCall(); k += MULTI_CHUNK) {
        const chunk = due.slice(k, k + MULTI_CHUNK)
        work.calls++
        state.counts.outcomeCalls++
        const res = await run.cg.get<Json>(`${NET}/tokens/multi/${chunk.map((s) => s.mint).join(',')}`, { ttl: 60 }).catch(() => null)
        const at = iso(Date.now())
        if (res && res.ok && !res.stale) {
          const rows = new Map<string, Json>()
          for (const row of (Array.isArray(res.data?.data) ? res.data.data : []) as Json[]) {
            const address = row?.attributes?.address
            if (typeof address === 'string') rows.set(address, row.attributes)
          }
          for (const sample of chunk) sample[key] = outcomeFrom(rows.get(sample.mint), at)
          work.measured += chunk.length
          state.counts.outcomes += chunk.length
          wrote = true
          continue
        }
        // CoinGecko did not answer: tried again next run, and recorded as unreadable once it is hours late.
        for (const sample of chunk) {
          if (now - (Date.parse(sample.t0) + horizon * HOUR) < OUTCOME_GIVE_UP_MS) continue
          sample[key] = { at, read: 'failed', liquidityUsd: null, priceUsd: null, fdvUsd: null, volume24hUsd: null }
          state.counts.outcomes++
          wrote = true
        }
      }
      if (wrote) {
        try {
          await store.put(cohortKey(ref.hour), JSON.stringify(cohort))
          work.writes++
        } catch (error) {
          logTrack('cohort write', error)
          return changed
        }
      }
      // The report's rows follow the stored record.
      ref.rows = cohort.samples.map(rowOf)
      ref.n = ref.rows.length
      if (cohort.samples.every((s) => s[key] !== null)) ref[doneKey(horizon)] = true
    }
  }
  return changed
}

/** Hours with all their outcomes in move from the state to their day key, so the state stays about three days long. */
async function archiveFinished(store: Store, state: TrackState, work: OutcomeWork, now: number, checked: ReadonlySet<Sendable>): Promise<boolean> {
  let changed = false
  // A transaction still unresolved gets one last status call (this run's) before the hour is archived and it is
  // called missed; while devnet cannot be asked, the hour waits, but not past its last outcome read's time limit.
  const unresolved = (c: LiveCohort) => !!c.commit && c.commit.signature !== null && !c.commit.confirmed && !checked.has(c.commit)
  const finished = (c: LiveCohort) => c.done24 && c.done72 && (!unresolved(c) || now >= hourEnd(c.hour) + HORIZONS[1] * HOUR + OUTCOME_GIVE_UP_MS)
  const days = [...new Set(state.cohorts.filter(finished).map((c) => dayOf(c.hour)))].slice(0, MAX_DAY_WRITES_PER_RUN)
  for (const day of days) {
    const ref = state.days.find((d) => d.day === day)
    let record: DayRecord
    try {
      record = parseDay(await store.get(dayKey(day))) ?? { v: 1, day, hours: {} }
    } catch (error) {
      logTrack('day read', error)
      return changed
    }
    // A read that lags behind the last write would drop hours already moved there: wait for a later run.
    if (ref && Object.keys(ref.hours).some((hour) => !Array.isArray(record.hours[hour]))) {
      logTrack('day read', new Error(`${day} is behind`))
      continue
    }
    const moving = state.cohorts.filter((c) => finished(c) && dayOf(c.hour) === day)
    // The stored aggregate, if it covers exactly the hours the key holds: then only the moving hours are added to it.
    const before = rowsByHourOf(record.hours)
    const prior = decodeAgg(record.agg)
    const extend = prior !== null && sameCounts(prior.rowsByHour, before) && !moving.some((c) => Object.hasOwn(before, c.hour))
    for (const c of moving) {
      record.hours[c.hour] = c.rows
      if (!c.commit) continue
      // 72 h after the hour: a transaction not confirmed by now never landed in time.
      if (!c.commit.confirmed) c.commit.missed = true
      record.commits = { ...record.commits, [c.hour]: c.commit }
    }
    // A new rev for this write, and the day's rows pre-aggregated: the report adds these up instead of the rows. A key
    // written before aggregates existed keeps going without one (the report counts its rows, as before); one whose
    // aggregate no longer matches its rows (written meanwhile by code that did not know of it) is aggregated afresh.
    record.rev = newRev()
    const rowsByHour = rowsByHourOf(record.hours)
    let agg: StoredAgg | undefined
    if (extend) {
      const added = aggOf(moving.map((c) => c.rows))
      const q = { ...prior.q }
      moving.forEach((c, k) => (q[c.hour] = added.seq[k]))
      agg = encodeAgg(mergeAggs([prior.agg, added]), rowsByHour, q)
    } else if (Object.keys(before).length === 0 || record.agg !== undefined) {
      const lists = Object.entries(record.hours).filter(([, rows]) => Array.isArray(rows))
      const all = aggOf(lists.map(([, rows]) => rows))
      agg = encodeAgg(all, rowsByHour, Object.fromEntries(lists.map(([hour], k) => [hour, all.seq[k]])))
    }
    if (agg) record.agg = agg
    else delete record.agg
    try {
      await store.put(dayKey(day), serializeDay(record))
      work.writes++
    } catch (error) {
      logTrack('day write', error)
      return changed
    }
    if (ref) {
      ref.hours = rowsByHour
      ref.rev = record.rev
    } else state.days.push({ day, hours: rowsByHour, rev: record.rev })
    state.cohorts = state.cohorts.filter((c) => !moving.includes(c))
    work.archived += moving.length
    changed = true
  }
  return changed
}

// ── Commitments ──────────────────────────────────────────────────────────────

type CommitField = (typeof COMMIT_FIELDS)[number]
const SOURCE_ORDER: TrackSource[] = ['trending', 'new']

/** How each committed field is read from a sample. Only first-sight facts: nothing measured after the verdict. */
const COMMIT_VALUE: Record<CommitField, (s: TrackSample) => unknown> = {
  mint: (s) => s.mint,
  sources: (s) => SOURCE_ORDER.filter((x) => s.sources.includes(x)),
  seenAt: (s) => s.seenAt,
  radarQuickRisk: (s) => s.radar.quickRisk,
  radarLiquidityUsd: (s) => s.radar.liquidityUsd,
  radarPriceUsd: (s) => s.radar.priceUsd,
  verdictAt: (s) => s.scan?.at,
  verdict: (s) => s.scan?.verdict,
  score: (s) => s.scan?.score,
  incomplete: (s) => s.scan?.incomplete,
  scanError: (s) => s.scanError,
  t0: (s) => s.t0,
  baseLiquidityUsd: (s) => s.base.liquidityUsd,
  basePriceUsd: (s) => s.base.priceUsd,
  baseFdvUsd: (s) => s.scan?.fdvUsd,
  gtScore: (s) => s.scan?.gtScore,
  mintAuthority: (s) => s.scan?.mintAuthority,
  freezeAuthority: (s) => s.scan?.freezeAuthority,
  top10Pct: (s) => s.scan?.top10Pct,
  lpLockedPct: (s) => s.scan?.lpLockedPct,
}

/**
 * The fields each method version commits for an hour, in order. v1 is COMMIT_FIELDS and is frozen: hours committed
 * under v1 are checked against exactly this list forever. A new version adds its own entry instead of editing one.
 */
const COMMIT_FIELDS_BY_VERSION: Readonly<Record<string, ReadonlyArray<CommitField>>> = { v1: COMMIT_FIELDS }

/** The version a stored hour was committed under: records and commitments written before the field existed are v1. */
const versionOf = (x: { method?: string } | null | undefined): string => x?.method ?? 'v1'

function commitFieldsOf(method: string): ReadonlyArray<CommitField> {
  const fields = Object.hasOwn(COMMIT_FIELDS_BY_VERSION, method) ? COMMIT_FIELDS_BY_VERSION[method] : undefined
  if (!fields) throw new Error(`no commitment fields for method ${method}`)
  return fields
}

/**
 * An hour's first-sight records as the canonical JSON its commitment hashes: the fields of its method version (v1:
 * COMMIT_FIELDS) in that order (missing values as null), tokens sorted by address, numbers as JSON.stringify writes
 * them. `method` is the version the hour was collected under (`record.method ?? 'v1'`).
 */
export function canonicalFirstSight(hour: string, samples: TrackSample[], method = 'v1'): string {
  const fields = commitFieldsOf(method)
  const tokens = [...samples].sort((a, b) => byText(a.mint, b.mint)).map((s) => Object.fromEntries(fields.map((f) => [f, COMMIT_VALUE[f](s) ?? null])))
  return JSON.stringify({ commitment: `${TRACK_METHOD.name} ${method}`, hour, tokens })
}

/** The memo an hour's commitment writes on devnet, under the method version the hour was collected under. */
export const commitMemo = (hour: string, sha256: string, method = 'v1') => `${TRACK_METHOD.name} ${method} ${hour} ${sha256}`

function newCommit(sha256: string, method: string, previous?: Commit): Commit {
  const commit: Commit = { sha256, signature: null, sentAt: null, confirmed: false, tries: 0, retryAt: null, missed: false, method }
  if (previous) commit.replaced = [...(previous.replaced ?? []), { sha256: previous.sha256, signature: previous.signature }]
  return commit
}

/** The method as canonical JSON: exactly the bytes its commitment hashes (served at /v1/track-record/method). */
export function canonicalMethod(): string {
  return JSON.stringify({ commitment: `${TRACK_METHOD.name} ${TRACK_METHOD.version} method`, method: TRACK_METHOD })
}

let methodHash: Promise<string> | null = null

/** The SHA-256 of the canonical method, once per isolate. */
export function methodSha256(): Promise<string> {
  methodHash ??= sha256Hex(canonicalMethod()).catch((error) => {
    methodHash = null
    throw error
  })
  return methodHash
}

/** The memo of the method's commitment: the hash, and how many outcomes had been recorded when it was sent. */
export const methodMemo = (sha256: string, outcomes: number) => `${TRACK_METHOD.name} ${TRACK_METHOD.version} method ${sha256} outcomes ${outcomes}`

function newMethodCommit(sha256: string, previous?: MethodCommit): MethodCommit {
  const commit: MethodCommit = { sha256, version: TRACK_METHOD.version, frozenAt: TRACK_METHOD.frozenAt, signature: null, sentAt: null, confirmed: false, tries: 0, retryAt: null, samples: null, outcomes: null }
  if (previous) {
    const { sha256: hash, version, frozenAt, signature, confirmed, outcomes } = previous
    commit.previous = [...(previous.previous ?? []), { sha256: hash, version, frozenAt, signature, confirmed, outcomes }]
  }
  return commit
}

/** Samples recorded so far: the current hour, the hours waiting for outcomes, and the finished days. */
function samplesRecorded(state: TrackState): number {
  let n = state.open?.samples.length ?? 0
  for (const d of state.days) for (const count of Object.values(d.hours)) n += count
  for (const c of state.cohorts) if (!state.days.some((d) => c.hour in d.hours)) n += c.n
  return n
}

/** Sends that failed or never landed before the hour is given up (it is then missed rather than retried for a day). */
const COMMIT_MAX_TRIES = 6
/**
 * Slots after the one its blockhash was fetched at by which a transaction not found has surely expired: a blockhash
 * lasts 150 blocks, and blocks never outnumber slots, so this holds unless more than half the slots were skipped.
 */
const COMMIT_EXPIRED_SLOTS = 300
/** A round that reaches its sign step this long after it started (a slow round, or one working from an old read) leaves the send to the next run. */
const SIGN_MAX_AGE_MS = 3 * MINUTE
/** An hour is not signed this close to its deadline: the memo must be on devnet before the first outcome read. */
const SIGN_DEADLINE_MARGIN_MS = MINUTE

/** What an hour's and the method's commitments share: a transaction that is sent, confirmed, or tried again later. */
interface Sendable {
  signature: string | null
  sentAt: string | null
  confirmed: boolean
  tries: number
  retryAt: string | null
  missed?: boolean
  sending?: boolean
  slot?: number
  unseen?: number
}

/** A send failed, or a sent transaction never landed: tried again after a wait. An hour gives up after a few tries. */
function retryLater(commit: Sendable, now: number, giveUp = true): void {
  commit.signature = null
  commit.sentAt = null
  commit.confirmed = false
  delete commit.sending
  delete commit.slot
  delete commit.unseen
  commit.tries++
  commit.retryAt = iso(now + COMMIT_BACKOFF_MS[Math.min(commit.tries, COMMIT_BACKOFF_MS.length) - 1])
  if (giveUp && commit.tries >= COMMIT_MAX_TRIES) commit.missed = true
}

/**
 * An hour's commitment proves something only if it is on devnet before the hour's first outcome is read: from 24 h
 * after the hour ends, or as soon as any of its 24 h outcomes is in, it is never sent again.
 */
function pastCommitDeadline(c: LiveCohort, now: number): boolean {
  return now >= hourEnd(c.hour) + HORIZONS[0] * HOUR || c.done24 || c.rows.some((row) => row[0][ROW_AT[24].code] !== '-')
}

interface CommitWork {
  calls: number
  /** The hour whose transaction this run sent. */
  sent: string | null
  /** Whether this run sent the method's transaction. */
  method: boolean
  confirmed: number
  /** Commitments a status call answered for in this run. */
  checked: Set<Sendable>
}

interface SignatureStatus {
  slot?: number
  err: unknown
  confirmationStatus?: 'processed' | 'confirmed' | 'finalized' | null
}

/** The one commitment a run sends, chosen before its outcome reads, with request budget kept back for it. */
interface PlannedSend {
  commit: Sendable
  /** The hour and its cohort, or null for the method's commitment. */
  hour: string | null
  cohort: LiveCohort | null
  /** Subrequests each devnet call may take (one per configured endpoint); two calls are kept back. */
  cost: number
}

/** Signed and marked in the state; broadcast once the state that names its signature is saved. */
interface SignedSend {
  plan: PlannedSend
  wire: string
}

/** The method commitments recorded in METHOD_KEY, by version. */
interface MethodMarks {
  v: 1
  versions: Record<string, { sha256: string; signature: string | null; sentAt: string | null; samples: number | null; outcomes: number | null; markedAt: string }>
}

async function readMethodMarks(store: Store): Promise<MethodMarks | null> {
  const raw = await store.get(METHOD_KEY)
  if (raw === null) return null
  const parsed = JSON.parse(raw) as Partial<MethodMarks> | null
  if (!parsed || parsed.v !== 1 || typeof parsed.versions !== 'object' || parsed.versions === null) throw new Error('unrecognised method marker')
  return parsed as MethodMarks
}

/**
 * Records a confirmed method commitment in METHOD_KEY once: an entry, once there, is never changed. Returns whether
 * the key now holds this version (it may hold it already: then nothing is written).
 */
async function markMethod(store: Store, commit: MethodCommit, now: number, work: { writes: number }): Promise<boolean> {
  try {
    const marks = (await readMethodMarks(store)) ?? { v: 1, versions: {} }
    if (marks.versions[commit.version]) return true
    const { sha256, signature, sentAt, samples, outcomes } = commit
    marks.versions[commit.version] = { sha256, signature, sentAt, samples, outcomes, markedAt: iso(now) }
    await store.put(METHOD_KEY, JSON.stringify(marks))
    work.writes++
    return true
  } catch (error) {
    logTrack('method marker', error)
    return false
  }
}

/**
 * Sending a commitment takes three steps, so a lost state write can never cause a second, duplicate memo:
 *  1. `planCommit`, before any outcome read: hours past their deadline are marked missed, transactions signed in
 *     earlier runs are looked up with one `getSignatureStatuses` call, and the next one to send is chosen (the
 *     method's first, then the oldest hour), with two devnet calls' worth of subrequests kept back for it.
 *  2. `signCommit`, at the end of the round: a fresh blockhash, the signed Memo transaction, and in the state its
 *     signature (the first 64 bytes of the wire transaction, known before it is sent) marked `sending`.
 *  3. `broadcastCommit`, only after the round's single state write saved that marker.
 * Whatever happens to the broadcast, the next run resolves the marked signature by its status: confirmed, still
 * waiting, or not found by two runs (or far past its blockhash's lifetime), and only then sent again. No extra KV
 * write: the marker rides on the state write the round makes anyway. The method's hash is committed once per version
 * and never given up; an hour until its first outcome read. Returns true when the state changed.
 */
async function planCommit(run: Ctx, state: TrackState, now: number, left: () => number, work: CommitWork): Promise<{ changed: boolean; plan: PlannedSend | null }> {
  let changed = false
  // A commitment made after the first outcome read would prove nothing: from then on an hour without one is missed.
  for (const c of state.cohorts) {
    const commit = c.commit
    if (commit && !commit.missed && !commit.confirmed && commit.signature === null && pastCommitDeadline(c, now)) {
      commit.missed = true
      changed = true
    }
  }
  // The method this code runs: a new version (or a first run) starts a new commitment. A version is committed once:
  // if one of this version is confirmed (or on its way) with another hash, the method changed without a new version.
  const methodHashNow = await methodSha256()
  const stored = state.methodCommit
  if (stored?.sha256 !== methodHashNow) {
    if (stored && stored.version === TRACK_METHOD.version && (stored.confirmed || stored.signature !== null)) {
      logTrack('method', new Error(`${stored.version} is committed with hash ${stored.sha256.slice(0, 16)}…, this code's is ${methodHashNow.slice(0, 16)}…: give the method a new version. Nothing is sent.`))
      return { changed, plan: null }
    }
    state.methodCommit = newMethodCommit(methodHashNow, stored)
    changed = true
  }
  const method = state.methodCommit as MethodCommit
  if (!run.env.STAMP_RELAYER_SECRET_KEY?.trim()) return { changed, plan: null }
  const cost = rpcUrls(run.env, 'devnet').length

  // Signed in an earlier run and not confirmed yet (broadcast or not): one call for all of them.
  const isWaiting = (x: Sendable | undefined): x is Sendable => !!x && x.signature !== null && !x.confirmed && x.sentAt !== null && Date.parse(x.sentAt) < now
  const candidates: Array<{ commit: Sendable | undefined; cohort: LiveCohort | null }> = [{ commit: method, cohort: null }, ...state.cohorts.map((c) => ({ commit: c.commit, cohort: c }))]
  const waiting = candidates.filter((x): x is { commit: Sendable; cohort: LiveCohort | null } => isWaiting(x.commit))
  if (waiting.length > 0 && left() >= cost) {
    work.calls++
    const res = await rpcCall<{ context?: { slot?: unknown }; value?: unknown }>(run.env, run.fetchFn, 'getSignatureStatuses', [waiting.map((x) => x.commit.signature), { searchTransactionHistory: true }], {
      cluster: 'devnet',
      timeoutMs: 6000,
    })
    const statuses = 'error' in res ? null : res.result?.value
    if ('error' in res) logTrack('commitment status', new Error(res.error.slice(0, 160)))
    // An answer without one entry per signature says nothing: they are all still waiting.
    else if (!Array.isArray(statuses) || statuses.length !== waiting.length) logTrack('commitment status', new Error('no status list in the answer'))
    else {
      const slotNow = typeof res.result.context?.slot === 'number' ? res.result.context.slot : null
      waiting.forEach(({ commit, cohort }, i) => {
        const status = (statuses[i] ?? null) as SignatureStatus | null
        work.checked.add(commit)
        if (status && status.err == null && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized')) {
          commit.confirmed = true
          commit.retryAt = null
          delete commit.sending
          delete commit.unseen
          work.confirmed++
          changed = true
        } else if (status && status.err != null) {
          // Failed on-chain: its memo is not there. Safe to send again, unless it is an hour past its deadline.
          retryLater(commit, now, cohort !== null)
          if (cohort && pastCommitDeadline(cohort, now)) commit.missed = true
          changed = true
        } else if (!status && now - Date.parse(commit.sentAt as string) > COMMIT_DROP_MS) {
          // Not found after its blockhash could have expired (never broadcast, or dropped). One node's answer may lag:
          // sent again only when a second run agrees, or devnet is far past the slot it was signed at.
          const expired = slotNow !== null && typeof commit.slot === 'number' && slotNow >= commit.slot + COMMIT_EXPIRED_SLOTS
          if (expired || (commit.unseen ?? 0) >= 1) {
            retryLater(commit, now, cohort !== null)
            if (cohort && pastCommitDeadline(cohort, now)) commit.missed = true
          } else commit.unseen = 1
          changed = true
        }
      })
    }
  }

  // Next to send, once its wait after a failure is over: the method, then the oldest hour before its deadline.
  const ready = (x: Sendable) => x.signature === null && !x.missed && !x.confirmed && (x.retryAt === null || Date.parse(x.retryAt) <= now)
  const dueHour = ready(method) ? undefined : state.cohorts.find((c) => c.commit && ready(c.commit) && !pastCommitDeadline(c, now))
  if ((!ready(method) && !dueHour) || left() < 2 * cost) return { changed, plan: null }
  return { changed, plan: dueHour ? { commit: dueHour.commit as Commit, hour: dueHour.hour, cohort: dueHour, cost } : { commit: method, hour: null, cohort: null, cost } }
}

/**
 * Step 2: a fresh blockhash and the signed transaction; its signature goes into the state, marked `sending`, before
 * anything is broadcast. The method's memo counts the outcomes recorded at this moment. Returns null (and marks
 * nothing) when it should not be sent now: the round is too old, the hour's deadline came during the round (it is
 * then missed), the method is already recorded as committed, or no blockhash or key could be had.
 */
async function signCommit(run: Ctx, store: Store, state: TrackState, plan: PlannedSend, work: CommitWork, runStart: number): Promise<SignedSend | null> {
  const { commit, hour, cohort } = plan
  // Checked here and again once the blockhash is in, just before signing (the clock moves on during calls).
  const tooLate = (): boolean => {
    const at = Date.now()
    if (at - runStart > SIGN_MAX_AGE_MS) {
      logTrack('commitment', new Error(`the round took ${Math.round((at - runStart) / 1000)} s: the next run sends`))
      return true
    }
    // The hour's deadline came during the round (or is about to): it is missed, never sent.
    if (cohort && pastCommitDeadline(cohort, at + SIGN_DEADLINE_MARGIN_MS)) {
      commit.missed = true
      return true
    }
    return false
  }
  if (tooLate()) return null
  const method = state.methodCommit as MethodCommit
  if (hour === null) {
    // Once per version, whatever the state says: a version recorded as committed is taken from the record instead.
    const mark = (await readMethodMarks(store))?.versions[method.version]
    if (mark) {
      logTrack('method', new Error(`${method.version} is already committed (${METHOD_KEY}): not sent again`))
      if (mark.sha256 === method.sha256) Object.assign(method, { signature: mark.signature, sentAt: mark.sentAt, samples: mark.samples, outcomes: mark.outcomes, confirmed: true, retryAt: null })
      state.methodMarked = mark.sha256
      return null
    }
  }
  const relayer = await loadRelayer(run)
  if (!relayer) return null
  const outcomes = state.counts.outcomes
  const memoText = hour !== null ? commitMemo(hour, (commit as Commit).sha256, versionOf(commit as Commit)) : methodMemo(method.sha256, outcomes)
  work.calls++
  const latest = await rpcCall<{ context?: { slot?: unknown }; value: { blockhash: string } }>(run.env, run.fetchFn, 'getLatestBlockhash', [{ commitment: 'confirmed' }], { cluster: 'devnet', timeoutMs: 6000 })
  if ('error' in latest || !latest.result?.value?.blockhash) {
    logTrack('commitment blockhash', new Error('error' in latest ? latest.error.slice(0, 160) : 'no blockhash'))
    return null
  }
  if (tooLate()) return null
  const message = buildMemoMessage({ feePayer: relayer.address, signer: relayer.address, memo: memoText, recentBlockhash: latest.result.value.blockhash })
  const signed = await relayer.sign(message)
  const wire = encodeWireTransaction([signed], message)
  // A single-signature transaction: its signature is the 64 bytes after the one-byte signature count.
  commit.signature = encodeBase58(wire.slice(1, 65))
  commit.sentAt = iso(Date.now())
  commit.retryAt = null
  commit.sending = true
  delete commit.unseen
  const slot = latest.result.context?.slot
  if (typeof slot === 'number' && Number.isFinite(slot)) commit.slot = slot
  else delete commit.slot
  if (hour === null) {
    method.samples = samplesRecorded(state)
    method.outcomes = outcomes
  }
  return { plan, wire: bytesToBase64(wire) }
}

/** Step 3, after the state write: the broadcast. A failure needs no write: the next runs find the signature missing and send again. */
async function broadcastCommit(run: Ctx, signed: SignedSend, work: CommitWork): Promise<void> {
  work.calls++
  const sent = await rpcCall<string>(run.env, run.fetchFn, 'sendTransaction', [signed.wire, { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 5 }], {
    cluster: 'devnet',
    timeoutMs: 10_000,
  })
  // A node that timed out may have forwarded it anyway; the next one then reports it as already processed.
  if ('error' in sent && !/already been processed/i.test(sent.error)) {
    logTrack('commitment send', new Error(sent.error.slice(0, 160)))
    return
  }
  if (signed.plan.hour !== null) work.sent = signed.plan.hour
  else work.method = true
}

/**
 * confirmed: on devnet. sent: signed and sent, not yet seen confirmed (with `sending` set on the view while this
 * code has not yet seen it on devnet at all). pending: not sent yet. missed: none landed before the first outcome
 * read. none: stored before commitments existed. The card says `sending` for the former (see `cardStatus`).
 */
export type CommitStatus = 'confirmed' | 'sent' | 'pending' | 'missed' | 'none'

export function commitStatus(commit: Commit | undefined): CommitStatus {
  if (!commit) return 'none'
  if (commit.confirmed) return 'confirmed'
  if (commit.missed) return 'missed'
  return commit.signature ? 'sent' : 'pending'
}

/** The card's status: `sending` for a transaction signed and sent but not yet seen on devnet. */
const cardStatus = (view: { status: CommitStatus; sending?: true }): TrackCommitStatus => (view.sending ? 'sending' : view.status)

/** An hour's commitment as the report and the index show it. */
export interface CommitView {
  hour: string
  tokens: number
  status: CommitStatus
  /** Present (true) while the transaction is signed and sent but not yet seen on devnet. */
  sending?: true
  sha256: string | null
  memo: string | null
  signature: string | null
  /** Null while `sending`: the transaction may never land, so nothing links to it until it is seen. */
  explorerUrl: string | null
  sentAt: string | null
  /** The canonical first-sight JSON the hash is taken of. */
  canonical: string
}

const canonicalLink = (hour: string) => `/v1/track-record/commitments?hour=${hour}`

function commitView(hour: string, tokens: number, commit: Commit | undefined): CommitView {
  const signature = commit?.signature ?? null
  const status = commitStatus(commit)
  const sending = status === 'sent' && commit?.sending === true
  return {
    hour,
    tokens,
    status,
    ...(sending ? { sending: true as const } : {}),
    sha256: commit?.sha256 ?? null,
    memo: commit ? commitMemo(hour, commit.sha256, versionOf(commit)) : null,
    signature,
    explorerUrl: signature && !sending ? explorerTxUrl(signature, 'devnet') : null,
    sentAt: commit?.sentAt ?? null,
    canonical: canonicalLink(hour),
  }
}

// ── Cron ─────────────────────────────────────────────────────────────────────

export interface TrackRunReport {
  skipped: 'disabled' | 'storage' | null
  /** The hour written to its own key in this run. */
  flushed: string | null
  expired: number
  polled: boolean
  picked: number
  scanned: number
  outcomeCalls: number
  outcomes: number
  /** Finished hours moved to their day key. */
  archived: number
  /** The hour whose commitment this run sent, devnet calls made for commitments, and commitments seen confirmed. */
  committed: string | null
  /** Whether this run sent the method's commitment. */
  committedMethod: boolean
  commitCalls: number
  confirmed: number
  writes: number
  /** Subrequests the invocation had spent when the run ended, by the meter's count. */
  spent: number
}

/**
 * One track-record round. Runs after the watchdog in the same cron invocation and spends only the
 * subrequests it left (`spent` reads the invocation's meter). Never throws.
 */
export async function runTrackRecord(ctx: Ctx, options: { spent?: () => number; scheduledTime?: number } = {}): Promise<TrackRunReport> {
  const report: TrackRunReport = {
    skipped: null,
    flushed: null,
    expired: 0,
    polled: false,
    picked: 0,
    scanned: 0,
    outcomeCalls: 0,
    outcomes: 0,
    archived: 0,
    committed: null,
    committedMethod: false,
    commitCalls: 0,
    confirmed: 0,
    writes: 0,
    spent: 0,
  }
  if (!trackingEnabled(ctx.env)) return { ...report, skipped: 'disabled' }
  const meter = meterFetch(ctx.fetchFn)
  const spent = options.spent ?? meter.spent
  const limit = subrequestLimit(ctx.env)
  const left = () => limit - SUBREQUEST_RESERVE - spent()
  // The watchdog's patience: nobody waits on the cron, so slow optional sources get time to answer.
  const run: Ctx = { ...createCtx(ctx.env, meter.fetch, ctx.waitUntil), sourceTimeoutMs: Math.max(ctx.sourceTimeoutMs, 8000) }
  const store = getStore(ctx.env)
  const now = Date.now()
  const done = () => ({ ...report, spent: spent() })

  let state: TrackState
  try {
    const raw = await store.get(STATE_KEY)
    // No state, but a method already committed: a read that lost it, not a first run. Starting over would commit
    // the method a second time, so nothing is reset or sent.
    if (raw === null && (await store.get(METHOD_KEY)) !== null) {
      logTrack('state read', new Error(`${STATE_KEY} is missing while ${METHOD_KEY} exists: nothing is reset or sent`))
      return { ...done(), skipped: 'storage' }
    }
    state = parseState(raw)
  } catch (error) {
    logTrack('state read', error)
    return { ...done(), skipped: 'storage' }
  }
  let changed = false
  if (state.startedAt === null) {
    state.startedAt = iso(now)
    changed = true
  }

  // The previous hour's samples go to their own key. Until that write succeeds nothing else happens.
  if (state.open && state.open.hour !== hourOf(now)) {
    try {
      const hour = state.open.hour
      if (state.open.samples.length) report.flushed = hour
      if (await flushOpen(store, state)) report.writes++
      changed = true
    } catch (error) {
      logTrack('cohort write', error)
      return { ...done(), skipped: 'storage' }
    }
  }

  // Picks that waited too long for a scan stay in the sample, without a verdict.
  const late = state.queue.filter((item) => now - Date.parse(item.seenAt) > SCAN_WINDOW_MS)
  if (late.length > 0) {
    state.queue = state.queue.filter((item) => !late.includes(item))
    // Why it has no verdict: its scans failed, or none could run for lack of request budget.
    for (const item of late) addSample(state, sampleOf(item, null, item.attempts > 0 ? 'failed' : 'no_budget'), now)
    report.expired = late.length
    changed = true
  }

  const work: OutcomeWork = { calls: 0, measured: 0, writes: 0, archived: 0 }
  const commitWork: CommitWork = { calls: 0, sent: null, method: false, confirmed: 0, checked: new Set() }
  let plan: PlannedSend | null = null
  try {
    // Scans first: a verdict is worth recording only minutes after first sight.
    let retry = false
    const scanQueue = async () => {
      while (!retry && state.queue.length > 0 && report.scanned < MAX_SCANS_PER_RUN && left() >= TRACK_COST.xray) {
        changed = true
        if ((await scanNext(run, state, now, left)) === 'retry') retry = true
        else report.scanned++
      }
    }
    await scanQueue()
    if (!retry && state.queue.length === 0 && report.scanned < MAX_SCANS_PER_RUN && left() >= TRACK_COST.poll + TRACK_COST.xray) {
      const before = state.queue.length
      report.polled = true
      changed = true
      await pollRadar(run, state, now)
      report.picked = state.queue.length - before
      await scanQueue()
    }

    // The method's hash, and finished hours' hashes, go on-chain before any of their outcomes is read: due hours are
    // settled and the next transaction chosen here, sent at the end of the round. Its own failures stay its own.
    try {
      const planned = await planCommit(run, state, now, left, commitWork)
      if (planned.changed) changed = true
      plan = planned.plan
    } catch (error) {
      changed = true
      logTrack('commitment', error)
    }
    // The outcome reads leave the chosen transaction's two devnet calls alone.
    const kept = plan ? 2 * plan.cost : 0
    const leftAfterCommit = () => left() - kept

    if (await settleOutcomes(run, store, state, now, leftAfterCommit, work)) changed = true
    if (await archiveFinished(store, state, work, now, commitWork.checked)) changed = true
  } catch (error) {
    // Whatever was done so far is still saved below.
    logTrack('round', error)
  }

  // The chosen transaction is signed and its signature saved with the state before it is broadcast.
  let signed: SignedSend | null = null
  if (plan) {
    changed = true
    try {
      const scheduled = options.scheduledTime ?? now
      signed = await signCommit(run, store, state, plan, commitWork, Number.isFinite(scheduled) ? Math.min(now, scheduled) : now)
    } catch (error) {
      logTrack('commitment', error)
    }
  }
  // A confirmed method commitment is recorded once in its own key (one write per version): see METHOD_KEY.
  const mc = state.methodCommit
  if (mc?.confirmed && mc.version === TRACK_METHOD.version && state.methodMarked !== mc.sha256 && (await markMethod(store, mc, now, work))) {
    state.methodMarked = mc.sha256
    changed = true
  }

  report.outcomeCalls = work.calls
  report.outcomes = work.measured
  report.archived = work.archived
  report.writes += work.writes

  let saved = false
  if (changed) {
    state.lastRunAt = iso(now)
    try {
      await store.put(STATE_KEY, JSON.stringify(state))
      report.writes++
      saved = true
    } catch (error) {
      logTrack('state write', error)
    }
  }
  // Never broadcast a transaction whose signature the state does not hold: the next run could not tell it was sent.
  if (signed && saved) {
    try {
      await broadcastCommit(run, signed, commitWork)
    } catch (error) {
      logTrack('commitment send', error)
    }
  }
  report.committed = commitWork.sent
  report.committedMethod = commitWork.method
  report.commitCalls = commitWork.calls
  report.confirmed = commitWork.confirmed
  return done()
}

// ── Outcome classes ──────────────────────────────────────────────────────────

export type OutcomeClass = 'pending' | 'collapsed' | 'survived' | 'unknown'

/**
 * The definition, on plain figures: the read at the horizon (null while pending), whether CoinGecko had no record of
 * the token at first sight, liquidity and price at the verdict, and liquidity and price at the horizon.
 */
function classifyFigures(read: OutcomeRead | null, notFound: boolean, l0: number | null, p0: number | null, lh: number | null, ph: number | null): OutcomeClass {
  if (read === null) return 'pending'
  if (read === 'failed') return 'unknown'
  // Gone from CoinGecko is a collapse only for a token it knew when it was sampled.
  if (read === 'missing') return notFound ? 'unknown' : 'collapsed'
  const liquidityKnown = l0 !== null && l0 > 0 && lh !== null
  const priceKnown = p0 !== null && p0 > 0
  if (liquidityKnown && (lh as number) <= (l0 * (100 - TRACK_METHOD.collapse.liquidityDropPct)) / 100) return 'collapsed'
  if (priceKnown && ph === null) return 'collapsed'
  if (priceKnown && (ph as number) <= (p0 * (100 - TRACK_METHOD.collapse.priceDropPct)) / 100) return 'collapsed'
  return liquidityKnown || priceKnown ? 'survived' : 'unknown'
}

/** Price change from the verdict to a horizon, in %; a token CoinGecko no longer returns or prices counts as -100%. */
function changeFigures(read: OutcomeRead | null, notFound: boolean, p0: number | null, ph: number | null): number | null {
  if (read === null || read === 'failed' || p0 === null || p0 <= 0) return null
  if (read === 'missing') return notFound ? null : -100
  if (ph === null) return -100
  return round((ph / p0 - 1) * 100, 2)
}

/** Whether a sample had collapsed at a horizon, from its stored raw figures and the current definition. */
export function classifyOutcome(sample: Classifiable, horizon: Horizon): OutcomeClass {
  const outcome = sample[field(horizon)]
  return classifyFigures(outcome?.read ?? null, sample.scanError === 'not_found', sample.base.liquidityUsd, sample.base.priceUsd, outcome?.liquidityUsd ?? null, outcome?.priceUsd ?? null)
}

export function priceChangePct(sample: Classifiable, horizon: Horizon): number | null {
  const outcome = sample[field(horizon)]
  return changeFigures(outcome?.read ?? null, sample.scanError === 'not_found', sample.base.priceUsd, outcome?.priceUsd ?? null)
}

/** The same, straight from a stored row. */
function rowClass(row: Row, horizon: Horizon): OutcomeClass {
  const at = ROW_AT[horizon].liquidity
  return classifyFigures(rowRead(row, horizon), rowNotFound(row), row[1], row[2], row[at] as number | null, row[at + 1] as number | null)
}

function rowChange(row: Row, horizon: Horizon): number | null {
  return changeFigures(rowRead(row, horizon), rowNotFound(row), row[2], row[ROW_AT[horizon].liquidity + 1] as number | null)
}

// ── Aggregation ──────────────────────────────────────────────────────────────

export interface HorizonStats {
  /** Not measured yet. */
  pending: number
  /** Collapsed + survived: the denominator of the collapse rate. */
  measured: number
  collapsed: number
  survived: number
  unknown: number
  collapsedPct: number | null
  /** 95% Wilson score interval of the collapse rate, in %. */
  ci95: [number, number] | null
  medianPriceChangePct: number | null
  /** How many price changes the median is taken over. */
  priceChanges: number
  /**
   * The collapse rate divided by the reference group's: all sampled tokens, or in the liquidity tables all tokens in
   * the same band. Null while either has no measured token or the reference has no collapse.
   */
  lift: number | null
}

export interface BucketStats {
  key: string
  label: string
  n: number
  /** Samples whose scan had gaps (an incomplete scan is never rated Low risk). */
  incomplete: number
  h24: HorizonStats
  h72: HorizonStats
}

/** 95% Wilson score interval for k of n, in %. */
export function wilson(k: number, n: number, z = 1.96): [number, number] {
  const p = k / n
  const z2 = z * z
  const denominator = 1 + z2 / n
  const centre = (p + z2 / (2 * n)) / denominator
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator
  return [round(Math.max(0, centre - half) * 100, 1), round(Math.min(1, centre + half) * 100, 1)]
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  // A typed array sorts numerically without a comparator: several times faster on thousands of values.
  const sorted = Float64Array.from(values).sort()
  const mid = sorted.length >> 1
  return round(sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2, 2)
}

interface Tally {
  pending: number
  collapsed: number
  survived: number
  unknown: number
  changes: number[]
}

const newTally = (): Tally => ({ pending: 0, collapsed: 0, survived: 0, unknown: 0, changes: [] })

function count(tally: Tally, outcome: OutcomeClass, change: number | null): void {
  tally[outcome]++
  if (change !== null) tally.changes.push(change)
}

function statsOf(tally: Tally): HorizonStats {
  const { pending, collapsed, survived, unknown, changes } = tally
  const measured = collapsed + survived
  return {
    pending,
    measured,
    collapsed,
    survived,
    unknown,
    collapsedPct: measured > 0 ? round((collapsed / measured) * 100, 1) : null,
    ci95: measured > 0 ? wilson(collapsed, measured) : null,
    medianPriceChangePct: median(changes),
    priceChanges: changes.length,
    lift: null,
  }
}

/** Collapse rate over the reference's, from the counts (not the rounded percentages). */
function liftOf(h: HorizonStats, reference: HorizonStats): number | null {
  if (h.measured === 0 || reference.measured === 0 || reference.collapsed === 0) return null
  return round(h.collapsed / h.measured / (reference.collapsed / reference.measured), 2)
}

function withLift(b: BucketStats, reference: BucketStats): BucketStats {
  return { ...b, h24: { ...b.h24, lift: liftOf(b.h24, reference.h24) }, h72: { ...b.h72, lift: liftOf(b.h72, reference.h72) } }
}

export function horizonStats(samples: Classifiable[], horizon: Horizon): HorizonStats {
  const tally = newTally()
  for (const sample of samples) count(tally, classifyOutcome(sample, horizon), priceChangePct(sample, horizon))
  return statsOf(tally)
}

export const VERDICT_BUCKETS: Array<{ key: VerdictBucket; label: string }> = [
  { key: 'SAFE', label: 'Low risk' },
  { key: 'CAUTION', label: 'Caution' },
  { key: 'DANGER', label: 'High risk' },
  { key: 'UNKNOWN', label: 'Unknown' },
  { key: 'NONE', label: 'No verdict' },
]
const QUICK_BUCKETS: Array<{ key: QuickRiskLevel; label: string }> = [
  { key: 'ok', label: 'Radar check: clear' },
  { key: 'warn', label: 'Radar check: warning' },
  { key: 'high', label: 'Radar check: high risk' },
]
const SOURCE_BUCKETS: Array<{ key: TrackSource; label: string }> = [
  { key: 'trending', label: 'Trending' },
  { key: 'new', label: 'Just launched' },
]

export type LiquidityBandKey = 'under' | 'over' | 'unknown'
const BAND_K = `$${LIQUIDITY_BAND_USD / 1000}K`
const BAND_BUCKETS: Array<{ key: LiquidityBandKey; label: string }> = [
  { key: 'under', label: `Under ${BAND_K}` },
  { key: 'over', label: `${BAND_K} and up` },
  { key: 'unknown', label: 'Liquidity unknown' },
]

/** The band of the pool liquidity the Radar card showed at first sight. */
function bandOf(radarLiquidity: number | null | undefined): LiquidityBandKey {
  if (radarLiquidity === null || radarLiquidity === undefined || !Number.isFinite(radarLiquidity)) return 'unknown'
  return radarLiquidity < LIQUIDITY_BAND_USD ? 'under' : 'over'
}

/**
 * The verdicts compared within one liquidity band, against all of the band's tokens. Collapse rates only: the median
 * price changes are left to the other tables (null here).
 */
export interface LiquidityBand {
  key: LiquidityBandKey
  label: string
  all: BucketStats
  byVerdict: BucketStats[]
}

/** Of the tokens counted as collapsed at a horizon, the share each verdict had been given at first sight. */
export interface RecallStats {
  collapsed: number
  byVerdict: Array<{ key: VerdictBucket; label: string; collapsed: number; sharePct: number | null }>
  /** Rated High risk or Caution. */
  flagged: number
  flaggedPct: number | null
}

/** k of n as a percentage, with its 95% Wilson interval. */
export interface Proportion {
  k: number
  n: number
  pct: number | null
  ci95: [number, number] | null
}

const proportion = (k: number, n: number): Proportion => ({ k, n, pct: n > 0 ? round((k / n) * 100, 1) : null, ci95: n > 0 ? wilson(k, n) : null })

/** A rule scored at one horizon, over the tokens measured there (collapsed or survived). */
export interface RuleHorizon {
  measured: number
  flagged: number
  /** Of the flagged tokens, the share that collapsed. */
  precision: Proportion
  /** Of the collapsed tokens, the share flagged. */
  recall: Proportion
  /** Precision over the base rate; its interval is the precision interval over the base rate. */
  lift: number | null
  liftCi95: [number, number] | null
}

export interface RuleStats {
  key: BaselineKey
  label: string
  rule: string
  /** Tokens whose input for the rule was known, of `n`. A rule never flags a token whose input is unknown. */
  inputKnown: number
  n: number
  h24: RuleHorizon
  h72: RuleHorizon
}

export type GroupKey = 'floor' | 'all'

/** The verdict and the baseline rules, on one group of tokens. */
export interface BaselineGroup {
  key: GroupKey
  label: string
  n: number
  /** The collapse rate of every measured token in the group, at each horizon. */
  baseRate: { h24: Proportion; h72: Proportion }
  rules: RuleStats[]
}

export interface HeadlineHorizon {
  /** Collapse rates of the tokens rated High risk, of those rated Caution or Low risk, and of all of them. */
  highRisk: Proportion
  others: Proportion
  caution?: Proportion
  lowRisk?: Proportion
  all: Proportion
  /** High risk's collapse rate over all of them. */
  lift: number | null
}

/** A headline row: tokens with $5K or more of liquidity at the verdict, then all tokens. */
export interface HeadlineRow {
  key: GroupKey
  label: string
  n: number
  h24: HeadlineHorizon
  h72: HeadlineHorizon
}

export interface CalibrationBucket {
  from: number
  to: number
  /** The collapse chance the score stands for when read as a probability, (100 - score) %, over the bucket. */
  impliedRiskPct: [number, number]
  h24: Proportion
  h72: Proportion
}

/** How well the score sorts and forecasts collapses at one horizon. */
export interface ScoreFit {
  /** Tokens with a score that were measured. */
  n: number
  collapsed: number
  /** Mean squared error of p = (100 - score) / 100 against what happened (0 is perfect). */
  brier: number | null
  /** The same for forecasting the base rate for every token. */
  reference: number | null
  /** 1 - brier / reference: above 0 beats the base rate. */
  skill: number | null
  /** The chance a collapsed token had a lower score than one that survived, ties as half. */
  auc: number | null
}

export interface CalibrationStats {
  horizonHours: number
  buckets: CalibrationBucket[]
  h24: ScoreFit
  h72: ScoreFit
}

/** The method's commitment as the report shows it. */
export interface MethodCommitView {
  version: string
  frozenAt: string
  sha256: string | null
  status: CommitStatus
  /** As on an hour's view: signed and sent, not yet seen on devnet (no explorer link until it is). */
  sending?: true
  memo: string | null
  signature: string | null
  explorerUrl: string | null
  sentAt: string | null
  /** Samples and outcomes recorded when the transaction was sent. */
  samplesAtFreeze: number | null
  outcomesAtFreeze: number | null
  canonical: string
  previous: Array<{ version: string; frozenAt: string; sha256: string; signature: string | null; explorerUrl: string | null; confirmed: boolean; outcomes: number | null }>
  noBacktest: string
}

/**
 * The baseline rules on a row, packed in one number: bit i (0-7) is set when BASELINES[i] flags the token, bit 8 + i
 * when its input is known.
 */
function ruleBits(row: Row): number {
  const codes = row[0]
  const l0 = row[1]
  const fdv = row[10] ?? null
  const gt = row[11] ?? null
  const auth = row[12] ?? null
  // Bit i stands for BASELINES[i]: the verdict, always, under $5K, under $25K, quick check, FDV, GT Score, authority.
  let known = 0b10010
  let flags = 0b00010
  if (codes[0] !== 'N') known |= 1 << 0
  if (codes[0] === 'D') flags |= 1 << 0
  if (codes[1] === 'h') flags |= 1 << 4
  if (l0 !== null) {
    known |= (1 << 2) | (1 << 3)
    if (l0 < FLOOR_LIQUIDITY_USD) flags |= 1 << 2
    if (l0 < BASELINE_THIN_USD) flags |= 1 << 3
    if (fdv !== null) {
      known |= 1 << 5
      if (fdv > 0 && (l0 <= 0 || fdv / l0 >= BASELINE_FDV_RATIO)) flags |= 1 << 5
    }
  }
  if (gt !== null) {
    known |= 1 << 6
    if (gt < BASELINE_GT_SCORE) flags |= 1 << 6
  }
  if (auth !== null) {
    const active = (auth & (AUTH_MINT | AUTH_FREEZE)) !== 0
    if (active || (auth & (AUTH_MINT_UNKNOWN | AUTH_FREEZE_UNKNOWN)) === 0) known |= 1 << 7
    if (active) flags |= 1 << 7
  }
  return flags | (known << 8)
}

/**
 * Counts for one group of tokens, kept as histograms so a row costs a few increments: tokens by the set of rules
 * whose input was known, and per horizon the measured tokens by the set of rules that flagged them, times two, plus
 * one when collapsed. The rules' own counts are read off once, after every row. They live in an aggregate's flat
 * counts (see Agg); these are views into it.
 */
interface HorizonTally {
  measured: number
  collapsed: number
  byFlags: ArrayLike<number>
  /** The headline's split: tokens rated High risk, Caution or Low risk, and Caution / Low risk individually. */
  highK: number
  highN: number
  othersK: number
  othersN: number
  cautionK: number
  cautionN: number
  lowK: number
  lowN: number
}

interface GroupTally {
  n: number
  knownBy: ArrayLike<number>
  at: HorizonTally[]
}

const RULE_SETS = 1 << BASELINES.length

/** How many tokens of a histogram have rule i's bit set (with `step` 2 and `offset` 1: and collapsed). */
function withRule(histogram: ArrayLike<number>, i: number, step: number, offset: number): number {
  let n = 0
  for (let set = 0; set < RULE_SETS; set++) if (set & (1 << i)) n += histogram[set * step + offset]
  return n
}

function ruleHorizon(t: HorizonTally, i: number): RuleHorizon {
  const tp = withRule(t.byFlags, i, 2, 1)
  const flagged = tp + withRule(t.byFlags, i, 2, 0)
  const precision = proportion(tp, flagged)
  const base = t.measured > 0 ? t.collapsed / t.measured : 0
  const lift = flagged > 0 && base > 0 ? round(tp / flagged / base, 2) : null
  // The Always row flags every measured token: its lift is 1 by construction, so it gets no range.
  const liftCi95: [number, number] | null = lift !== null && precision.ci95 && flagged < t.measured ? [round(precision.ci95[0] / 100 / base, 2), round(precision.ci95[1] / 100 / base, 2)] : null
  return { measured: t.measured, flagged, precision, recall: proportion(tp, t.collapsed), lift, liftCi95 }
}

const GROUP_LABEL: Record<GroupKey, string> = { floor: `Liquidity $${FLOOR_LIQUIDITY_USD / 1000}K or more at the verdict`, all: 'All tokens' }

function baselineGroup(key: GroupKey, t: GroupTally): BaselineGroup {
  return {
    key,
    label: GROUP_LABEL[key],
    n: t.n,
    baseRate: { h24: proportion(t.at[0].collapsed, t.at[0].measured), h72: proportion(t.at[1].collapsed, t.at[1].measured) },
    rules: BASELINES.map((b, i) => ({ key: b.key, label: b.label, rule: b.rule, inputKnown: withRule(t.knownBy, i, 1, 0), n: t.n, h24: ruleHorizon(t.at[0], i), h72: ruleHorizon(t.at[1], i) })),
  }
}

function headlineRow(key: GroupKey, t: GroupTally): HeadlineRow {
  const at = (h: HorizonTally): HeadlineHorizon => {
    const highRisk = proportion(h.highK, h.highN)
    const all = proportion(h.collapsed, h.measured)
    return {
      highRisk,
      others: proportion(h.othersK, h.othersN),
      caution: proportion(h.cautionK, h.cautionN),
      lowRisk: proportion(h.lowK, h.lowN),
      all,
      lift: h.highN > 0 && h.collapsed > 0 ? round(h.highK / h.highN / (h.collapsed / h.measured), 2) : null,
    }
  }
  return { key, label: GROUP_LABEL[key], n: t.n, h24: at(t.at[0]), h72: at(t.at[1]) }
}

/** Score histograms per horizon (0-100), collapsed and survived, plus the Brier sum. */
interface ScoreTally {
  collapsed: ArrayLike<number>
  survived: ArrayLike<number>
  /** The sum of the squared errors of p = (100 - score) / 100. */
  brier: number
}

function scoreFit(t: ScoreTally): ScoreFit {
  let nc = 0
  let ns = 0
  for (let v = 0; v <= 100; v++) {
    nc += t.collapsed[v]
    ns += t.survived[v]
  }
  const n = nc + ns
  if (n === 0) return { n, collapsed: nc, brier: null, reference: null, skill: null, auc: null }
  const brier = t.brier / n
  const base = nc / n
  const reference = base * (1 - base)
  // A lower score should mean a collapse: count the survivors scored above each collapsed token, ties as half.
  let above = 0
  let pairs = 0
  for (let v = 100; v >= 0; v--) {
    pairs += t.collapsed[v] * (above + t.survived[v] / 2)
    above += t.survived[v]
  }
  return {
    n,
    collapsed: nc,
    brier: round(brier, 4),
    reference: round(reference, 4),
    skill: reference > 0 ? round(1 - brier / reference, 3) : null,
    auc: nc > 0 && ns > 0 ? round(pairs / (nc * ns), 3) : null,
  }
}

function calibrationOf(tallies: ScoreTally[]): CalibrationStats {
  const buckets: CalibrationBucket[] = []
  for (let from = 0; from <= 100 - CALIBRATION_STEP; from += CALIBRATION_STEP) {
    const to = from + CALIBRATION_STEP >= 100 ? 100 : from + CALIBRATION_STEP - 1
    const at = (t: ScoreTally) => {
      let k = 0
      let m = 0
      for (let v = from; v <= to; v++) {
        k += t.collapsed[v]
        m += t.collapsed[v] + t.survived[v]
      }
      return proportion(k, m)
    }
    buckets.push({ from, to, impliedRiskPct: [100 - to, 100 - from], h24: at(tallies[0]), h72: at(tallies[1]) })
  }
  return { horizonHours: CALIBRATION_HORIZON, buckets, h24: scoreFit(tallies[0]), h72: scoreFit(tallies[1]) }
}

function recallOf(byVerdict: BucketStats[], horizon: Horizon): RecallStats {
  const at = (b: BucketStats) => (horizon === 24 ? b.h24 : b.h72).collapsed
  const total = byVerdict.reduce((sum, b) => sum + at(b), 0)
  const share = (k: number) => (total > 0 ? round((k / total) * 100, 1) : null)
  const flagged = byVerdict.filter((b) => b.key === 'DANGER' || b.key === 'CAUTION').reduce((sum, b) => sum + at(b), 0)
  return {
    collapsed: total,
    byVerdict: byVerdict.map((b) => ({ key: b.key as VerdictBucket, label: b.label, collapsed: at(b), sharePct: share(at(b)) })),
    flagged,
    flaggedPct: share(flagged),
  }
}

export interface RecentSample {
  mint: string
  symbol: string
  sources: TrackSource[]
  t0: string
  verdict: VerdictBucket
  score: number | null
  incomplete: boolean
  quickRisk: QuickRiskLevel
  h24: OutcomeClass
  h72: OutcomeClass
}

/** One UTC day of raw data, by the hour each token was sampled in. */
export interface TrackDay {
  day: string
  samples: number
  updatedAt?: string | null
  json: string
  csv: string
}

/** The commitments of the stored hours, counted by status, with the newest named. */
export interface CommitmentSummary {
  /** Whether this server has a relayer to send commitments with. */
  enabled: boolean
  /** The devnet account that signs and pays every commitment. */
  account: string | null
  cluster: 'devnet'
  memo: string
  /** Stored hours, each with its commitment status. */
  hours: number
  confirmed: number
  sent: number
  pending: number
  missed: number
  /** Stored before commitments existed. */
  none: number
  /** Newest first. */
  latest: CommitView[]
  index: string
}

export interface TrackReport {
  service: 'mintlens-api'
  generatedAt: string
  collectionStartedAt: string | null
  lastRunAt: string | null
  /** Deterministic snapshot identity shared with /v1/track-record/benchmark and /v1/track-record/samples. */
  snapshot: TrackSnapshotMeta
  /**
   * High risk against Caution or Low risk and all of them, at the longest horizon both have outcomes for, with
   * counts: over the tokens with $5K or more of liquidity at the verdict, or all tokens while those have none.
   */
  headline: string | null
  /** The headline's rows: tokens with $5K or more of liquidity at the verdict, then all tokens. */
  headlineRows: HeadlineRow[]
  method: typeof TRACK_METHOD
  /** The method's own commitment on devnet. */
  methodCommitment: MethodCommitView
  sampling: {
    radarReads: number
    failedRadarReads: number
    firstSeen: Record<TrackSource, number>
    picked: Record<TrackSource, number>
    /** Seen for the first time and passed over: never picked later. */
    notPicked: Record<TrackSource, number>
    sampled: number
    withVerdict: number
    withoutVerdict: number
    /** Why: CoinGecko had no record of the token, every scan failed, or no scan could run for lack of request budget. */
    withoutVerdictReasons: { notFound: number; scansFailed: number; noBudget: number }
    awaitingScan: number
    /** Seconds from first sight to the verdict's data, over the samples with a verdict. */
    xrayDelaySec: { n: number; median: number | null; p90: number | null; max: number | null }
    note: string
  }
  /** Finished days whose stored rows could not be read for this report (normally none). Their tokens are missing from every count. */
  integrity: { storedDays: number; unreadableDays: string[]; samplesNotShown: number }
  /** All sampled tokens: the base rate every table compares against. */
  overall: BucketStats
  byVerdict: BucketStats[]
  byQuickRisk: BucketStats[]
  bySource: BucketStats[]
  /** The verdicts within each band of pool liquidity at first sight. */
  byLiquidity: LiquidityBand[]
  recall: { h24: RecallStats; h72: RecallStats }
  /** The verdict next to the baseline rules: tokens with $5K or more of liquidity at the verdict, then all tokens. */
  baselines: BaselineGroup[]
  /** The X-Ray score against the collapse rates it stands for (all tokens). */
  calibration: CalibrationStats
  /** The same calibration restricted to tokens with $5K or more of liquidity at the verdict. */
  calibrationFloor: CalibrationStats
  commitments: CommitmentSummary
  recent: RecentSample[]
  data: { days: TrackDay[]; index: string; page: string }
  attribution: Attribution
}

const HEADLINE_LEAD: Record<GroupKey, string> = { floor: `Tokens with $${FLOOR_LIQUIDITY_USD / 1000}K or more of liquidity at the verdict`, all: 'All tokens' }

const ciText = (p: Proportion): string => (p.ci95 ? `, 95% CI ${p.ci95[0]}–${p.ci95[1]}%` : '')

/**
 * The method's headline rule: the $5K row, then all tokens; 72 h, then 24 h; both High risk and the rest need at
 * least HEADLINE_MIN_ARM_N measured tokens. No row qualifies: no sentence.
 */
export function headlineOf(rows: HeadlineRow[]): string | null {
  for (const row of rows) {
    for (const horizon of [72, 24] as const) {
      const { highRisk: h, others: o, all: a } = horizon === 24 ? row.h24 : row.h72
      if (h.n < HEADLINE_MIN_ARM_N || o.n < HEADLINE_MIN_ARM_N) continue
      return `${HEADLINE_LEAD[row.key]}, ${horizon} h after it: ${h.k} of ${h.n} rated High risk had collapsed (${h.pct}%${ciText(h)}), against ${o.k} of ${o.n} rated Caution or Low risk (${o.pct}%${ciText(o)}); ${a.k} of ${a.n} of all tokens in the row (${a.pct}%).`
    }
  }
  return null
}

/** The method's commitment for the code running now (`sha256`), and those of earlier versions. */
function methodCommitView(state: TrackState, sha256: string | null): MethodCommitView {
  const stored = state.methodCommit
  const current = stored && (sha256 === null || stored.sha256 === sha256) ? stored : undefined
  const history = [...(stored?.previous ?? []), ...(stored && !current ? [stored] : [])]
  const sent = current?.signature ?? null
  const status: CommitStatus = !current ? (sha256 === null ? 'none' : 'pending') : current.confirmed ? 'confirmed' : sent ? 'sent' : 'pending'
  const sending = status === 'sent' && current?.sending === true
  return {
    version: TRACK_METHOD.version,
    frozenAt: TRACK_METHOD.frozenAt,
    sha256: current?.sha256 ?? sha256,
    status,
    ...(sending ? { sending: true as const } : {}),
    memo: current && sent && current.outcomes !== null ? methodMemo(current.sha256, current.outcomes) : null,
    signature: sent,
    explorerUrl: sent && !sending ? explorerTxUrl(sent, 'devnet') : null,
    sentAt: sent ? current?.sentAt ?? null : null,
    samplesAtFreeze: sent ? current?.samples ?? null : null,
    outcomesAtFreeze: sent ? current?.outcomes ?? null : null,
    canonical: '/v1/track-record/method',
    previous: history.map((p) => ({ version: p.version, frozenAt: p.frozenAt, sha256: p.sha256, signature: p.signature, explorerUrl: p.signature ? explorerTxUrl(p.signature, 'devnet') : null, confirmed: p.confirmed, outcomes: p.outcomes })),
    noBacktest: TRACK_METHOD.noBacktest,
  }
}

const dayLinks = (day: string) => ({ json: `/v1/track-record/samples?day=${day}`, csv: `/v1/track-record/samples.csv?day=${day}` })

/** Parses the UTC timestamp prefix of a DayRef `rev` (`<base36-ms>-<rand>`), or null when unavailable. */
function revUpdatedAt(rev: string | undefined): string | null {
  if (!rev) return null
  const prefix = rev.split('-')[0]
  if (!prefix) return null
  const ms = Number.parseInt(prefix, 36)
  return Number.isFinite(ms) && ms > 1_577_836_800_000 ? iso(ms) : null
}

/** Deterministic snapshot identity shared across /track-record, /benchmark, and /samples exports for a given state. */
export function snapshotOf(state: TrackState): TrackSnapshotMeta {
  const counts = new Map<string, number>()
  const add = (day: string, n: number) => counts.set(day, (counts.get(day) ?? 0) + n)
  const dayRevMap = new Map<string, string | undefined>()
  const liveDays = new Set<string>()
  for (const d of state.days) {
    add(d.day, Object.values(d.hours).reduce((sum, n) => sum + n, 0))
    dayRevMap.set(d.day, d.rev)
  }
  for (const c of state.cohorts) {
    const day = dayOf(c.hour)
    liveDays.add(day)
    if (!state.days.some((d) => c.hour in d.hours)) add(day, c.n)
  }
  if (state.open && state.open.samples.length > 0) {
    const day = dayOf(state.open.hour)
    liveDays.add(day)
    add(day, state.open.samples.length)
  }
  const sortedDays = [...counts.keys()].sort(byText)
  const dayUpdatedAt: Record<string, string | null> = {}
  let totalSamples = 0
  for (const day of sortedDays) {
    totalSamples += counts.get(day) ?? 0
    dayUpdatedAt[day] = liveDays.has(day) ? state.lastRunAt : (revUpdatedAt(dayRevMap.get(day)) ?? state.lastRunAt)
  }
  const observedUntil = state.lastRunAt
  const stamp = observedUntil ? `${observedUntil.replace(/[-:]/g, '').slice(0, 15)}Z` : 'empty'
  const sigHex = mintHash(JSON.stringify([observedUntil, totalSamples, state.counts.outcomes, dayUpdatedAt]))
  return {
    snapshotId: `snap-${stamp}-n${totalSamples}-o${state.counts.outcomes}-${sigHex}`,
    observedUntil,
    dayUpdatedAt,
  }
}

/** The UTC days with samples, oldest first. */
function daysOf(state: TrackState, snapshot = snapshotOf(state)): TrackDay[] {
  const counts = new Map<string, number>()
  const add = (day: string, n: number) => counts.set(day, (counts.get(day) ?? 0) + n)
  for (const d of state.days) add(d.day, Object.values(d.hours).reduce((sum, n) => sum + n, 0))
  for (const c of state.cohorts) if (!state.days.some((d) => c.hour in d.hours)) add(dayOf(c.hour), c.n)
  if (state.open && state.open.samples.length > 0) add(dayOf(state.open.hour), state.open.samples.length)
  return [...counts]
    .sort(([a], [b]) => byText(a, b))
    .map(([day, samples]) => ({ day, samples, updatedAt: snapshot.dayUpdatedAt[day] ?? null, ...dayLinks(day) }))
}

function recentOf(ref: Omit<RecentRef, 'hour' | 'i'>, row: Row | undefined): RecentSample {
  return {
    mint: ref.mint,
    symbol: ref.symbol,
    sources: ref.sources,
    t0: ref.t0,
    verdict: ref.verdict,
    score: ref.score,
    incomplete: ref.incomplete,
    quickRisk: ref.quickRisk,
    h24: row ? rowClass(row, 24) : 'unknown',
    h72: row ? rowClass(row, 72) : 'unknown',
  }
}

/** Every stored hour's commitment, newest first. Hours of a day key that could not be read are left to the integrity note. */
function commitViews(state: TrackState, records: Array<{ commits?: Record<string, Commit> } | null>): CommitView[] {
  const views = new Map<string, CommitView>()
  state.days.forEach((d, i) => {
    const record = records[i]
    if (!record) return
    for (const [hour, n] of Object.entries(d.hours)) views.set(hour, commitView(hour, n, record.commits?.[hour]))
  })
  for (const c of state.cohorts) views.set(c.hour, commitView(c.hour, c.n, c.commit))
  return [...views.values()].sort((a, b) => byText(b.hour, a.hour))
}

function commitmentsOf(views: CommitView[], account: string | null): CommitmentSummary {
  const tally = (status: CommitStatus) => views.filter((v) => v.status === status).length
  return {
    enabled: account !== null,
    account,
    cluster: 'devnet',
    memo: TRACK_METHOD.commitment.memo,
    hours: views.length,
    confirmed: tally('confirmed'),
    sent: tally('sent'),
    pending: tally('pending'),
    missed: tally('missed'),
    none: tally('none'),
    latest: views.slice(0, RECENT_COMMITS),
    index: '/v1/track-record/commitments',
  }
}

// ── Aggregates ───────────────────────────────────────────────────────────────

/*
 * Everything the report counts from rows, as one flat array of integer counts that add up across days, plus what
 * its medians need: the price changes, sorted, each with a tag naming the groups it belongs to, and the X-Ray
 * delays as value counts. A finished day's aggregate is stored in its day key and kept per isolate, so a rebuild
 * adds up one small aggregate per day instead of re-reading and re-classifying every row. `aggOf` over the rows and
 * the sum of the days' aggregates give the same report; a test checks it.
 *
 * The one sum that is not of integers, the Brier score's, is replayed row by row in the report's row order (as
 * `brierSums`), from each hour's scored rows kept as a short string, so it comes out exactly as it always has.
 */

const CLASS_AT: Record<OutcomeClass, number> = { pending: 0, collapsed: 1, survived: 2, unknown: 3 }
/** Per bucket: n, incomplete, then pending, collapsed, survived and unknown at 24 h, and the same at 72 h. */
const BUCKET_LEN = 10
const B_VERDICT = 1
const B_QUICK = B_VERDICT + VERDICT_BUCKETS.length
const B_LIST = B_QUICK + QUICK_BUCKETS.length
/** The buckets before this one have price-change medians; the liquidity bands do not. */
const B_BAND = B_LIST + SOURCE_BUCKETS.length
const BAND_LEN = 1 + VERDICT_BUCKETS.length
const BUCKET_COUNT = B_BAND + BAND_BUCKETS.length * BAND_LEN
/** Per group and horizon: measured, collapsed, highK, highN, othersK, othersN, cautionK, cautionN, lowK, lowN, then the flag histogram. */
const HT_LEN = 10 + 2 * RULE_SETS
const GROUP_LEN = 1 + RULE_SETS + HORIZONS.length * HT_LEN
/** Per horizon: tokens collapsed by score (0-100), then survived by score. */
const SCORE_LEN = 2 * 101
const G_FLOOR = 0
const G_ALL = 1
const O_GROUP = BUCKET_COUNT * BUCKET_LEN
const O_SCORE = O_GROUP + 2 * GROUP_LEN
const O_SCORE_FLOOR = O_SCORE + HORIZONS.length * SCORE_LEN
/** Samples without a verdict, by reason: no record at CoinGecko, scans failed, no request budget. */
const O_REASON = O_SCORE_FLOOR + HORIZONS.length * SCORE_LEN
const O_WITH_VERDICT = O_REASON + 3
const O_ROWS = O_WITH_VERDICT + 1
const AGG_LEN = O_ROWS + 1

const VERDICT_AT = new Map(VERDICT_BUCKETS.map(({ key }, i) => [VERDICT_CODE[key], i]))
const NONE_AT = VERDICT_BUCKETS.length - 1
const QUICK_AT = new Map(QUICK_BUCKETS.map(({ key }, i) => [QUICK_CODE[key], i]))
const BAND_AT = new Map(BAND_BUCKETS.map(({ key }, i) => [key, i]))
/** A price change's tag: verdict * 12 + quick check * 4 + lists (1 Trending, 2 Just launched). Under 64. */
const tagOf = (vi: number, qi: number, lists: number) => vi * 12 + qi * 4 + lists
/** The median buckets each tag counts in. */
const TAG_BUCKETS: number[][] = Array.from({ length: 64 }, (_, tag) => {
  const vi = Math.floor(tag / 12)
  const qi = Math.floor((tag % 12) / 4)
  const lists = tag % 4
  if (vi >= VERDICT_BUCKETS.length || qi >= QUICK_BUCKETS.length) return []
  return [0, B_VERDICT + vi, B_QUICK + qi, ...(lists & 1 ? [B_LIST] : []), ...(lists & 2 ? [B_LIST + 1] : [])]
})

/** One horizon's price changes, sorted, with their tags. */
interface Changes {
  v: Float64Array
  t: Uint8Array
}

/** The rows of some hours, aggregated. */
interface Agg {
  c: Float64Array
  delays: Map<number, number>
  /** Per horizon. */
  changes: Changes[]
  /** Every change and delay is a finite number, so the aggregate can be stored as JSON. */
  finite: boolean
  /** Per list of rows aggregated (an hour), its scored rows in order as `brierSums` reads them. */
  seq: string[]
}

function sortChanges(values: number[], tags: number[]): Changes {
  const order = Uint32Array.from(values.keys()).sort((a, b) => (values[a] < values[b] ? -1 : values[a] > values[b] ? 1 : 0))
  return { v: Float64Array.from(order, (i) => values[i]), t: Uint8Array.from(order, (i) => tags[i]) }
}

function mergeTwo(a: Changes, b: Changes): Changes {
  const v = new Float64Array(a.v.length + b.v.length)
  const t = new Uint8Array(v.length)
  let i = 0
  let j = 0
  let k = 0
  while (i < a.v.length && j < b.v.length) {
    if (a.v[i] <= b.v[j]) {
      v[k] = a.v[i]
      t[k++] = a.t[i++]
    } else {
      v[k] = b.v[j]
      t[k++] = b.t[j++]
    }
  }
  for (; i < a.v.length; i++, k++) (v[k] = a.v[i]), (t[k] = a.t[i])
  for (; j < b.v.length; j++, k++) (v[k] = b.v[j]), (t[k] = b.t[j])
  return { v, t }
}

function mergeChanges(lists: Changes[]): Changes {
  let level = lists.filter((x) => x.v.length > 0)
  if (level.length === 0) return { v: new Float64Array(0), t: new Uint8Array(0) }
  while (level.length > 1) {
    const next: Changes[] = []
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? mergeTwo(level[i], level[i + 1]) : level[i])
    level = next
  }
  return level[0]
}

function tallyAt(c: Float64Array, o: number, flagged2: number, hit: number, split: number): void {
  c[o]++
  c[o + 1] += hit
  c[o + 10 + flagged2 + hit]++
  if (split === 1) {
    c[o + 2] += hit
    c[o + 3]++
  } else if (split === 2) {
    c[o + 4] += hit
    c[o + 5]++
    c[o + 6] += hit
    c[o + 7]++
  } else if (split === 3) {
    c[o + 4] += hit
    c[o + 5]++
    c[o + 8] += hit
    c[o + 9]++
  }
}

/** One token in a group: `hit24` and `hit72` are 1 collapsed, 0 survived, -1 not measured. */
function tallyGroup(c: Float64Array, g: number, known: number, flagged2: number, hit24: number, hit72: number, split: number): void {
  const o = O_GROUP + g * GROUP_LEN
  c[o]++
  c[o + 1 + known]++
  if (hit24 >= 0) tallyAt(c, o + 1 + RULE_SETS, flagged2, hit24, split)
  if (hit72 >= 0) tallyAt(c, o + 1 + RULE_SETS + HT_LEN, flagged2, hit72, split)
}

function scoreAt(c: Float64Array, offset: number, h: number, v: number, hit: number): void {
  c[offset + h * SCORE_LEN + (hit === 1 ? 0 : 101) + v]++
}

/** A scored row as one character of an hour's `seq`: floor bit, the horizon, the score (0-100) and whether it collapsed. */
const BRIER_CHAR_BASE = 32
const brierCode = (h: number, v: number, hit: number, floor: number) => BRIER_CHAR_BASE + ((floor << 9) | (h << 8) | (v << 1) | hit)

/**
 * The Brier sums per horizon, p(collapse) = (100 - score) / 100 against what happened, added in the given order:
 * floating-point sums depend on it, and this is the order the report has always added its rows in.
 */
function brierSums(seqs: Iterable<string>): { all: number[]; floor: number[] } {
  const all = HORIZONS.map(() => 0)
  const floor = HORIZONS.map(() => 0)
  for (const seq of seqs) {
    for (let i = 0; i < seq.length; i++) {
      const code = seq.charCodeAt(i) - BRIER_CHAR_BASE
      const inFloor = (code >> 9) & 1
      const h = (code >> 8) & 1
      const miss = (100 - ((code >> 1) & 127)) / 100 - (code & 1)
      const sq = miss * miss
      all[h] += sq
      if (inFloor) floor[h] += sq
    }
  }
  return { all, floor }
}

function charsOf(codes: number[]): string {
  let text = ''
  for (let i = 0; i < codes.length; i += 4096) text += String.fromCharCode(...codes.slice(i, i + 4096))
  return text
}

const validBrierSeq = (x: unknown): x is string => {
  if (typeof x !== 'string') return false
  for (let i = 0; i < x.length; i++) {
    const code = x.charCodeAt(i) - BRIER_CHAR_BASE
    if (code < 0 || code >= (1 << 10) || ((code >> 8) & 1) >= HORIZONS.length || ((code >> 1) & 127) > 100) return false
  }
  return true
}

/** One pass over the rows: each sample is classified once per horizon and counted in every group it belongs to. */
function aggOf(lists: Iterable<Row[]>): Agg {
  const c = new Float64Array(AGG_LEN)
  const delays = new Map<number, number>()
  const values: number[][] = HORIZONS.map(() => [])
  const tags: number[][] = HORIZONS.map(() => [])
  const seq: string[] = []
  let finite = true
  for (const rows of lists) {
    const scored: number[] = []
    for (const row of rows) {
      const codes = row[0]
      const c24 = rowClass(row, 24)
      const c72 = rowClass(row, 72)
      const flags = Number(codes[3]) || 0
      const incomplete = flags & 1
      const vi = VERDICT_AT.get(codes[0]) ?? NONE_AT
      const qi = QUICK_AT.get(codes[1]) ?? QUICK_BUCKETS.length - 1
      const lists2 = (codes[2] !== 'n' ? 1 : 0) | (codes[2] !== 't' ? 2 : 0)
      const band = B_BAND + (BAND_AT.get(bandOf(row[7])) as number) * BAND_LEN
      const k24 = 2 + CLASS_AT[c24]
      const k72 = 6 + CLASS_AT[c72]
      const bump = (b: number) => {
        const o = b * BUCKET_LEN
        c[o]++
        c[o + 1] += incomplete
        c[o + k24]++
        c[o + k72]++
      }
      bump(0)
      bump(B_VERDICT + vi)
      bump(B_QUICK + qi)
      if (lists2 & 1) bump(B_LIST)
      if (lists2 & 2) bump(B_LIST + 1)
      // The band tables compare collapse rates only: their price changes would be the tables above, sorted again.
      bump(band)
      bump(band + 1 + vi)
      const tag = tagOf(vi, qi, lists2)
      HORIZONS.forEach((horizon, h) => {
        const change = rowChange(row, horizon)
        if (change === null) return
        if (!Number.isFinite(change)) finite = false
        // -0 and 0 sort as equals: one of them, so the median is the same whichever order ties come in.
        values[h].push(change === 0 ? 0 : change)
        tags[h].push(tag)
      })

      // The baselines and the headline: every token, and again those with $5K or more of liquidity at the verdict.
      const bits = ruleBits(row)
      const flagged2 = (bits & (RULE_SETS - 1)) * 2
      const known = bits >>> BASELINES.length
      const verdictCode = codes[0]
      const split = verdictCode === 'D' ? 1 : verdictCode === 'C' ? 2 : verdictCode === 'S' ? 3 : 0
      const hit24 = c24 === 'collapsed' ? 1 : c24 === 'survived' ? 0 : -1
      const hit72 = c72 === 'collapsed' ? 1 : c72 === 'survived' ? 0 : -1
      tallyGroup(c, G_ALL, known, flagged2, hit24, hit72, split)
      const l0 = row[1]
      const inFloor = l0 !== null && l0 >= FLOOR_LIQUIDITY_USD ? 1 : 0
      if (inFloor) tallyGroup(c, G_FLOOR, known, flagged2, hit24, hit72, split)
      // Calibration: the score of every verdict but Unknown (scored 0 by convention, for want of data).
      const score = row[9]
      if (split !== 0 && typeof score === 'number') {
        const v = score <= 0 ? 0 : score >= 100 ? 100 : Math.round(score)
        if (hit24 >= 0) {
          scoreAt(c, O_SCORE, 0, v, hit24)
          if (inFloor) scoreAt(c, O_SCORE_FLOOR, 0, v, hit24)
          scored.push(brierCode(0, v, hit24, inFloor))
        }
        if (hit72 >= 0) {
          scoreAt(c, O_SCORE, 1, v, hit72)
          if (inFloor) scoreAt(c, O_SCORE_FLOOR, 1, v, hit72)
          scored.push(brierCode(1, v, hit72, inFloor))
        }
      }

      if (vi === NONE_AT) {
        if (flags & 2) c[O_REASON]++
        else if (flags & 4) c[O_REASON + 2]++
        else c[O_REASON + 1]++
      } else {
        c[O_WITH_VERDICT]++
        const delay = row[8]
        if (typeof delay === 'number') {
          if (!Number.isFinite(delay)) finite = false
          delays.set(delay, (delays.get(delay) ?? 0) + 1)
        }
      }
      c[O_ROWS]++
    }
    seq.push(charsOf(scored))
  }
  return { c, delays, changes: HORIZONS.map((_, h) => sortChanges(values[h], tags[h])), finite, seq }
}

function mergeAggs(aggs: Agg[]): Agg {
  if (aggs.length === 1) return aggs[0]
  const c = new Float64Array(AGG_LEN)
  const delays = new Map<number, number>()
  let finite = true
  for (const a of aggs) {
    for (let i = 0; i < AGG_LEN; i++) c[i] += a.c[i]
    for (const [value, n] of a.delays) delays.set(value, (delays.get(value) ?? 0) + n)
    finite &&= a.finite
  }
  return { c, delays, changes: HORIZONS.map((_, h) => mergeChanges(aggs.map((a) => a.changes[h]))), finite, seq: aggs.flatMap((a) => a.seq) }
}

/** Each median bucket's price-change median at one horizon, and how many changes it is taken over. */
function changeMedians(ch: Changes): Array<{ median: number | null; n: number }> {
  const total = new Int32Array(B_BAND)
  for (let i = 0; i < ch.t.length; i++) for (const b of TAG_BUCKETS[ch.t[i]]) total[b]++
  const seen = new Int32Array(B_BAND)
  const lo = new Float64Array(B_BAND)
  const hi = new Float64Array(B_BAND)
  for (let i = 0; i < ch.t.length; i++) {
    for (const b of TAG_BUCKETS[ch.t[i]]) {
      const rank = seen[b]++
      const mid = total[b] >> 1
      if (rank === mid) hi[b] = ch.v[i]
      else if (rank === mid - 1) lo[b] = ch.v[i]
    }
  }
  return Array.from(total, (n, b) => ({ n, median: n === 0 ? null : round(n % 2 === 1 ? hi[b] : (lo[b] + hi[b]) / 2, 2) }))
}

/** The X-Ray delays' count, median, 90th percentile (nearest rank) and maximum, from their value counts. */
function delayStats(delays: Map<number, number>): TrackReport['sampling']['xrayDelaySec'] {
  const entries = [...delays].sort((a, b) => a[0] - b[0])
  const n = entries.reduce((sum, [, k]) => sum + k, 0)
  if (n === 0) return { n, median: null, p90: null, max: null }
  const at = (rank: number) => {
    let seen = 0
    for (const [value, k] of entries) {
      seen += k
      if (rank < seen) return value
    }
    return entries[entries.length - 1][0]
  }
  const mid = n >> 1
  return { n, median: round(n % 2 === 1 ? at(mid) : (at(mid - 1) + at(mid)) / 2, 2), p90: at(Math.min(n - 1, Math.ceil(0.9 * n) - 1)), max: entries[entries.length - 1][0] }
}

function groupView(c: Float64Array, g: number): GroupTally {
  const o = O_GROUP + g * GROUP_LEN
  const at = (h: number): HorizonTally => {
    const a = o + 1 + RULE_SETS + h * HT_LEN
    return {
      measured: c[a],
      collapsed: c[a + 1],
      highK: c[a + 2],
      highN: c[a + 3],
      othersK: c[a + 4],
      othersN: c[a + 5],
      cautionK: c[a + 6],
      cautionN: c[a + 7],
      lowK: c[a + 8],
      lowN: c[a + 9],
      byFlags: c.subarray(a + 10, a + HT_LEN),
    }
  }
  return { n: c[o], knownBy: c.subarray(o + 1, o + 1 + RULE_SETS), at: HORIZONS.map((_, h) => at(h)) }
}

function scoreView(c: Float64Array, offset: number, h: number, brier: number): ScoreTally {
  const o = offset + h * SCORE_LEN
  return { collapsed: c.subarray(o, o + 101), survived: c.subarray(o + 101, o + 202), brier }
}

const BAND_ALL_LABEL: Record<LiquidityBandKey, string> = { under: `All under ${BAND_K}`, over: `All at ${BAND_K} and up`, unknown: 'All with liquidity unknown' }

/** The report from an aggregate of every counted row, and the rows' Brier sums (see `brierSums`). */
function reportOf(
  state: TrackState,
  agg: Agg,
  brier: { all: number[]; floor: number[] },
  recent: RecentSample[],
  now: number,
  integrity: TrackReport['integrity'],
  commitments: CommitmentSummary,
  methodCommitment: MethodCommitView,
): TrackReport {
  const c = agg.c
  const medians = agg.changes.map(changeMedians)
  const statsAt = (b: number, h: number): HorizonStats => {
    const o = b * BUCKET_LEN + 2 + 4 * h
    const pending = c[o]
    const collapsed = c[o + 1]
    const survived = c[o + 2]
    const unknown = c[o + 3]
    const measured = collapsed + survived
    const med = b < B_BAND ? medians[h][b] : { median: null, n: 0 }
    return {
      pending,
      measured,
      collapsed,
      survived,
      unknown,
      collapsedPct: measured > 0 ? round((collapsed / measured) * 100, 1) : null,
      ci95: measured > 0 ? wilson(collapsed, measured) : null,
      medianPriceChangePct: med.median,
      priceChanges: med.n,
      lift: null,
    }
  }
  const bucketAt = (b: number, key: string, label: string): BucketStats => ({ key, label, n: c[b * BUCKET_LEN], incomplete: c[b * BUCKET_LEN + 1], h24: statsAt(b, 0), h72: statsAt(b, 1) })
  const overallStats = bucketAt(0, 'ALL', 'All sampled tokens')
  const overall = withLift(overallStats, overallStats)
  const versus = (b: BucketStats, reference: BucketStats) => withLift(b, reference)
  const byVerdict = VERDICT_BUCKETS.map(({ key, label }, i) => versus(bucketAt(B_VERDICT + i, key, label), overallStats))
  const groups = [groupView(c, G_FLOOR), groupView(c, G_ALL)]
  const headlineRows = [headlineRow('floor', groups[0]), headlineRow('all', groups[1])]
  const rows = c[O_ROWS]
  const withVerdict = c[O_WITH_VERDICT]
  const { firstSeen, picked } = state.counts
  const snapshot = snapshotOf(state)
  return {
    service: 'mintlens-api',
    generatedAt: iso(now),
    collectionStartedAt: state.startedAt,
    lastRunAt: state.lastRunAt,
    snapshot,
    headline: headlineOf(headlineRows),
    headlineRows,
    method: TRACK_METHOD,
    methodCommitment,
    sampling: {
      radarReads: state.counts.polls,
      failedRadarReads: state.counts.failedPolls,
      firstSeen,
      picked,
      notPicked: { trending: Math.max(0, firstSeen.trending - picked.trending), new: Math.max(0, firstSeen.new - picked.new) },
      sampled: rows,
      withVerdict,
      withoutVerdict: rows - withVerdict,
      withoutVerdictReasons: { notFound: c[O_REASON], scansFailed: c[O_REASON + 1], noBudget: c[O_REASON + 2] },
      awaitingScan: state.queue.length,
      xrayDelaySec: delayStats(agg.delays),
      note: 'Every picked token is counted, including those without a verdict. A token first seen in both lists counts in both list rows.',
    },
    integrity,
    overall,
    byVerdict,
    byQuickRisk: QUICK_BUCKETS.map(({ key, label }, i) => versus(bucketAt(B_QUICK + i, key, label), overallStats)),
    bySource: SOURCE_BUCKETS.map(({ key, label }, i) => versus(bucketAt(B_LIST + i, key, label), overallStats)),
    byLiquidity: BAND_BUCKETS.map((band, i) => {
      const at = B_BAND + i * BAND_LEN
      const bandStats = bucketAt(at, 'ALL', BAND_ALL_LABEL[band.key])
      return { key: band.key, label: band.label, all: withLift(bandStats, overallStats), byVerdict: VERDICT_BUCKETS.map((v, j) => versus(bucketAt(at + 1 + j, v.key, v.label), bandStats)) }
    }),
    recall: { h24: recallOf(byVerdict, 24), h72: recallOf(byVerdict, 72) },
    baselines: [baselineGroup('floor', groups[0]), baselineGroup('all', groups[1])],
    calibration: calibrationOf(HORIZONS.map((_, h) => scoreView(c, O_SCORE, h, brier.all[h]))),
    calibrationFloor: calibrationOf(HORIZONS.map((_, h) => scoreView(c, O_SCORE_FLOOR, h, brier.floor[h]))),
    commitments,
    recent,
    data: { days: daysOf(state, snapshot), index: '/v1/track-record/samples', page: '/track-record' },
    attribution: ATTRIBUTION,
  }
}

/** The report for a list of samples, counted the way the stored rows are. */
export function summarizeTrackRecord(state: TrackState, samples: TrackSample[], now = Date.now()): TrackReport {
  const recent = [...samples]
    .sort((a, b) => byText(b.t0, a.t0))
    .slice(0, RECENT)
    .map((s) => recentOf({ mint: s.mint, symbol: s.symbol, sources: s.sources, t0: s.t0, verdict: verdictOf(s), score: s.scan?.score ?? null, incomplete: s.scan?.incomplete === true, quickRisk: s.radar.quickRisk }, rowOf(s)))
  const integrity = { storedDays: state.days.length, unreadableDays: [], samplesNotShown: 0 }
  const agg = aggOf([samples.map(rowOf)])
  return reportOf(state, agg, brierSums(agg.seq), recent, now, integrity, commitmentsOf(commitViews(state, []), null), methodCommitView(state, null))
}

// ── Stored aggregates and the per-isolate day cache ──────────────────────────

/**
 * A day's aggregate as its day key stores it. `s` names the code that computed it: a record with any other value
 * (or none, as on records written before it existed) is aggregated from its rows on read. Bump AGG_SCHEMA whenever
 * what a row counts as, or the layout above, changes.
 */
interface StoredAgg {
  s: string
  /** The hours it covers, with their row counts: the day key's own hours. */
  rowsByHour: Record<string, number>
  /** The flat counts, as index and count pairs for the entries that are not zero. */
  c: number[]
  /** X-Ray delays, as value and count pairs. */
  d: number[]
  /** Per horizon, the sorted price changes and their tags. */
  v: number[][]
  t: number[][]
  /** Per hour, its scored rows for the Brier sums (see `brierSums`). */
  q: Record<string, string>
}

const AGG_SCHEMA = `${TRACK_METHOD.version}.agg3`

function encodeAgg(agg: Agg, rowsByHour: Record<string, number>, q: Record<string, string>): StoredAgg | undefined {
  if (!agg.finite) return undefined
  const c: number[] = []
  for (let i = 0; i < AGG_LEN; i++) if (agg.c[i] !== 0) c.push(i, agg.c[i])
  const d: number[] = []
  for (const [value, n] of agg.delays) d.push(value, n)
  return { s: AGG_SCHEMA, rowsByHour, c, d, v: agg.changes.map((x) => Array.from(x.v)), t: agg.changes.map((x) => Array.from(x.t)), q }
}

/** The same hours with the same row counts. */
function sameCounts(a: Record<string, number>, b: Record<string, number>): boolean {
  const hours = Object.keys(a)
  if (hours.length !== Object.keys(b).length) return false
  for (const hour of hours) if (!Object.hasOwn(b, hour) || b[hour] !== a[hour]) return false
  return true
}

const isNumberArray = (x: unknown): x is number[] => Array.isArray(x) && x.every((n) => typeof n === 'number' && Number.isFinite(n))

function decodeAgg(raw: unknown): { agg: Agg; rowsByHour: Record<string, number>; q: Record<string, string> } | null {
  const x = raw as Partial<StoredAgg> | null
  if (!x || x.s !== AGG_SCHEMA || typeof x.rowsByHour !== 'object' || x.rowsByHour === null || !isNumberArray(x.c) || !isNumberArray(x.d)) return null
  if (typeof x.q !== 'object' || x.q === null) return null
  const q = x.q
  const rowsByHour = x.rowsByHour
  if (!Object.keys(rowsByHour).every((hour) => Number.isInteger(rowsByHour[hour]) && Object.hasOwn(q, hour) && validBrierSeq(q[hour]))) return null
  if (x.c.length % 2 !== 0 || x.d.length % 2 !== 0 || !Array.isArray(x.v) || !Array.isArray(x.t) || x.v.length !== HORIZONS.length || x.t.length !== HORIZONS.length) return null
  const c = new Float64Array(AGG_LEN)
  for (let i = 0; i < x.c.length; i += 2) {
    const at = x.c[i]
    if (!Number.isInteger(at) || at < 0 || at >= AGG_LEN) return null
    c[at] = x.c[i + 1]
  }
  const delays = new Map<number, number>()
  for (let i = 0; i < x.d.length; i += 2) delays.set(x.d[i], x.d[i + 1])
  const changes: Changes[] = []
  for (let h = 0; h < HORIZONS.length; h++) {
    const v = x.v[h]
    const t = x.t[h]
    if (!isNumberArray(v) || !isNumberArray(t) || v.length !== t.length) return null
    for (let i = 0; i < v.length; i++) if ((i > 0 && v[i] < v[i - 1]) || !Number.isInteger(t[i]) || t[i] < 0 || t[i] >= 64) return null
    changes.push({ v: Float64Array.from(v), t: Uint8Array.from(t) })
  }
  return { agg: { c, delays, changes, finite: true, seq: Object.keys(rowsByHour).map((hour) => q[hour]) }, rowsByHour, q }
}

const rowsByHourOf = (hours: Record<string, Row[]>): Record<string, number> =>
  Object.fromEntries(Object.entries(hours).flatMap(([hour, rows]) => (Array.isArray(rows) ? [[hour, rows.length]] : [])))

const newRev = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

/** The key that ends a day record's head: `serializeDay` writes the rows last, after this. */
const HOURS_MARK = ',"hours":'

/** A day record as JSON, with its rows last, so `parseDayHead` can read the rest without them. */
function serializeDay(record: DayRecord): string {
  // JSON.stringify keeps the keys in this order (and leaves out the undefined ones): `hours` comes last.
  return JSON.stringify({ v: 1, day: record.day, rev: record.rev, agg: record.agg, commits: record.commits, hours: record.hours })
}

/** What the report needs of a day key, read without its rows; null when the record has no usable head (then it is parsed whole). */
function parseDayHead(raw: string): { rev: string; commits: Record<string, Commit>; rowsByHour: Record<string, number>; agg: Agg; q: Record<string, string> } | null {
  const cut = raw.indexOf(HOURS_MARK)
  if (cut < 0) return null
  let head: Partial<DayRecord> | null
  try {
    head = JSON.parse(`${raw.slice(0, cut)}}`) as Partial<DayRecord> | null
  } catch {
    return null
  }
  if (!head || head.v !== 1 || typeof head.rev !== 'string') return null
  const decoded = decodeAgg(head.agg)
  return decoded ? { rev: head.rev, commits: head.commits ?? {}, rowsByHour: decoded.rowsByHour, agg: decoded.agg, q: decoded.q } : null
}

/** A day key as one isolate keeps it. */
interface DayEntry {
  id: number
  /** Set when the entry was read by its head alone: reused while the state names this rev and these hours. */
  rev: string | null
  /** Otherwise its text: reused only while the key holds exactly this. */
  raw: string | null
  rowsByHour: Record<string, number>
  commits: Record<string, Commit>
  agg: Agg
  /** Per hour, its scored rows for the Brier sums. */
  brier: Record<string, string>
  /** The rows, when the record was parsed whole. */
  hours: Record<string, Row[]> | null
}

const DAY_CACHE_MAX = 400
const dayCache = new Map<string, DayEntry>()
let dayEntryIds = 0
/** The sum of the stored days' aggregates for the last set of entries it was taken over. */
let storedSum: { key: string; agg: Agg } | null = null

export function resetTrackCachesForTests(): void {
  dayCache.clear()
  storedSum = null
}

/**
 * A day key's entry. Its stored head (rev and aggregate) is trusted only when it covers exactly the hours the state
 * names for the day: a key written by code that did not keep the aggregate up to date (an older version, after a
 * rollback) has rows its head does not count. Then the record is parsed whole and counted from its rows.
 */
function dayEntryOf(raw: string, named: Record<string, number>, rev: string | undefined): DayEntry {
  const head = parseDayHead(raw)
  if (head && sameCounts(head.rowsByHour, named)) {
    const byRev = rev !== undefined && head.rev === rev
    return { id: ++dayEntryIds, rev: byRev ? head.rev : null, raw: byRev ? null : raw, rowsByHour: head.rowsByHour, commits: head.commits, agg: head.agg, brier: head.q, hours: null }
  }
  const record = parseDay(raw) as DayRecord
  const rowsByHour = rowsByHourOf(record.hours)
  const decoded = decodeAgg(record.agg)
  let agg: Agg
  let brier: Record<string, string>
  if (decoded && sameCounts(decoded.rowsByHour, rowsByHour)) {
    agg = decoded.agg
    brier = decoded.q
  } else {
    const lists = Object.entries(record.hours).filter(([, rows]) => Array.isArray(rows))
    agg = aggOf(lists.map(([, rows]) => rows))
    brier = Object.fromEntries(lists.map(([hour], k) => [hour, agg.seq[k]]))
  }
  return { id: ++dayEntryIds, rev: null, raw, rowsByHour, commits: record.commits ?? {}, agg, brier, hours: record.hours }
}

function rememberDay(day: string, entry: DayEntry): void {
  dayCache.delete(day)
  if (dayCache.size >= DAY_CACHE_MAX) {
    const oldest = dayCache.keys().next().value
    if (oldest !== undefined) dayCache.delete(oldest)
  }
  dayCache.set(day, entry)
}

/**
 * A finished day's key, from this isolate's cache when the state names the same write (`rev`) and the same hours,
 * else read. Any other key is reused while its text is unchanged.
 */
async function readDay(store: Store, ref: DayRef): Promise<DayEntry | null> {
  const hit = dayCache.get(ref.day)
  if (hit && hit.rev !== null && hit.rev === ref.rev && sameCounts(hit.rowsByHour, ref.hours)) return hit
  const raw = await store.get(dayKey(ref.day))
  if (raw === null) return null
  if (hit && hit.raw !== null && hit.raw === raw) return hit
  const entry = dayEntryOf(raw, ref.hours, ref.rev)
  rememberDay(ref.day, entry)
  return entry
}

/** A day's rows, for the rare report that needs them (a day key behind the state, or a recent sample in it). */
async function dayRows(store: Store, day: string, entry: DayEntry): Promise<Record<string, Row[]>> {
  if (entry.hours) return entry.hours
  const record = parseDay(await store.get(dayKey(day)))
  if (!record) return {}
  if (entry.rev !== null && record.rev === entry.rev) entry.hours = record.hours
  return record.hours
}

const storageUnavailable = () => new HttpError(503, 'The track record is temporarily unavailable. Try again shortly.', 'storage_unavailable')

interface Stored {
  state: TrackState
  /** One per `state.days` entry, null where the day key was not found. */
  records: Array<DayEntry | null>
}

/** The state and every finished day's key (from the isolate's cache where it can): what the report and the commitment index are built from. */
async function readStored(ctx: Ctx): Promise<Stored> {
  const store = getStore(ctx.env)
  try {
    const state = parseState(await store.get(STATE_KEY))
    const records = await Promise.all(state.days.map((d) => readDay(store, d)))
    return { state, records }
  } catch (error) {
    logTrack('report read', error)
    throw storageUnavailable()
  }
}

async function relayerAccount(ctx: Ctx): Promise<string | null> {
  try {
    return (await loadRelayer(ctx))?.address ?? null
  } catch {
    return null
  }
}

/**
 * Everything counted so far: the state plus one key per finished day. A day key that cannot be found is reported,
 * never dropped quietly. Each finished day counts by its stored aggregate when it covers exactly the hours the state
 * names for it; otherwise (and with `rowsOnly`, the reference path tests compare against) by its rows.
 */
async function computeTrackReport(ctx: Ctx, rowsOnly = false): Promise<TrackReport> {
  const { state, records } = await readStored(ctx)
  const store = getStore(ctx.env)
  const live = new Map<string, Row[]>()
  for (const c of state.cohorts) live.set(c.hour, c.rows)
  if (state.open && state.open.samples.length > 0) live.set(state.open.hour, state.open.samples.map(rowOf))
  const unreadableDays: string[] = []
  let samplesNotShown = 0
  const stored: DayEntry[] = []
  const loose: Row[][] = [...live.values()]
  const looseHours: string[] = [...live.keys()]
  try {
    for (let i = 0; i < state.days.length; i++) {
      const d = state.days[i]
      const entry = records[i]
      const hours = Object.keys(d.hours)
      let missing = 0
      for (const hour of hours) if (!entry || !Object.hasOwn(entry.rowsByHour, hour)) missing += d.hours[hour]
      if (missing > 0) {
        unreadableDays.push(d.day)
        samplesNotShown += missing
      }
      if (!entry) continue
      if (!rowsOnly && missing === 0 && Object.keys(entry.rowsByHour).length === hours.length && !hours.some((hour) => live.has(hour))) {
        stored.push(entry)
        continue
      }
      // Not exactly the hours the state names (a lagging read, a lost state write): only those hours, row by row.
      const rows = await dayRows(store, d.day, entry)
      for (const hour of hours) {
        if (Object.hasOwn(entry.rowsByHour, hour) && Array.isArray(rows[hour]) && !live.has(hour)) {
          loose.push(rows[hour])
          looseHours.push(hour)
        }
      }
    }
  } catch (error) {
    logTrack('report read', error)
    throw storageUnavailable()
  }
  const key = stored.map((e) => e.id).join(',')
  if (!storedSum || storedSum.key !== key) storedSum = { key, agg: mergeAggs(stored.length > 0 ? stored.map((e) => e.agg) : [aggOf([])]) }
  const looseAgg = aggOf(loose)
  const agg = mergeAggs([storedSum.agg, looseAgg])
  // The Brier sums in the order rows have always been added in: the days' hours as the state lists them, each
  // replaced in place by its live rows if it is live too, then the live hours not already placed.
  const seqOf = new Map(looseHours.map((hour, k) => [hour, looseAgg.seq[k]]))
  const order = new Map<string, string>()
  state.days.forEach((d, i) => {
    const entry = records[i]
    if (entry) for (const hour of Object.keys(d.hours)) if (Object.hasOwn(entry.rowsByHour, hour)) order.set(hour, seqOf.get(hour) ?? entry.brier[hour] ?? '')
  })
  for (const hour of live.keys()) order.set(hour, seqOf.get(hour) as string)

  // The newest samples are almost always in the live hours; one in a finished day costs that day's rows.
  const rowAt = async (hour: string, i: number): Promise<Row | undefined> => {
    const rows = live.get(hour)
    if (rows) return rows[i]
    const at = state.days.findIndex((d) => Object.hasOwn(d.hours, hour))
    const entry = at >= 0 ? records[at] : null
    if (!entry) return undefined
    try {
      return (await dayRows(store, state.days[at].day, entry))[hour]?.[i]
    } catch {
      return undefined
    }
  }
  const recent = await Promise.all(state.recent.map(async (ref) => recentOf(ref, await rowAt(ref.hour, ref.i))))
  const commitments = commitmentsOf(commitViews(state, records), await relayerAccount(ctx))
  const integrity = { storedDays: state.days.length, unreadableDays, samplesNotShown }
  return reportOf(state, agg, brierSums(order.values()), recent, Date.now(), integrity, commitments, methodCommitView(state, await methodSha256()))
}

/** The report built afresh, by the stored aggregates or (with `rowsOnly`) from every row: tests compare the two. */
export function buildTrackReportUncached(ctx: Ctx, options: { rowsOnly?: boolean } = {}): Promise<TrackReport> {
  return computeTrackReport(ctx, options.rowsOnly === true)
}

export async function buildTrackReport(ctx: Ctx): Promise<TrackReport> {
  return memo('track-record:report', 60_000, () => computeTrackReport(ctx), (report) => report.integrity.unreadableDays.length === 0)
}

/**
 * How to check an hour from the public exports alone. Served with the commitment index; deliberately not part of
 * TRACK_METHOD, whose bytes are committed on devnet.
 */
export const VERIFY_RECIPE = {
  script: 'mintlens-api/scripts/verify-commitment.mjs',
  usage: 'node verify-commitment.mjs <YYYY-MM-DDTHH> [--api <base>] [--rpc <devnet url>] [--relayer <address>]',
  steps: [
    `Fetch the day's raw samples (/v1/track-record/samples?day=YYYY-MM-DD) and keep those whose "hour" is the hour.`,
    `Rebuild the canonical JSON from them: the method version's fields in order (v1: method.commitment.fields), missing values as null, sources in the order trending, new, tokens sorted by address, as JSON.stringify writes it, under {"commitment":"mintlens-track <version>","hour":...,"tokens":[...]}.`,
    `Hash it with SHA-256 and compare with the bytes and hash served at /v1/track-record/commitments?hour=<hour>.`,
    `Read the hour's transaction from devnet (getTransaction, jsonParsed): its memo must be "mintlens-track <version> <hour> <sha256>", signed by the MintLens relayer (the script holds its address; the index must name the same), in a block before the hour's first outcome read (24 h after the hour ends, or the earliest outcome in the export if sooner).`,
    `List the relayer's transactions back to the hour's start (getSignaturesForAddress): no other memo the relayer signed may commit the hour with another hash.`,
  ],
} as const

/** Every stored hour's commitment, newest first, with how to check one. */
export async function trackCommitments(ctx: Ctx): Promise<
  Omit<CommitmentSummary, 'latest'> & {
    generatedAt: string
    collectionStartedAt: string | null
    how: typeof TRACK_METHOD.commitment
    verify: typeof VERIFY_RECIPE
    items: CommitView[]
    attribution: Attribution
  }
> {
  return memo('track-record:commitments', 60_000, async () => {
    const { state, records } = await readStored(ctx)
    const views = commitViews(state, records)
    const { latest: _latest, ...summary } = commitmentsOf(views, await relayerAccount(ctx))
    return { generatedAt: iso(Date.now()), collectionStartedAt: state.startedAt, ...summary, how: TRACK_METHOD.commitment, verify: VERIFY_RECIPE, items: views, attribution: ATTRIBUTION }
  })
}

/** The method as canonical JSON, exactly the bytes its devnet commitment hashes. */
export async function trackMethodCanonical(): Promise<{ body: string; sha256: string }> {
  return { body: canonicalMethod(), sha256: await methodSha256() }
}

export type { TrackCard }

const cardRate = (h: HorizonStats): Proportion => ({ k: h.collapsed, n: h.measured, pct: h.collapsedPct, ci95: h.ci95 })
/** A rule at one horizon on the card: the percentages, and the counts behind them (collapsed of flagged, flagged of collapsed). */
const cardRule = (h: RuleHorizon): TrackCardRule => ({
  flagged: h.flagged,
  precisionPct: h.precision.pct,
  precisionCi95: h.precision.ci95,
  recallPct: h.recall.pct,
  lift: h.lift,
  liftCi95: h.liftCi95,
  precision: h.precision,
  recall: h.recall,
})

export function trackCardOf(report: TrackReport): TrackCard {
  const m = report.methodCommitment
  const latest = report.commitments.latest.find((c) => c.status === 'confirmed') ?? report.commitments.latest[0] ?? null
  return {
    v: 1,
    generatedAt: report.generatedAt,
    collectionStartedAt: report.collectionStartedAt,
    snapshot: report.snapshot,
    method: { version: m.version, frozenAt: m.frozenAt, sha256: m.sha256, status: cardStatus(m), explorerUrl: m.explorerUrl, outcomesAtFreeze: m.outcomesAtFreeze, canonical: m.canonical },
    counts: {
      sampled: report.sampling.sampled,
      withVerdict: report.sampling.withVerdict,
      measured: { h24: report.overall.h24.measured, h72: report.overall.h72.measured },
      pending: { h24: report.overall.h24.pending, h72: report.overall.h72.pending },
      unknown: { h24: report.overall.h24.unknown, h72: report.overall.h72.unknown },
    },
    headline: report.headline,
    headlineRows: report.headlineRows.map((r) => ({ key: r.key, label: r.label, n: r.n, h24: r.h24, h72: r.h72 })),
    byVerdict: [...report.byVerdict, report.overall].map((b) => ({ key: b.key, label: b.label, n: b.n, h24: cardRate(b.h24), h72: cardRate(b.h72) })),
    baselines: report.baselines.map((g) => ({ key: g.key, label: g.label, rules: g.rules.map((r) => ({ key: r.key, label: r.label, inputKnown: r.inputKnown, h24: cardRule(r.h24), h72: cardRule(r.h72) })) })),
    commitments: {
      enabled: report.commitments.enabled,
      account: report.commitments.account,
      hours: report.commitments.hours,
      confirmed: report.commitments.confirmed,
      latest: latest ? { hour: latest.hour, status: cardStatus(latest), sha256: latest.sha256, explorerUrl: latest.explorerUrl } : null,
      index: report.commitments.index,
    },
    links: { page: '/track-record', report: '/v1/track-record', method: '/v1/track-record/method', commitments: '/v1/track-record/commitments', samples: '/v1/track-record/samples' },
    attribution: report.attribution,
  }
}

export async function trackCard(ctx: Ctx): Promise<TrackCard> {
  return trackCardOf(await buildTrackReport(ctx))
}

/**
 * An hour's canonical first-sight JSON, exactly the bytes its commitment hashes. Rebuilt from the hour's stored
 * record: its first-sight fields never change once the hour is written.
 */
export async function trackCommitmentCanonical(ctx: Ctx, hour: string): Promise<{ body: string; sha256: string }> {
  if (!isTrackHour(hour)) throw new HttpError(400, 'hour must be a UTC hour, YYYY-MM-DDTHH.', 'invalid_hour')
  return memo(`track-record:canonical:${hour}`, 10 * MINUTE, async () => {
    let record: CohortRecord | null
    try {
      record = parseCohort(await getStore(ctx.env).get(cohortKey(hour)))
    } catch (error) {
      logTrack('canonical read', error)
      throw storageUnavailable()
    }
    if (!record) throw new HttpError(404, 'No stored hour by that name. An hour is stored and committed once it is over.', 'not_found')
    const body = canonicalFirstSight(hour, record.samples, versionOf(record))
    return { body, sha256: await sha256Hex(body) }
  })
}

// ── Raw exports, one UTC day each ────────────────────────────────────────────

/** A sample with the hour it was recorded in (and committed with), and that hour's method version. */
type HourSample = TrackSample & {
  /**
   * The UTC hour the sample was recorded in, `YYYY-MM-DDTHH`: the hour of the run that recorded it, which can be
   * later than its first sight. An hour's commitment covers exactly the samples with this hour.
   */
  hour: string
  /** The method version that hour was collected and committed under. */
  methodVersion: string
}

export type ExportedSample = HourSample & {
  /** The band of the Radar card's pool liquidity at first sight. */
  liquidityBand: LiquidityBandKey
  outcome24: OutcomeClass
  outcome72: OutcomeClass
  priceChange24Pct: number | null
  priceChange72Pct: number | null
}

export function isTrackDay(day: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && iso(Date.parse(`${day}T00:00:00.000Z`) || 0).slice(0, 10) === day
}

async function readStateForExport(ctx: Ctx): Promise<TrackState> {
  return memo('track-record:state', 60_000, async () => {
    try {
      return parseState(await getStore(ctx.env).get(STATE_KEY))
    } catch (error) {
      logTrack('export read', error)
      throw storageUnavailable()
    }
  })
}

interface DayData {
  state: TrackState
  samples: HourSample[]
  unreadableHours: string[]
}

/** A day's samples with every raw figure, from its hour records (and the current hour, when the day is today). */
async function loadDay(ctx: Ctx, day: string): Promise<DayData> {
  if (!isTrackDay(day)) throw new HttpError(400, 'day must be a UTC date, YYYY-MM-DD.', 'invalid_day')
  const state = await readStateForExport(ctx)
  const hours = new Set(Object.keys(state.days.find((d) => d.day === day)?.hours ?? {}))
  for (const c of state.cohorts) if (dayOf(c.hour) === day) hours.add(c.hour)
  const openToday = state.open !== null && dayOf(state.open.hour) === day
  const live = openToday || state.cohorts.some((c) => dayOf(c.hour) === day)
  // Nothing stored for the day (yet): nothing to read, and nothing to keep that could hide data arriving later.
  const openSamples = (): HourSample[] => (openToday && state.open ? state.open.samples.map((s) => ({ ...s, hour: (state.open as { hour: string }).hour, methodVersion: TRACK_METHOD.version })) : [])
  if (hours.size === 0) return { state, samples: openSamples(), unreadableHours: [] }
  const load = async (): Promise<DayData> => {
    const store = getStore(ctx.env)
    const list = [...hours].sort()
    let records: Array<CohortRecord | null>
    try {
      records = await Promise.all(list.map(async (hour) => parseCohort(await store.get(cohortKey(hour)))))
    } catch (error) {
      logTrack('export read', error)
      throw storageUnavailable()
    }
    const samples: HourSample[] = records.flatMap((record) => (record ? record.samples.map((s) => ({ ...s, hour: record.hour, methodVersion: versionOf(record) })) : []))
    samples.push(...openSamples())
    return { state, samples, unreadableHours: list.filter((_, i) => records[i] === null) }
  }
  // A day whose hours all have their outcomes does not change any more; live days re-key whenever state advances
  // so raw exports, summary report, and benchmark report align on the same snapshot.
  const dayRef = state.days.find((d) => d.day === day)
  const dayStamp = live ? (state.lastRunAt ?? 'live') : (dayRef?.rev ?? 'done')
  return memo(`track-record:day:${day}:${dayStamp}`, live ? 5 * MINUTE : 6 * HOUR, load, (data) => data.unreadableHours.length === 0)
}

function exported(samples: HourSample[]): ExportedSample[] {
  return [...samples]
    .sort((a, b) => (a.t0 < b.t0 ? -1 : a.t0 > b.t0 ? 1 : 0))
    .map((s) => ({ ...s, xrayDelaySec: xrayDelayOf(s), liquidityBand: bandOf(s.radar.liquidityUsd), outcome24: classifyOutcome(s, 24), outcome72: classifyOutcome(s, 72), priceChange24Pct: priceChangePct(s, 24), priceChange72Pct: priceChangePct(s, 72) }))
}

/** The days with raw data, each with its JSON and CSV link. */
export async function trackSamplesIndex(ctx: Ctx): Promise<{
  generatedAt: string
  collectionStartedAt: string | null
  snapshot: TrackSnapshotMeta
  note: string
  days: TrackDay[]
  method: typeof TRACK_METHOD
  attribution: Attribution
}> {
  const state = await readStateForExport(ctx)
  const snapshot = snapshotOf(state)
  return {
    generatedAt: iso(Date.now()),
    collectionStartedAt: state.startedAt,
    snapshot,
    note: 'One file per UTC day, by the hour each token was sampled in: every sample with its raw figures, and its outcome classes under the method printed here.',
    days: daysOf(state, snapshot),
    method: TRACK_METHOD,
    attribution: ATTRIBUTION,
  }
}

/** One day's samples with their raw figures, plus the outcome classes under the current definition. */
export async function trackSamplesJson(
  ctx: Ctx,
  day: string,
): Promise<{
  generatedAt: string
  collectionStartedAt: string | null
  snapshot: TrackSnapshotMeta
  day: string
  dayUpdatedAt: string | null
  method: typeof TRACK_METHOD
  count: number
  unreadableHours: string[]
  samples: ExportedSample[]
  attribution: Attribution
}> {
  const { state, samples, unreadableHours } = await loadDay(ctx, day)
  const snapshot = snapshotOf(state)
  const rows = exported(samples)
  return {
    generatedAt: iso(Date.now()),
    collectionStartedAt: state.startedAt,
    snapshot,
    day,
    dayUpdatedAt: snapshot.dayUpdatedAt[day] ?? null,
    method: TRACK_METHOD,
    count: rows.length,
    unreadableHours,
    samples: rows,
    attribution: ATTRIBUTION,
  }
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  let text = String(value)
  // Token names are chosen by whoever launched the token: a spreadsheet must not run one as a formula.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

const CSV_HEADER = [
  'mint',
  'symbol',
  'sources',
  'seen_at',
  't0',
  'radar_quick_risk',
  'radar_liquidity_usd',
  'liquidity_band',
  'radar_price_usd',
  'radar_fdv_usd',
  'pool_age_hours',
  'verdict',
  'score',
  'incomplete',
  'scan_error',
  'xray_delay_s',
  'base_liquidity_usd',
  'base_price_usd',
  'base_fdv_usd',
  'gt_score',
  'mint_authority',
  'freeze_authority',
  'top10_pct',
  'lp_locked_pct',
  ...HORIZONS.flatMap((h) => [`h${h}_at`, `h${h}_read`, `h${h}_liquidity_usd`, `h${h}_price_usd`, `h${h}_volume_usd`, `h${h}_outcome`, `h${h}_price_change_pct`]),
]

export async function trackSamplesCsv(ctx: Ctx, day: string): Promise<string> {
  const { samples } = await loadDay(ctx, day)
  const lines = [CSV_HEADER.join(',')]
  for (const s of exported(samples)) {
    const outcomeCells = (h: Horizon) => {
      const o = s[field(h)]
      return [o?.at, o?.read, o?.liquidityUsd, o?.priceUsd, o?.volume24hUsd, h === 24 ? s.outcome24 : s.outcome72, h === 24 ? s.priceChange24Pct : s.priceChange72Pct]
    }
    const cells: unknown[] = [
      s.mint,
      s.symbol,
      s.sources.join('+'),
      s.seenAt,
      s.t0,
      s.radar.quickRisk,
      s.radar.liquidityUsd,
      s.liquidityBand,
      s.radar.priceUsd,
      s.radar.fdvUsd,
      s.radar.ageHours,
      s.scan?.verdict ?? '',
      s.scan?.score,
      s.scan ? s.scan.incomplete : '',
      s.scanError ?? '',
      s.xrayDelaySec,
      s.base.liquidityUsd,
      s.base.priceUsd,
      s.scan?.fdvUsd,
      s.scan?.gtScore,
      s.scan?.mintAuthority,
      s.scan?.freezeAuthority,
      s.scan?.top10Pct,
      s.scan?.lpLockedPct,
      ...HORIZONS.flatMap(outcomeCells),
    ]
    lines.push(cells.map(csvCell).join(','))
  }
  return `${lines.join('\n')}\n`
}
