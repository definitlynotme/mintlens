#!/usr/bin/env node
// Builds the signed, installable release APK.
//
//   npm run release -- --api https://mintlens-api.<your-subdomain>.workers.dev
//
// Signing material is read from the process environment or from a private env file
// (MINTLENS_SIGNING_ENV, default ~/.mintlens/release-signing.env) with:
//   MINTLENS_KEYSTORE_PATH, MINTLENS_KEYSTORE_PASSWORD, MINTLENS_KEY_ALIAS, MINTLENS_KEY_PASSWORD
// Nothing secret is written into the repository or the APK: the build ends with a scan that proves it.
//
// Flags:
//   --api <https url>      public MintLens API URL compiled into the app (or EXPO_PUBLIC_API_BASE_URL / .env)
//   --allow-missing-api    build without a built-in endpoint (it is then set in Settings → Custom endpoint)
//   --skip-prebuild        reuse the existing android/ project as is
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runScan } from './scan-secrets.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)

function fail(message) {
  console.error(`\n✗ ${message}`)
  process.exit(1)
}

function parseEnvFile(file) {
  const values = {}
  if (!existsSync(file)) return values
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*["']?(.*?)["']?\s*$/.exec(line)
    if (match) values[match[1]] = match[2]
  }
  return values
}

function run(command, commandArgs, options = {}) {
  // `shell: true` is required on Windows to start .bat / .cmd launchers.
  const result = spawnSync(command, commandArgs, { stdio: 'inherit', shell: true, ...options })
  if (result.status !== 0) fail(`${command} ${commandArgs.join(' ')} exited with ${result.status ?? result.signal}`)
}

// ── 1. The public API endpoint ────────────────────────────────────────────────
const dotEnv = parseEnvFile(join(root, '.env'))
const api = (option('--api') ?? process.env.EXPO_PUBLIC_API_BASE_URL ?? dotEnv.EXPO_PUBLIC_API_BASE_URL ?? '')
  .trim()
  .replace(/\/+$/, '')
if (api) {
  if (!/^https:\/\/[\w.-]+(:\d+)?$/.test(api)) fail(`--api must be an https origin without a path, got "${api}"`)
  if (/example\.workers\.dev$/.test(api)) fail('--api still points at the placeholder from .env.example')
} else if (!flag('--allow-missing-api')) {
  fail(
    'No API endpoint. Pass --api https://<your-worker>.workers.dev (or --allow-missing-api to set it in the app later).',
  )
}

// ── 2. Signing material (never printed) ───────────────────────────────────────
const signingFile = process.env.MINTLENS_SIGNING_ENV || join(homedir(), '.mintlens', 'release-signing.env')
const signing = {
  ...parseEnvFile(signingFile),
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('MINTLENS_K'))),
}
for (const key of [
  'MINTLENS_KEYSTORE_PATH',
  'MINTLENS_KEYSTORE_PASSWORD',
  'MINTLENS_KEY_ALIAS',
  'MINTLENS_KEY_PASSWORD',
]) {
  if (!signing[key]) fail(`${key} is not set (looked in the environment and in ${signingFile}).`)
}
if (!existsSync(signing.MINTLENS_KEYSTORE_PATH)) fail(`Keystore not found at ${signing.MINTLENS_KEYSTORE_PATH}`)

const version = JSON.parse(readFileSync(join(root, 'app.json'), 'utf8')).expo.version
console.log(`MintLens ${version} release build`)
console.log(`  API endpoint: ${api || '(none built in)'}`)
console.log(`  Keystore:     ${signing.MINTLENS_KEYSTORE_PATH}`)

// ── 3. Native project in sync with app.json and the config plugins ────────────
if (!flag('--skip-prebuild')) run('npx', ['expo', 'prebuild', '-p', 'android', '--no-install'], { cwd: root })

// ── 4. Gradle ─────────────────────────────────────────────────────────────────
const env = { ...process.env, ...signing, NODE_ENV: 'production' }
if (api) env.EXPO_PUBLIC_API_BASE_URL = api
else delete env.EXPO_PUBLIC_API_BASE_URL
// An explicit relative path: cmd.exe does not search the working directory when NoDefaultCurrentDirectoryInExePath is set.
const gradle = process.platform === 'win32' ? '.\\gradlew.bat' : './gradlew'
const gradleOptions = { cwd: join(root, 'android'), env }
// The JavaScript bundle goes first, on its own. Bundled in the middle of a cold, parallel native
// build, Metro and the Hermes compiler have been seen to die with an access violation on Windows.
run(gradle, [':app:createBundleReleaseJsAndAssets', '--console=plain'], gradleOptions)
run(gradle, ['assembleRelease', '--console=plain'], gradleOptions)

const built = join(root, 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')
if (!existsSync(built)) fail(`Gradle finished but ${built} is missing`)
mkdirSync(join(root, 'dist'), { recursive: true })
const output = join(root, 'dist', `mintlens-v${version}.apk`)
copyFileSync(built, output)

// ── 5. Proof: signature, certificate, no secrets ──────────────────────────────
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
let certificate = null
if (sdk && existsSync(join(sdk, 'build-tools'))) {
  const tools = readdirSync(join(sdk, 'build-tools')).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const apksigner = join(
    sdk,
    'build-tools',
    tools[tools.length - 1],
    process.platform === 'win32' ? 'apksigner.bat' : 'apksigner',
  )
  const verify = spawnSync(`"${apksigner}"`, ['verify', '--print-certs', `"${output}"`], {
    shell: true,
    encoding: 'utf8',
  })
  if (verify.status !== 0) fail(`apksigner could not verify the APK:\n${verify.stdout}${verify.stderr}`)
  const digest = /SHA-256 digest:\s*([0-9a-f]{64})/i.exec(verify.stdout)
  if (/CN=Android Debug/i.test(verify.stdout)) fail('The APK is signed with the Android debug key.')
  if (digest) certificate = digest[1].toUpperCase().match(/.{2}/g).join(':')
}

const scan = runScan({ apk: output, expectInBundle: api || undefined })
if (scan.findings.length > 0) {
  console.error('\nSecret scan findings:')
  for (const finding of scan.findings) console.error(`  ✗ ${finding}`)
  fail('The build contains something that looks like a secret. Nothing was published; fix it and rebuild.')
}
if (api && scan.apk.bundleHasExpected === false) {
  fail(
    `The JavaScript bundle does not contain ${api}. Clear the Metro cache (android/app/build, node_modules/.cache) and rebuild.`,
  )
}

const bytes = statSync(output).size
const sha256 = createHash('sha256').update(readFileSync(output)).digest('hex')
console.log(`\n✓ ${output}`)
console.log(`  Size:        ${(bytes / 1024 / 1024).toFixed(1)} MB`)
console.log(`  SHA-256:     ${sha256}`)
if (certificate) {
  console.log(`  Signed by:   ${certificate}`)
  const wrangler = join(root, '..', 'mintlens-api', 'wrangler.toml')
  if (existsSync(wrangler) && !readFileSync(wrangler, 'utf8').includes(certificate)) {
    console.log(
      '  ! This certificate is not the ANDROID_CERT_SHA256 in mintlens-api/wrangler.toml: wallets will show the app as unverified.',
    )
  }
}
console.log(
  `  Secret scan: clean (${scan.apk.entries} packed files, ${scan.repo.scanned} repository files, ${scan.secretValuesChecked} local secret values${scan.machinePathsChecked ? ' and the folder paths of this machine' : ''} searched for)`,
)
