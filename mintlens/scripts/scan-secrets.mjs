#!/usr/bin/env node
// Fails when anything that looks like a secret is about to ship.
//
//   npm run scan:secrets                      every file git would publish from this repository
//   npm run scan:secrets -- --apk <file.apk>  …and every file packed inside a built APK
//
// Three kinds of check:
//   1. Shapes: CoinGecko keys, private keys, well-known token formats, filled-in secret assignments.
//      Inside an APK also anything that would let the app reach CoinGecko without the MintLens API.
//   2. Values: the real secrets on this machine (mintlens-api/.dev.vars, .env files, the release
//      signing file) are read and searched for verbatim. Matches are reported by name, never printed.
//   3. Places: the folders of the machine that runs the scan (home and project). Compilers copy
//      source paths into native libraries, and with them the account name of whoever built the APK.
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

const appRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(appRoot, '..')

const SHAPES = [
  { name: 'CoinGecko API key', pattern: /CG-[A-Za-z0-9]{20,}/g },
  { name: 'private key block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { name: 'GitHub token', pattern: /\b(ghp|gho|ghu|ghs)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{40,}/g },
  {
    name: 'Cloudflare / generic bearer token assignment',
    pattern: /\b(CLOUDFLARE_API_TOKEN|CF_API_TOKEN)\s*[=:]\s*["']?[A-Za-z0-9_-]{30,}/g,
  },
  { name: 'AWS access key', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'Slack token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
]

// A secret variable with a real-looking value. Placeholders and empty values are fine.
const ASSIGNMENT =
  /^\s*(?:export\s+)?(COINGECKO_API_KEY|SESSION_SECRET|STAMP_RELAYER_SECRET_KEY|JUPITER_API_KEY|MINTLENS_KEYSTORE_PASSWORD|MINTLENS_KEY_PASSWORD)\s*=\s*["']?([^\s"'#]+)/gm
const PLACEHOLDER = /^(replace|your|example|changeme|xxx|<|\$\{|test-secret$)/i

// Nothing in the app may talk to CoinGecko directly or carry the names of server-side secrets.
const APK_ONLY = [
  {
    name: 'CoinGecko key header (the app must go through the MintLens API)',
    pattern: /x[-_]cg[-_](pro|demo)[-_]api[-_]key/gi,
  },
  { name: 'direct CoinGecko API host', pattern: /\b(pro-api|api)\.coingecko\.com\b/g },
  { name: 'direct GeckoTerminal API host', pattern: /\bapi\.geckoterminal\.com\b/g },
  { name: 'server-side secret name', pattern: /\b(COINGECKO_API_KEY|STAMP_RELAYER_SECRET_KEY|SESSION_SECRET)\b/g },
]

const BINARY = /\.(png|jpe?g|webp|gif|ico|ttf|otf|woff2?|jar|keystore|jks|apk|aab|zip|gz|mp4|webm|pdf)$/i
const MAX_TEXT_BYTES = 5 * 1024 * 1024

/** Real secret values on this machine, by label. Only used for verbatim search. */
function localSecrets() {
  const found = []
  const sources = [
    join(repoRoot, 'mintlens-api', '.dev.vars'),
    join(repoRoot, 'mintlens-api', '.env'),
    join(appRoot, '.env'),
    join(appRoot, '.env.local'),
    process.env.MINTLENS_SIGNING_ENV || join(homedir(), '.mintlens', 'release-signing.env'),
  ]
  for (const file of sources) {
    if (!existsSync(file)) continue
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*["']?(.*?)["']?\s*$/.exec(line)
      if (!match) continue
      const [, key, value] = match
      if (
        key.startsWith('EXPO_PUBLIC_') ||
        /(_PATH|_ALIAS|_TIER|_URL|_RPC|_DOMAIN|_BASE|_MS|_BALANCE|_FALLBACK|_PACKAGE|_SHA256)$/.test(key)
      )
        continue
      if (value.length < 12 || PLACEHOLDER.test(value) || found.some((secret) => secret.value === value)) continue
      found.push({
        label: `${key} from ${relative(repoRoot, file).startsWith('..') ? 'the signing file' : relative(repoRoot, file)}`,
        value,
      })
    }
  }
  return found
}

/** This machine's home and project folders, in both slash styles, lower-cased for a case-blind search. */
function machinePaths() {
  const found = new Set()
  for (const folder of [homedir(), repoRoot]) {
    // A very short home ("/root") would match unrelated text, and a bare drive or "/" would match everything.
    if (!folder || folder.length < 8) continue
    found.add(folder.replace(/\\/g, '/').toLowerCase())
    found.add(folder.replace(/\//g, '\\').toLowerCase())
  }
  return [...found]
}

const MACHINE_PATHS = machinePaths()

function scanText(text, where, secrets, findings, { apk = false } = {}) {
  const rules = apk ? [...SHAPES, ...APK_ONLY] : SHAPES
  for (const rule of rules) {
    rule.pattern.lastIndex = 0
    if (rule.pattern.test(text)) findings.push(`${where}: ${rule.name}`)
  }
  if (!apk) {
    ASSIGNMENT.lastIndex = 0
    for (let match = ASSIGNMENT.exec(text); match; match = ASSIGNMENT.exec(text)) {
      if (!PLACEHOLDER.test(match[2])) findings.push(`${where}: ${match[1]} is assigned a value`)
    }
  }
  for (const secret of secrets) {
    if (text.includes(secret.value)) findings.push(`${where}: contains the value of ${secret.label}`)
  }
  if (MACHINE_PATHS.length > 0) {
    const lower = text.toLowerCase()
    if (MACHINE_PATHS.some((folder) => lower.includes(folder)))
      findings.push(`${where}: contains a folder path of this machine (home or project directory)`)
  }
}

function scanRepository(secrets, findings) {
  const listed = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: repoRoot,
    maxBuffer: 64 * 1024 * 1024,
  })
  const files = listed.toString('utf8').split('\0').filter(Boolean)
  let scanned = 0
  for (const file of files) {
    const full = join(repoRoot, file)
    if (!existsSync(full)) continue
    const info = statSync(full)
    if (!info.isFile()) continue
    if (/(^|\/)\.dev\.vars$|(^|\/)\.env(\.[^/]*)?$/.test(file) && !/\.example$/.test(file))
      findings.push(`${file}: a local secrets file would be published`)
    if (/\.(jks|keystore|p12|pem|key)$/i.test(file)) findings.push(`${file}: key material would be published`)
    if (BINARY.test(file) || info.size > MAX_TEXT_BYTES) continue
    scanText(readFileSync(full, 'latin1'), file, secrets, findings)
    scanned += 1
  }
  return { listed: files.length, scanned }
}

/** Minimal ZIP reader: enough for an APK (no ZIP64, stored or deflated entries). */
function* zipEntries(buffer) {
  let eocd = buffer.length - 22
  while (eocd >= 0 && buffer.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1
  if (eocd < 0) throw new Error('not a ZIP archive')
  const total = buffer.readUInt16LE(eocd + 10)
  let offset = buffer.readUInt32LE(eocd + 16)
  for (let i = 0; i < total; i += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('corrupt ZIP central directory')
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength)
    offset += 46 + nameLength + extraLength + commentLength
    if (name.endsWith('/')) continue
    const dataStart = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28)
    const raw = buffer.subarray(dataStart, dataStart + compressedSize)
    yield { name, data: method === 0 ? raw : inflateRawSync(raw) }
  }
}

function scanApk(apkPath, secrets, findings, expectedText) {
  const buffer = readFileSync(apkPath)
  let entries = 0
  let bundleHasExpected = expectedText ? false : null
  const wide = secrets.map((secret) => ({
    label: secret.label,
    value: Buffer.from(secret.value, 'utf16le').toString('latin1'),
  }))
  for (const entry of zipEntries(buffer)) {
    entries += 1
    const text = entry.data.toString('latin1')
    const where = `apk:${entry.name}`
    scanText(text, where, secrets, findings, { apk: true })
    for (const secret of wide) {
      if (text.includes(secret.value)) findings.push(`${where}: contains the value of ${secret.label} (UTF-16)`)
    }
    if (expectedText && entry.name === 'assets/index.android.bundle' && text.includes(expectedText))
      bundleHasExpected = true
  }
  return { entries, bundleHasExpected }
}

export function runScan({ apk, expectInBundle } = {}) {
  const findings = []
  const secrets = localSecrets()
  const repo = scanRepository(secrets, findings)
  const apkResult = apk ? scanApk(apk, secrets, findings, expectInBundle) : null
  return {
    findings,
    repo,
    apk: apkResult,
    secretValuesChecked: secrets.length,
    machinePathsChecked: MACHINE_PATHS.length > 0,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const apkIndex = args.indexOf('--apk')
  const apk = apkIndex >= 0 ? resolve(args[apkIndex + 1] ?? '') : undefined
  if (apk && !existsSync(apk)) {
    console.error(`APK not found: ${apk}`)
    process.exit(2)
  }
  const result = runScan({ apk })
  console.log(`Repository: ${result.repo.scanned} text files scanned (${result.repo.listed} files git would publish).`)
  if (result.apk) console.log(`APK: ${result.apk.entries} packed files scanned.`)
  console.log(`Local secret values searched for verbatim: ${result.secretValuesChecked}.`)
  if (result.machinePathsChecked) console.log('Folder paths of this machine searched for: home and project directory.')
  if (result.findings.length > 0) {
    console.error(`\n${result.findings.length} finding(s):`)
    for (const finding of result.findings) console.error(`  ✗ ${finding}`)
    process.exit(1)
  }
  console.log(result.machinePathsChecked ? 'No secrets and no paths of this machine found.' : 'No secrets found.')
}
