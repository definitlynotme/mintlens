#!/usr/bin/env node
// Checks one hour of the MintLens track record against its commitment on Solana devnet, from public data only.
//
//   node verify-commitment.mjs <YYYY-MM-DDTHH> [--api <base>] [--rpc <devnet url>] [--relayer <address>]
//
// 1. Downloads the hour's raw samples from the public JSON export (/v1/track-record/samples?day=...).
// 2. Rebuilds the canonical first-sight JSON from them, as the Worker does (re-implemented here, no imports).
// 3. Hashes it with SHA-256 and compares with the bytes served at /v1/track-record/commitments?hour=...
// 4. Looks the hour's transaction up in the commitment index and reads its memo from devnet (getTransaction):
//    signed by the MintLens relayer (fixed below, not taken from the server), landed before the hour's first outcome.
// 5. Lists the relayer's transactions back to the hour's start: no other commitment of the hour with another hash.
// Prints PASS or FAIL per step; exits 1 if any step fails, 2 on bad arguments. Plain Node 22 or later, no dependencies.

import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const DEFAULT_API = 'https://mintlens-api.mark-wexler.workers.dev'
export const DEFAULT_RPC = 'https://api.devnet.solana.com'
/** The devnet account that signs every MintLens commitment. Checked whatever the server says its account is. */
export const RELAYER = 'D8ivhTxfD2hp4JEyCMtDMUN5NQCkao22NPKRYPSedZPU'
/** Pages of 1,000 signatures read for the uniqueness step before it gives up (and says so). */
const MAX_SIGNATURE_PAGES = 20
const MEMO_PROGRAMS = new Set(['MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', 'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo'])
const HOUR_MS = 3_600_000

/** The fields each method version commits, in order. v1 is frozen; a later version gets its own list. */
export const COMMIT_FIELDS_BY_VERSION = {
  v1: [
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
  ],
}

const SOURCE_ORDER = ['trending', 'new']

/** How each committed field is read from an exported sample: only what was known at first sight. */
const VALUE = {
  mint: (s) => s.mint,
  sources: (s) => SOURCE_ORDER.filter((x) => (s.sources ?? []).includes(x)),
  seenAt: (s) => s.seenAt,
  radarQuickRisk: (s) => s.radar?.quickRisk,
  radarLiquidityUsd: (s) => s.radar?.liquidityUsd,
  radarPriceUsd: (s) => s.radar?.priceUsd,
  verdictAt: (s) => s.scan?.at,
  verdict: (s) => s.scan?.verdict,
  score: (s) => s.scan?.score,
  incomplete: (s) => s.scan?.incomplete,
  scanError: (s) => s.scanError,
  t0: (s) => s.t0,
  baseLiquidityUsd: (s) => s.base?.liquidityUsd,
  basePriceUsd: (s) => s.base?.priceUsd,
  baseFdvUsd: (s) => s.scan?.fdvUsd,
  gtScore: (s) => s.scan?.gtScore,
  mintAuthority: (s) => s.scan?.mintAuthority,
  freezeAuthority: (s) => s.scan?.freezeAuthority,
  top10Pct: (s) => s.scan?.top10Pct,
  lpLockedPct: (s) => s.scan?.lpLockedPct,
}

/**
 * The canonical first-sight JSON of an hour: the version's fields in order (missing values as null), tokens sorted
 * by address (code-unit order), numbers as JSON.stringify writes them.
 */
export function canonicalHour(hour, samples, version = 'v1') {
  const fields = Object.hasOwn(COMMIT_FIELDS_BY_VERSION, version) ? COMMIT_FIELDS_BY_VERSION[version] : null
  if (!fields) throw new Error(`this script does not know method ${version}; update it`)
  const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  const tokens = [...samples].sort((a, b) => byText(a.mint, b.mint)).map((s) => Object.fromEntries(fields.map((f) => [f, VALUE[f](s) ?? null])))
  return JSON.stringify({ commitment: `mintlens-track ${version}`, hour, tokens })
}

/** The hour's samples from a day's JSON export, and the method version they were committed under. */
export function hourFromExport(hour, dayExport) {
  const all = Array.isArray(dayExport?.samples) ? dayExport.samples : []
  if (all.length > 0 && all.every((s) => typeof s.hour !== 'string')) throw new Error('the export does not say which hour each sample was recorded in (no "hour" field): this server predates the field')
  const samples = all.filter((s) => s.hour === hour)
  const versions = [...new Set(samples.map((s) => s.methodVersion ?? 'v1'))]
  if (versions.length > 1) throw new Error(`the hour's samples carry several method versions: ${versions.join(', ')}`)
  return { samples, version: versions[0] ?? 'v1' }
}

export const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

export const isHour = (hour) => /^\d{4}-\d{2}-\d{2}T\d{2}$/.test(hour) && new Date(Date.parse(`${hour}:00:00.000Z`) || 0).toISOString().slice(0, 13) === hour

/** The memo text of a parsed devnet transaction, from its Memo instruction or, failing that, its program log. */
export function memoOf(tx) {
  const instructions = [...(tx?.transaction?.message?.instructions ?? []), ...(tx?.meta?.innerInstructions ?? []).flatMap((x) => x.instructions ?? [])]
  for (const ix of instructions) {
    if (!MEMO_PROGRAMS.has(ix.programId) && ix.program !== 'spl-memo') continue
    if (typeof ix.parsed === 'string') return ix.parsed
  }
  for (const line of tx?.meta?.logMessages ?? []) {
    const match = /^Program log: Memo \(len \d+\): "(.*)"$/.exec(line)
    if (match) return match[1]
  }
  return null
}

const USAGE = 'usage: node verify-commitment.mjs <YYYY-MM-DDTHH> [--api <base>] [--rpc <devnet url>] [--relayer <address>]'

export function parseArgs(argv) {
  const out = { hour: null, api: DEFAULT_API, rpc: DEFAULT_RPC, relayer: RELAYER }
  const flags = { '--api': 'api', '--rpc': 'rpc', '--relayer': 'relayer' }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (Object.hasOwn(flags, arg)) {
      const value = argv[++i]
      if (typeof value !== 'string' || value === '' || value.startsWith('--')) throw new Error(`${arg} needs a value\n${USAGE}`)
      out[flags[arg]] = value
    } else if (!arg.startsWith('--') && out.hour === null) out.hour = arg
    else throw new Error(`unknown argument: ${arg}\n${USAGE}`)
  }
  if (!out.hour || !isHour(out.hour)) throw new Error(USAGE)
  out.api = out.api.replace(/\/+$/, '')
  return out
}

/** The hour and hash of every `mintlens-track <version> <hour> <hash>` memo in a memo field (getSignaturesForAddress joins several with "; "). */
export function hourMemosIn(memoField, version) {
  const found = []
  const escaped = String(version).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`mintlens-track ${escaped} (\\d{4}-\\d{2}-\\d{2}T\\d{2}) ([0-9a-f]{64})`, 'g')
  for (const match of String(memoField ?? '').matchAll(re)) found.push({ hour: match[1], sha256: match[2] })
  return found
}

/** Runs every step; `log` receives one line per step. Returns true when all passed. */
export async function verifyHour({ hour, api = DEFAULT_API, rpc = DEFAULT_RPC, relayer = RELAYER, fetchFn = fetch, log = console.log }) {
  let ok = true
  const step = (pass, name, detail = '') => {
    if (!pass) ok = false
    log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `: ${detail}` : ''}`)
    return pass
  }
  const getJson = async (url, init) => {
    const res = await fetchFn(url, init)
    if (!res.ok) throw new Error(`${url} answered ${res.status}`)
    return res.json()
  }
  const rpcCall = async (method, params) => {
    const reply = await getJson(rpc, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    if (reply.error) throw new Error(`RPC error: ${reply.error.message ?? JSON.stringify(reply.error)}`)
    return reply.result
  }
  const getTx = (signature) => rpcCall('getTransaction', [signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }])
  const signersOf = (tx) => (tx?.transaction?.message?.accountKeys ?? []).filter((k) => k.signer).map((k) => k.pubkey)

  // 1. The hour's raw samples, from the public day export.
  let rebuilt = null
  let version = 'v1'
  let count = 0
  // The earliest outcome the export shows for the hour: the commitment must be older than any of them.
  let firstOutcome = Date.parse(`${hour}:00:00.000Z`) + HOUR_MS + 24 * HOUR_MS
  try {
    const day = await getJson(`${api}/v1/track-record/samples?day=${hour.slice(0, 10)}`)
    if (Array.isArray(day.unreadableHours) && day.unreadableHours.includes(hour)) throw new Error('the server could not read this hour just now; try again')
    const found = hourFromExport(hour, day)
    version = found.version
    count = found.samples.length
    for (const s of found.samples) {
      for (const at of [s.h24?.at, s.h72?.at]) {
        const t = typeof at === 'string' ? Date.parse(at) : NaN
        if (Number.isFinite(t) && t < firstOutcome) firstOutcome = t
      }
    }
    if (version === 'v1' && Array.isArray(day.method?.commitment?.fields)) {
      step(JSON.stringify(day.method.commitment.fields) === JSON.stringify(COMMIT_FIELDS_BY_VERSION.v1), 'field list', 'the export\'s method lists the same v1 fields as this script')
    }
    if (step(count > 0, 'raw samples', `${count} sample(s) recorded in ${hour} (method ${version})`)) rebuilt = canonicalHour(hour, found.samples, version)
  } catch (error) {
    step(false, 'raw samples', error.message)
  }
  const rebuiltHash = rebuilt === null ? null : sha256Hex(rebuilt)
  if (rebuiltHash) log(`      rebuilt SHA-256 ${rebuiltHash}`)

  // 2. The canonical bytes the server serves for the hour.
  let servedHash = null
  try {
    const res = await fetchFn(`${api}/v1/track-record/commitments?hour=${hour}`)
    if (!res.ok) throw new Error(`answered ${res.status}`)
    const body = await res.text()
    servedHash = sha256Hex(body)
    const header = res.headers.get('x-content-sha256')
    if (header !== null) step(header === servedHash, 'served hash header', `X-Content-SHA256 ${header}`)
    step(rebuilt !== null && body === rebuilt, 'canonical bytes', rebuilt === null ? 'nothing to compare' : body === rebuilt ? 'the export rebuilds exactly the served JSON' : 'the JSON rebuilt from the export differs from the served JSON')
  } catch (error) {
    step(false, 'canonical bytes', error.message)
  }

  // 3. The commitment index: the hour's hash, memo and transaction.
  let item = null
  try {
    const index = await getJson(`${api}/v1/track-record/commitments`)
    step(index.account === relayer, 'relayer account', `the index names ${index.account ?? 'none'}; MintLens commits from ${relayer}`)
    item = (index.items ?? []).find((x) => x.hour === hour) ?? null
    if (step(item !== null, 'commitment', item ? `status ${item.status}, ${item.tokens} token(s)` : 'the index has no entry for this hour')) {
      step(item.tokens === count, 'token count', `${item.tokens} committed, ${count} exported`)
      step(rebuiltHash !== null && item.sha256 === rebuiltHash, 'committed hash', `${item.sha256}`)
    }
  } catch (error) {
    step(false, 'commitment', error.message)
  }

  // 4. The memo on devnet.
  const expected = rebuiltHash ? `mintlens-track ${version} ${hour} ${rebuiltHash}` : null
  if (!item?.signature) step(false, 'devnet memo', item ? `no transaction (status ${item.status})` : 'no commitment')
  else {
    try {
      const tx = await getTx(item.signature)
      if (!tx) throw new Error(`transaction ${item.signature} not found on devnet`)
      if (!tx.meta) step(false, 'devnet transaction', `${item.signature}: devnet returned no status (meta) for it`)
      else step(tx.meta.err == null, 'devnet transaction', `${item.signature} landed${tx.meta.err != null ? ' with an error' : ''}`)
      const memo = memoOf(tx)
      step(expected !== null && memo === expected, 'devnet memo', memo === null ? 'no memo found' : `"${memo}"`)
      const signers = signersOf(tx)
      step(signers.includes(relayer), 'signer', `signed by ${signers.join(', ') || 'nobody'}; MintLens commits from ${relayer}`)
      if (typeof tx.blockTime !== 'number') step(false, 'before the outcomes', 'devnet returned no block time for it')
      else step(tx.blockTime * 1000 < firstOutcome, 'before the outcomes', `block time ${new Date(tx.blockTime * 1000).toISOString()}, first outcome read at ${new Date(firstOutcome).toISOString()}`)
    } catch (error) {
      step(false, 'devnet memo', error.message)
    }
  }

  // 5. No other commitment of this hour: every transaction of the relayer back to the hour's start, by its memo.
  try {
    const since = Date.parse(`${hour}:00:00.000Z`) / 1000
    const others = []
    let before = null
    let reached = false
    for (let page = 0; page < MAX_SIGNATURE_PAGES && !reached; page++) {
      const list = await rpcCall('getSignaturesForAddress', [relayer, { limit: 1000, commitment: 'confirmed', ...(before ? { before } : {}) }])
      if (!Array.isArray(list)) throw new Error('devnet returned no signature list')
      for (const x of list) {
        if (typeof x.blockTime === 'number' && x.blockTime < since) reached = true
        if (x.err != null || x.signature === item?.signature) continue
        for (const m of hourMemosIn(x.memo, version)) if (m.hour === hour) others.push({ signature: x.signature, sha256: m.sha256 })
      }
      if (list.length < 1000) reached = true
      before = list.at(-1)?.signature ?? null
      if (!before) reached = true
    }
    if (!reached) log(`NOT CHECKED  only commitment for this hour: more than ${MAX_SIGNATURE_PAGES * 1000} relayer transactions since the hour; not all were read`)
    else {
      // A memo naming the hour counts only in a transaction the relayer signed (anyone can mention its account).
      const conflicting = []
      for (const o of others) {
        if (o.sha256 === rebuiltHash) continue
        const tx = await getTx(o.signature)
        if (tx && signersOf(tx).includes(relayer) && tx.meta && tx.meta.err == null) conflicting.push(o)
      }
      step(conflicting.length === 0, 'only commitment for this hour', conflicting.length === 0 ? `no other ${version} memo for ${hour} from the relayer` : `other memo(s) for ${hour} with another hash: ${conflicting.map((c) => `${c.signature} (${c.sha256})`).join(', ')}`)
    }
  } catch (error) {
    step(false, 'only commitment for this hour', error.message)
  }
  log(ok ? 'PASS  all steps' : 'FAIL  at least one step failed')
  return ok
}

/** Whether this file is the program being run, also when it is started through a symlink or a relative path. */
function isMain() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  // Exit codes: 0 every step passed, 1 a step failed, 2 bad arguments. Set, not forced with process.exit(), so open
  // connections close cleanly first.
  let args = null
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
  if (args) {
    verifyHour(args).then(
      (ok) => (process.exitCode = ok ? 0 : 1),
      (error) => {
        console.error(`FAIL  ${error.message}`)
        process.exitCode = 1
      },
    )
  }
}
