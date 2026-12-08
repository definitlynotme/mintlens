// Local development server: runs the Worker's fetch handler on plain Node (no Wrangler,
// no Cloudflare account). Node 22.18+ runs the TypeScript sources directly.
//
//   npm run dev            → http://127.0.0.1:8787
//   adb reverse tcp:8787 tcp:8787   (so an emulator / phone can reach it as localhost)
import { existsSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import worker, { handleRequest } from '../src/worker.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const KNOWN = [
  'COINGECKO_API_KEY',
  'COINGECKO_API_TIER',
  'COINGECKO_BASE_URL',
  'ALLOW_PUBLIC_FALLBACK',
  'SESSION_SECRET',
  'SOLANA_MAINNET_RPC',
  'SOLANA_DEVNET_RPC',
  'JUPITER_API_BASE',
  'JUPITER_API_KEY',
  'STAMP_RELAYER_SECRET_KEY',
  'SIWS_DOMAIN',
  'SOURCE_TIMEOUT_MS',
  'SKR_PERK_MIN_BALANCE',
]

function loadDevVars() {
  const env = {}
  const file = join(root, '.dev.vars')
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line)
      if (!match || line.trim().startsWith('#')) continue
      const value = match[2].replace(/^(['"])(.*)\1$/, '$2')
      if (value) env[match[1]] = value
    }
  }
  for (const key of KNOWN) if (process.env[key]) env[key] = process.env[key]
  return env
}

const env = loadDevVars()
const port = Number(process.env.PORT ?? 8787)
const host = process.env.HOST ?? '127.0.0.1'
const pending = new Set()
const execution = {
  waitUntil(work) {
    const tracked = Promise.resolve(work).catch(() => undefined).finally(() => pending.delete(tracked))
    pending.add(tracked)
  },
}

const server = http.createServer(async (req, res) => {
  const started = Date.now()
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const headers = new Headers()
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(key, value)
    }
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
    const request = new Request(`http://${req.headers.host ?? `${host}:${port}`}${req.url}`, {
      method: req.method,
      headers,
      body: hasBody ? Buffer.concat(chunks) : undefined,
    })
    const response = await handleRequest(request, env, undefined, execution)
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(Buffer.from(await response.arrayBuffer()))
    console.log(`${req.method} ${req.url} → ${response.status} (${Date.now() - started} ms)`)
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'dev server error' }))
    console.error(error)
  }
})

server.listen(port, host, () => {
  const tier = env.COINGECKO_API_KEY ? (env.COINGECKO_API_TIER ?? 'analyst') : 'keyless (GeckoTerminal public fallback)'
  console.log(`mintlens-api dev server listening on http://${host}:${port}`)
  console.log(`CoinGecko tier: ${tier}`)
  if (!env.SESSION_SECRET) console.log('SESSION_SECRET not set — using the insecure development default.')
})

// Emulate the Worker cron trigger.
setInterval(() => {
  worker.scheduled(null, env, execution).catch(() => undefined)
}, 5 * 60_000).unref()
