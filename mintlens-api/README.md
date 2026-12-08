# mintlens-api

The MintLens backend: a Cloudflare Worker that sits between the app and CoinGecko.

It exists for one rule of the track: **no API key in the app**. The CoinGecko key is a Worker secret; the app only ever sees this Worker's public URL. Everything else it does follows from being in that position: it runs the risk engine, caches and rate-limits to protect the CoinGecko quota, evaluates watchdog alerts on a schedule, verifies Sign In With Solana, and builds the transactions the wallet signs.

No runtime dependencies. Plain TypeScript on Web APIs, run directly by Node 22.18+ in development and by `workerd` in production.

## Quick start

```bash
cp .dev.vars.example .dev.vars   # optional: add a CoinGecko key and a SESSION_SECRET
npm test                         # 70 tests, no network, no key
npm run dev                      # http://127.0.0.1:8787
```

Reach it from a device or emulator with `adb reverse tcp:8787 tcp:8787`.

With no `COINGECKO_API_KEY` the dev server answers from GeckoTerminal's public API (about 30 calls a minute, core endpoints only). That mode is for trying things locally: `wrangler.toml` sets `ALLOW_PUBLIC_FALLBACK = "false"`, so production never runs keyless.

## Deploy

```bash
npx wrangler login
npx wrangler kv namespace create ALERTS_KV      # paste the id into wrangler.toml and uncomment the block
npx wrangler secret put COINGECKO_API_KEY       # required
npx wrangler secret put SESSION_SECRET          # required: any long random string
npx wrangler deploy
```

`GET /v1/health` on the deployed URL reports the data tier and which features are live, and never the key.

`GET /v1/health/rpc` shows which Solana RPC endpoints the deployment can actually reach. Public RPC endpoints meter or block by IP address, and a Worker shares its outgoing addresses with every other Worker, so they can refuse a deployment that works fine from a laptop. Measured from a deployed Worker in December 2026: the `solana.com` endpoints answer 403 on both clusters and the keyless devnet fallback answers 429, while PublicNode answers on mainnet. Mainnet reads therefore work out of the box, but **verdict stamps on devnet need a keyed devnet endpoint** (a free plan from any RPC provider is enough):

```bash
npx wrangler secret put SOLANA_DEVNET_RPC       # needed for stamps on Workers: a devnet RPC URL from any provider
npx wrangler secret put SOLANA_MAINNET_RPC      # optional: private mainnet RPC URL (on-chain cross-checks, wallet balances)
```

Configured endpoints are tried first. The public ones stay behind them, and an endpoint that fails is moved to the back of the queue for a minute.

## Configuration

| Name                                      | Kind                    | Purpose                                                                                                                                                |
| ----------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `COINGECKO_API_KEY`                       | secret                  | CoinGecko key. Analyst unlocks holders, top traders, liquidity events, wallet PnL, megafilter and RWA tickers; a Demo key still powers the core X-Ray. |
| `COINGECKO_API_TIER`                      | var                     | `analyst` (default) or `demo`. If it does not match the key, the Worker reads CoinGecko's error code and switches.                                     |
| `SESSION_SECRET`                          | secret                  | HMAC key for SIWS nonces, session tokens and stamp tickets.                                                                                            |
| `ALERTS_KV`                               | KV binding              | Persistent watchdog rules and events. Without it they live in memory.                                                                                  |
| `ALLOW_PUBLIC_FALLBACK`                   | var                     | `false` in production: refuse to serve keyless public data.                                                                                            |
| `ANDROID_PACKAGE`, `ANDROID_CERT_SHA256`  | var                     | Served at `/.well-known/assetlinks.json` so wallets can verify the released APK against this origin. The fingerprint is public.                        |
| `STAMP_RELAYER_SECRET_KEY`                | secret, optional        | Devnet fee relayer for gasless verdict stamps. `npm run keygen:relayer` prints a fresh keypair; fund the address at https://faucet.solana.com.         |
| `SOLANA_MAINNET_RPC`, `SOLANA_DEVNET_RPC` | secret or var, optional | Comma-separated RPC URLs, tried first; the public endpoints stay behind them as a fallback. A keyed provider is the reliable choice on Workers.        |
| `JUPITER_API_BASE`, `JUPITER_API_KEY`     | optional                | Jupiter endpoint for swap quotes. Defaults to the free `lite-api.jup.ag`.                                                                              |
| `SIWS_DOMAIN`                             | var, optional           | Domain named in the sign-in message. Defaults to the host the API is served from.                                                                      |
| `SOURCE_TIMEOUT_MS`                       | var, optional           | How long optional data sources may take before a response is sent without them (default 4500).                                                         |
| `SKR_PERK_MIN_BALANCE`                    | var, optional           | SKR balance that raises the watchdog limit from 5 to 25 (default 100).                                                                                 |

Secrets are never written to `wrangler.toml`. `.dev.vars` is gitignored.

## API

All responses are JSON with CoinGecko and GeckoTerminal attribution included.

### Market data

| Route                                                | Returns                                                                                                                                                                                   |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/health`                                     | Status, data tier, feature flags.                                                                                                                                                         |
| `GET /v1/health/rpc`                                 | Operator diagnostics: which Solana RPC endpoints this deployment can reach (hosts only) and why sponsored stamps are or are not on offer.                                                 |
| `GET /v1/xray/:mint`                                 | The full X-Ray: identity, market, pools, order flow, holders, top traders, liquidity events, whale trades, contract safety, the risk result with every check, and which sources answered. |
| `GET /v1/ohlcv/:mint?range=1H\|6H\|1D\|1W\|1M&pool=` | Candles, oldest first, for the deepest pool or the one given.                                                                                                                             |
| `GET /v1/radar?duration=5m\|1h\|6h\|24h`             | Trending, just-launched and vetted pools with quick-risk flags, tokenized stocks, SKR spotlight.                                                                                          |
| `GET /v1/rwa/:id`                                    | Tokenized-asset detail: tokens per chain, Solana listings, tickers, premium or discount.                                                                                                  |
| `GET /v1/search?q=`                                  | Tokens by name, ticker or address.                                                                                                                                                        |
| `GET /v1/wallet/:address`                            | Wallet audit: holdings with a quick risk verdict each, value at risk, PnL, SKR balance, Seeker Genesis Token.                                                                             |

### Wallet session and watchdogs

| Route                                                                                   |                                                                                                                                                          |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/auth/nonce`                                                                    | A Sign In With Solana challenge bound to this origin (five minutes, single use).                                                                         |
| `POST /v1/auth/siws`                                                                    | Verifies the Ed25519 signature over that exact message and returns a seven-day session token.                                                            |
| `GET /v1/alerts` · `POST /v1/alerts` · `PATCH /v1/alerts/:id` · `DELETE /v1/alerts/:id` | The wallet's watchdog rules. Types: `PRICE_ABOVE`, `PRICE_BELOW`, `LIQUIDITY_DROP_PCT`, `TOP10_ABOVE_PCT`, `SELL_PRESSURE_ABOVE_PCT`, `VERDICT_WORSENS`. |
| `POST /v1/alerts/check`                                                                 | Evaluates the wallet's rules now. The cron trigger does the same for every wallet every five minutes.                                                    |
| `GET /v1/alerts/events?since=`                                                          | Fired alerts, for the app to turn into notifications.                                                                                                    |
| `POST /v1/alerts/test`                                                                  | Fires a sample alert through the real pipeline.                                                                                                          |

### Transactions

| Route                    |                                                                                                                                                                             |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/swap/quote`     | Jupiter quote plus the MintLens guard: verdict, price impact, trade size against pool depth, slippage derived from liquidity, and whether an explicit override is required. |
| `POST /v1/swap/build`    | The swap transaction for the wallet to sign. High-risk tokens need the override flag.                                                                                       |
| `POST /v1/stamp/prepare` | A Memo transaction carrying the verdict. Fee-sponsored on devnet when the relayer is funded, otherwise paid by the user.                                                    |
| `POST /v1/stamp/submit`  | Sponsored path only: checks that the signed transaction is exactly the one prepared and carries the wallet's signature, co-signs as fee payer and sends it.                 |

### Pages

`/` landing page, `/privacy`, `/terms`, `/icon.png` (the app identity icon wallets show), `/.well-known/assetlinks.json`.

## How it protects the quota

- **Caching per endpoint**, from 30 seconds for prices to 15 minutes for holder history, with identical in-flight requests shared.
- **Deadlines on optional sources.** The verdict needs the token, its info and its pools. Holders, traders, liquidity events and trades get `SOURCE_TIMEOUT_MS`; if they miss it, the response goes out without them and says so. The slow call is not abandoned: it finishes in the background and is cached, the app asks again a few seconds later, and until a fresh answer is in the previous one (at most 15 minutes past its expiry) is used.
- **Plan awareness.** Analyst-only endpoints are not called on a Demo key, and a wrong tier setting is detected from CoinGecko's error code and corrected.
- **Client rate limits** per IP, separate for reads and writes.
- **Incomplete is not safe.** When a core source is rate-limited the scan is marked incomplete, capped at Caution and not cached, and watchdogs ignore it.

## Layout

```
src/worker.ts     routing, rate limiting, cron entry
src/upstream.ts   CoinGecko client: tiers, caching, in-flight sharing, error mapping
src/xray.ts       X-Ray assembly and OHLCV
src/scoring.ts    the risk engine
src/market.ts     radar, tokenized assets, search
src/wallet.ts     wallet audit
src/alerts.ts     watchdog rules, evaluation, events
src/auth.ts       SIWS challenge, verification, sessions
src/stamp.ts      verdict Memo transactions and the devnet relayer
src/swap.ts       Jupiter quote, guard, transaction
src/solana.ts     base58, Ed25519, transaction encoding, RPC
src/contract.ts   request and response types, shared with the app
test/             node:test suites with CoinGecko response fixtures
```

Data provided by [CoinGecko](https://www.coingecko.com/en/api). On-chain data provided by [GeckoTerminal](https://www.geckoterminal.com).
