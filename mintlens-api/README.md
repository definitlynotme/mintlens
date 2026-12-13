# mintlens-api

The MintLens backend: a Cloudflare Worker that sits between the app and CoinGecko.

It exists for one rule of the track: **no API key in the app**. The CoinGecko key is a Worker secret; the app only ever sees this Worker's public URL. Everything else it does follows from being in that position: it runs the risk engine, caches and rate-limits to protect the CoinGecko quota, evaluates watchdog alerts on a schedule, verifies Sign In With Solana, and builds the transactions the wallet signs.

No runtime dependencies. Plain TypeScript on Web APIs, run directly by Node 22.18+ in development and by `workerd` in production.

## Quick start

```bash
cp .dev.vars.example .dev.vars   # add a CoinGecko key, and a SESSION_SECRET for sign-in, watchdogs, stamps and swaps
npm test                         # 342 tests, no network, no key
npm run dev                      # http://127.0.0.1:8787
```

Reach it from a device or emulator with `adb reverse tcp:8787 tcp:8787`.

With no `COINGECKO_API_KEY` the Worker calls CoinGecko without a key, and when that is refused, GeckoTerminal's public API (about 30 calls a minute, core endpoints only). That mode is for trying things locally. `wrangler.toml` sets `ALLOW_PUBLIC_FALLBACK = "false"`, which turns the GeckoTerminal step off in production. It does not make the key optional: after a deploy, check that `GET /v1/health` reports the tier as `analyst` (or `demo`), not `keyless`.

## Deploy

```bash
npx wrangler login
npx wrangler kv namespace create ALERTS_KV      # put its id in wrangler.toml, in place of the one there
npx wrangler secret put COINGECKO_API_KEY       # required
npx wrangler secret put SESSION_SECRET          # required: any long random string
npx wrangler deploy
```

`GET /v1/health` on the deployed URL reports the data tier and which features are live, and never the key. `features.sessions` is false while `SESSION_SECRET` is missing; sign-in, watchdogs, stamps and swaps then answer 503.

`GET /v1/health/rpc` shows which Solana RPC endpoints the deployment can actually reach. Public RPC endpoints meter or block by IP address, and a Worker shares its outgoing addresses with every other Worker, so they can refuse a deployment that works fine from a laptop. Measured from a deployed Worker in December 2026: the `solana.com` endpoints answer 403 on both clusters and the keyless devnet fallback answers 429, while PublicNode answers on mainnet. Mainnet reads therefore work out of the box, but **verdict stamps on devnet need a keyed devnet endpoint** (a free plan from any RPC provider is enough):

```bash
npx wrangler secret put SOLANA_DEVNET_RPC       # needed for stamps on Workers: a devnet RPC URL from any provider
npx wrangler secret put SOLANA_MAINNET_RPC      # optional: private mainnet RPC URL (on-chain cross-checks, wallet balances)
```

Configured endpoints are tried first. The public ones stay behind them, and an endpoint that fails is moved to the back of the queue for a minute.

## Configuration

| Name                                      | Kind                    | Purpose                                                                                                                                                                       |
| ----------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COINGECKO_API_KEY`                       | secret                  | CoinGecko key. Analyst unlocks holders, top traders, liquidity events, wallet PnL, megafilter and RWA tickers; a Demo key still powers the core X-Ray.                        |
| `COINGECKO_API_TIER`                      | var                     | `analyst` (default) or `demo`. If it does not match the key, the Worker reads CoinGecko's error code and switches.                                                            |
| `SESSION_SECRET`                          | secret                  | HMAC key for SIWS nonces, session tokens, stamp tickets and swap quotes. Required: there is no built-in default, and without it those features answer 503 `sessions_unavailable`. |
| `ALERTS_KV`                               | KV binding              | Persistent watchdog rules, events and the shared readings snapshot. Without it they live in memory. See [Watchdogs on the KV free plan](#watchdogs-on-the-kv-free-plan).      |
| `ALLOW_PUBLIC_FALLBACK`                   | var                     | `false` in production: never fall back to GeckoTerminal's public API.                                                                                                         |
| `ANDROID_PACKAGE`, `ANDROID_CERT_SHA256`  | var                     | Served at `/.well-known/assetlinks.json` so wallets can verify the released APK against this origin. The fingerprint is public.                                               |
| `STAMP_RELAYER_SECRET_KEY`                | secret, optional        | Devnet fee relayer for gasless verdict stamps. `npm run keygen:relayer` prints a fresh keypair; fund the address at https://faucet.solana.com.                                |
| `STAMP_GLOBAL_DAILY_CAP`                  | var, optional           | Sponsored stamps per UTC day across all wallets (default 200). Each wallet also gets at most 12 a day.                                                                        |
| `SOLANA_MAINNET_RPC`, `SOLANA_DEVNET_RPC` | secret or var, optional | Comma-separated RPC URLs, tried first; the public endpoints stay behind them as a fallback. A keyed provider is the reliable choice on Workers.                               |
| `JUPITER_API_BASE`, `JUPITER_API_KEY`     | optional                | Jupiter endpoint for swap quotes. Defaults to the free `lite-api.jup.ag`.                                                                                                     |
| `SIWS_DOMAIN`                             | var, optional           | Domain named in the sign-in message. Defaults to the host the API is served from.                                                                                             |
| `SOURCE_TIMEOUT_MS`                       | var, optional           | How long optional data sources may take before a response is sent without them (default 4500).                                                                                |
| `COINGECKO_RATE_PER_MIN`                  | var, optional           | CoinGecko calls per minute each Worker isolate allows itself. Defaults to 250 on the Analyst plan and to no limit on other tiers.                                              |
| `SKR_PERK_MIN_BALANCE`                    | var, optional           | SKR balance that raises the watchdog limit from 5 to 25 (default 100).                                                                                                        |

Secrets are never written to `wrangler.toml`. `.dev.vars` is gitignored.

## API

All responses are JSON with CoinGecko and GeckoTerminal attribution included. Errors are `{ "error": "...", "code": "..." }`; the codes clients act on are [listed below](#error-codes).

### Market data

| Route                                                | Returns                                                                                                                                                                                   |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/health`                                     | Status, data tier, feature flags (`sessions`, `swap`, `sponsoredStamps`, ...).                                                                                                            |
| `GET /v1/health/rpc`                                 | Operator diagnostics: which Solana RPC endpoints this deployment can reach (hosts only) and why sponsored stamps are or are not on offer.                                                 |
| `GET /v1/xray/:mint`                                 | The full X-Ray: identity, market, pools, order flow, holders, top traders, liquidity events, whale trades, contract safety, the risk result with every check, and which sources answered. An incomplete scan is sent with `Cache-Control: no-store`. A pool address answers 404 with `pool: { mint, symbol }`, the token that pool trades. Before CoinGecko publishes a new token's own liquidity, `market.poolReserveUsd` sums its pool reserves (complete pool lists only): an upper bound that can mark the token as thin, the same way the Radar card does, but never stands in for `liquidityUsd`. |
| `GET /v1/xray/:mint/extra`                           | Three checks outside the score (`scored: false`): live Jupiter exit quote (`sellProbe`, `$100` or `$25` on `<$2.5K` pools to USDC, returning `ok`, `unsellable`, or `not_checked`; routing quote, not on-chain VM execution), main-pool LP pullability (`exit`: PumpSwap on-chain LP counter/burn/creator holdings or CoinGecko `locked_liquidity_percentage`), and homoglyph-folding same-ticker copycat ranking (`lookalikes`). Pool results last 60 s (10 min for locked, withdrawn and curve), ticker candidates 10 min, exit quotes 60 s and complete responses 60 s. Partial chain reads and missing checks use `no-store`. |
| `GET /v1/resolve-post?url=`                          | Allowlisted X/Twitter post URL resolver (FxTwitter with Twitter oEmbed fallback, 5 min cache, rate-limited 30/min) so sharing a post link from Android's X app extracts contract addresses, pool links, or `$ticker`s. |
| `GET /v1/ohlcv/:mint?range=1H\|6H\|1D\|1W\|1M&pool=` | Candles, oldest first, for the deepest pool or the one given.                                                                                                                             |
| `GET /v1/radar?duration=5m\|1h\|6h\|24h`             | Trending, just-launched and vetted pools (listed on CoinGecko, good GT Score, socials, at least $200K in the pool) with quick-risk flags, tokenized stocks, SKR spotlight. `vettedState` says why the vetted list is missing; 503 when trending and new pools both failed. |
| `GET /v1/rwa/:id`                                    | Tokenized-asset detail: tokens per chain, Solana listings with each token's premium or discount to CoinGecko's reference price, and where it trades (`venuesState` says why that list is missing). |
| `GET /v1/search?q=`                                  | Tokens by name, ticker, mint or pool address. Addresses match in any case (DexScreener share links lowercase them): `addressMatch` says whether the query is a token or a pool, with the addresses correctly cased, and `hits[0]` is that token (for a pool, the side that is not SOL or a stablecoin, with the pool as `topPool`). An address that matches nothing returns no hits, unless it is a valid mixed-case address CoinGecko does not know yet. Tickers match without a cashtag, punctuation or case, so `WIF`, `wif` and `$WIF` all put dogwifhat (`$WIF`) first; a leading `$` is not sent upstream. |
| `GET /v1/wallet/:address`                            | Wallet audit: holdings with a quick risk verdict each, value at risk, PnL, SKR balance. `source` says whether balances came from CoinGecko or Solana RPC; `balancesState` and `pnlState` say why a CoinGecko part is missing. On the Solana RPC path up to 60 mints are priced (SOL, then majors such as USDC, JUP and liquid-staking SOL, then the largest balances); the rest are listed unpriced and counted in `holdingsCount` and `unpricedCount`. |
| `GET /v1/seeker/:wallet`                             | Server-side Seeker Genesis Token and `.skr` name lookup (cached when present; also warmed on SIWS sign-in). |
| `GET /v1/track-record` · `/card` · `/method` · `/samples` · `/samples.csv` · `/commitments` | Live prospective accuracy benchmark: summary report, compact in-app card, canonical frozen Method v1 JSON (`X-Content-SHA256`), raw daily JSON/CSV exports, and hourly Solana devnet commitment index/canonical bytes. Independently verifiable with `node scripts/verify-commitment.mjs <YYYY-MM-DDTHH>`. |

`SourceState` values: `ok`, `plan_restricted` (this server's CoinGecko plan lacks the endpoint), `rate_limited` and `unavailable` (did not answer this time, worth a retry), `not_found`, `not_tracked`, `skipped`.

### Wallet session and watchdogs

| Route                                                                                   |                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/auth/nonce`                                                                    | A Sign In With Solana challenge bound to this origin (five minutes, single use).                                                                                                                                                                                      |
| `POST /v1/auth/siws`                                                                    | Verifies the Ed25519 signature over that exact message and returns a seven-day session token.                                                                                                                                                                         |
| `GET /v1/alerts` · `POST /v1/alerts` · `PATCH /v1/alerts/:id` · `DELETE /v1/alerts/:id` | The wallet's watchdog rules. Types: `PRICE_ABOVE`, `PRICE_BELOW`, `LIQUIDITY_DROP_PCT`, `TOP10_ABOVE_PCT`, `SELL_PRESSURE_ABOVE_PCT`, `VERDICT_WORSENS`. A copy of an existing rule answers 409 `duplicate_alert`; a condition that is already true answers 409 `condition_already_met` with the current value. A sixth rule needs the SKR balance, and answers 503 `skr_unverified` when Solana cannot be read. |
| `POST /v1/alerts/check`                                                                 | Evaluates the wallet's rules now. The cron trigger does the same for every wallet: prices and liquidity every five minutes, scan-based rules every fifteen.                                                                                                           |
| `GET /v1/alerts/events?since=`                                                          | Fired alerts, for the app to turn into notifications.                                                                                                                                                                                                                 |
| `POST /v1/alerts/test`                                                                  | Fires a sample alert through the real pipeline.                                                                                                                                                                                                                       |

### Transactions

| Route                    |                                                                                                                                                                                                                  |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/swap/quote`     | Jupiter quote plus the MintLens guard: verdict, price impact, trade size against pool depth, slippage derived from liquidity, and whether an explicit override is required. The quote is sealed with an HMAC. |
| `POST /v1/swap/build`    | The swap transaction for the wallet to sign. The quote must come back exactly as `/v1/swap/quote` issued it, within five minutes, and high-risk tokens need the override flag.                                 |
| `POST /v1/stamp/prepare` | A Memo transaction carrying the verdict. Fee-sponsored on devnet when the relayer is funded, otherwise paid by the user.                                                                                         |
| `POST /v1/stamp/submit`  | Sponsored path only: checks that the signed transaction is exactly the one prepared and carries the wallet's signature, co-signs as fee payer and sends it. At most 12 sponsored stamps per wallet and 200 in all per UTC day. |

### Error codes

| Status | `code`                  | Meaning                                                                                       |
| ------ | ----------------------- | --------------------------------------------------------------------------------------------- |
| 403    | `stamp_edited`          | The wallet modified a sponsored stamp outside the allowed compute-budget bounds; relayer refused to co-sign. |
| 403    | `quote_tampered`        | The swap quote was edited after `/v1/swap/quote`, or was not issued by this server. Re-quote. |
| 409    | `duplicate_alert`       | The same watchdog already exists.                                                             |
| 409    | `condition_already_met` | The watchdog would fire at once; the message gives the current value.                         |
| 410    | `quote_expired`         | The swap quote is more than five minutes old. Re-quote.                                       |
| 413    | `body_too_large`        | Request bodies are capped at 64 KB.                                                           |
| 429    | `client_rate_limited`   | This server's own per-device limit; `Retry-After` says when to try again.                     |
| 429    | `stamp_quota`           | No sponsored stamps left today: stamp with your own SOL.                                      |
| 503    | `rate_limited`          | CoinGecko is rate-limiting this server.                                                       |
| 503    | `upstream_unavailable`  | A source the response cannot do without did not answer.                                       |
| 503    | `storage_unavailable`   | Watchdog storage did not answer. Try again shortly.                                           |
| 503    | `skr_unverified`        | The SKR balance needed for more than five watchdogs could not be read.                        |
| 503    | `sessions_unavailable`  | `SESSION_SECRET` is not configured on this server.                                            |

### Pages

`/` landing page, `/token/:mint` live X-Ray preview & Android App Link fallback, `/track-record` live prospective accuracy report (with `$5K+` calibration and full-sample calibration), `/privacy`, `/terms`, `/icon.png` (the app identity icon wallets show), `/.well-known/assetlinks.json`.

## How it protects the quota

- **Caching per endpoint**, from 30 seconds for prices to 15 minutes for holder history, with identical in-flight requests shared.
- **Deadlines on optional sources.** The verdict needs the token, its info and its pools. Holders, traders, liquidity events and trades get `SOURCE_TIMEOUT_MS`; if they miss it, the response goes out without them and says so. The slow call is not abandoned: it finishes in the background and is cached, the app asks again a few seconds later, and until a fresh answer is in the previous one (at most 15 minutes past its expiry) is used.
- **Plan awareness.** Analyst-only endpoints are not called on a Demo key, and a wrong tier setting is detected from CoinGecko's error code and corrected.
- **A token bucket** keeps each isolate under the plan's per-minute limit (250 a minute on Analyst; `COINGECKO_RATE_PER_MIN` changes it). When the bucket is empty a call waits up to 1.5 seconds, then the last good copy is served or the source is reported as rate-limited.
- **Backing off.** For 15 seconds after a 429 from CoinGecko, any request the isolate has a cached copy for is answered from that copy instead of asking again.
- **Negative cache.** An address CoinGecko does not know is remembered for a minute, so retries and typos do not spend calls.
- **Client rate limits** per IP, separate for reads and writes, plus at most 20 different tokens X-Rayed per IP per minute. They answer 429 `client_rate_limited`, which the app can tell apart from CoinGecko's `rate_limited`.
- **Incomplete is not safe.** When a core source is rate-limited the scan is marked incomplete, capped at Caution and not cached. The verdict watchdog acts on an incomplete scan only when it already reads High risk.

## Watchdogs on the KV free plan

Workers KV's free plan allows 1,000 writes a day, so the watchdog writes only when something changes.

- **Edge-triggered rules.** A price, top-10 or sell-pressure alert fires once, then re-arms only after the value moves back past a band (2% for prices, 2 or 5 points for the shares) and at least an hour has passed. A liquidity alert measures the drop from a baseline: it fires, resets the baseline, and raises it when liquidity grows by 25%. A verdict alert fires when the verdict gets worse and then watches from that verdict; a better verdict on a complete scan two or more hours later becomes the new baseline. Repeat liquidity and verdict alerts are at least 30 minutes apart.
- **Cadence.** The cron runs every five minutes for up to 150 wallets, rotating when there are more. Each round prices up to 90 watched tokens in three batched calls. Every third round, fresh scans for up to two tokens feed the top-10, sell-pressure and verdict rules. The readings are shared through one snapshot key, written once per scan round (about 96 writes a day).
- **Writes only on change.** A check that fires nothing and changes no rule writes nothing. A wallet's last-seen day is kept in key metadata (at most one write a day), and a wallet not seen for 14 days is paused until the app opens again. Pausing costs no reads, because `list` returns the metadata.
- **Concurrent edits.** Every write re-reads the wallet's rules and merges by id, so the cron does not undo a rule added or deleted meanwhile. KV is eventually consistent (about a minute), so two writes inside that window can still lose one change; a Durable Object would close that gap.
- **When KV fails.** Rule changes answer 503 `storage_unavailable`. Alerts that fired are held in the isolate for six hours and merged in when the wallet next reads its events.

## Layout

```
src/worker.ts      routing, rate limiting, cron entry
src/upstream.ts    CoinGecko client: tiers, caching, in-flight sharing, rate limiting, error mapping
src/xray.ts        X-Ray assembly, extra checks and OHLCV
src/scoring.ts     the risk engine
src/lp.ts          PumpSwap on-chain LP burn/creator check and CoinGecko lock checks
src/lookalike.ts   homoglyph-folding same-ticker copycat ranking
src/sell-probe.ts  live Jupiter test-sell simulation (token -> USDC)
src/post.ts        allowlisted X/Twitter post URL resolver for Android share intent
src/trackrecord.ts prospective accuracy sampler, 24h/72h outcome evaluator and hourly Solana devnet commitments
src/seeker.ts      Seeker Genesis Token & .skr domain server-side verification and alert tiering
src/market.ts      radar, tokenized assets, search
src/wallet.ts      wallet audit
src/alerts.ts      watchdog rules, evaluation, events, the cron round
src/store.ts       Cloudflare KV with metadata, or an in-memory map in development
src/auth.ts        SIWS challenge, verification, sessions
src/stamp.ts       verdict Memo transactions, the devnet relayer, bounded fee-edit checks and daily quota
src/swap.ts        Jupiter quote, guard, CoinGecko fair-price check, sealed quotes, transaction
src/solana.ts      base58, Ed25519, transaction encoding, RPC
src/contract.ts    request and response types, shared with the app
scripts/           relayer keygen and independent on-chain commitment verifier (verify-commitment.mjs)
test/              node:test suites (342 tests) with CoinGecko response fixtures
```

Data provided by [CoinGecko](https://www.coingecko.com/en/api). On-chain data provided by [GeckoTerminal](https://www.geckoterminal.com).
