# MintLens

**Know before you ape.** Paste, scan or share any Solana token on your Seeker and get a rug-risk verdict in seconds, built on CoinGecko on-chain data and signed with your own wallet.

Built for the Superteam Earn track **"Seeker Mobile Apps with CoinGecko Data"**.

[![CI](https://github.com/definitlynotme/mintlens/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/definitlynotme/mintlens/actions/workflows/ci.yml)

|                 X-Ray verdict                  |             A pool drained hours earlier              |                  Radar                  |                     Wallet audit                      |
| :--------------------------------------------: | :---------------------------------------------------: | :-------------------------------------: | :---------------------------------------------------: |
| ![X-Ray verdict](docs/screenshots/01-xray.png) | ![High-risk token](docs/screenshots/02-high-risk.png) | ![Radar](docs/screenshots/03-radar.png) | ![Wallet audit](docs/screenshots/04-wallet-audit.png) |

- **Install:** [`mintlens-v1.0.0.apk`](https://github.com/definitlynotme/mintlens/releases/download/v1.0.0/mintlens-v1.0.0.apk), the signed release APK from the [Releases page](https://github.com/definitlynotme/mintlens/releases/latest) (arm64-v8a for Seeker and phones, x86_64 for emulators)
- **Demo video (2:46):** watch it at <https://definitlynotme.github.io/mintlens/#demo>, or download [`MintLens-demo.mp4`](https://github.com/definitlynotme/mintlens/releases/download/v1.0.0/MintLens-demo.mp4) from the same release
- **Live API:** <https://mintlens-api.mark-wexler.workers.dev> — the release APK is built against it; [`/v1/health`](https://mintlens-api.mark-wexler.workers.dev/v1/health) shows what is switched on
- **Code:** the app in [`mintlens/`](mintlens/); the backend, a Cloudflare Worker, in [`mintlens-api/`](mintlens-api/)

---

## The problem

Long-tail tokens reach people on their phone: a contract address in a Telegram chat, a link under a post on X, a QR code at a meetup. The decision to buy is made in the next thirty seconds, in a wallet app, with no research. Desktop dashboards answer the question too late.

MintLens puts the answer between the link and the buy button.

## What it does

|                   |                                                                                                                                                                                                                                                                                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **X-Ray**         | One screen per token: a 0–100 score and a Low risk / Caution / High risk verdict, with every reason behind it. Liquidity depth and age, mint and freeze authority read from the chain, holder concentration, buy/sell pressure, liquidity being pulled, whale trades, top-trader exits, GeckoTerminal trust score, Token-2022 extensions. |
| **Three ways in** | Share any post, message or link to MintLens from another app. Scan a QR code or a Solana Pay request. Paste an address, a `.skr` name or a `$ticker`.                                                                                                                                                                                     |
| **Radar**         | Trending and just-launched Solana pools with a quick-risk flag on every row, tokenized stocks with their premium or discount, and a live SKR spotlight.                                                                                                                                                                                   |
| **Watchdogs**     | Rules that keep watching after you close the app: price above/below, liquidity drop, whale concentration, sell pressure, verdict getting worse. Alerts arrive as notifications and open the X-Ray.                                                                                                                                        |
| **Guarded swap**  | A Jupiter swap that runs the risk check first: price impact, your trade against pool depth, slippage set from liquidity, and a hard stop you must read through for high-risk tokens. Signed in your own wallet.                                                                                                                           |
| **Verdict stamp** | Sign the verdict onto Solana as a Memo transaction: a permanent receipt of what you knew before you bought.                                                                                                                                                                                                                               |
| **Wallet audit**  | Which of the tokens in a wallet could actually be sold. Your own wallet after connecting, or any address or `.skr` name before you copy-trade it.                                                                                                                                                                                         |

A verdict is something you can feel: each one has its own haptic pattern, so the answer arrives before you have read a word.

## Try it in five minutes

You need Android (a Seeker, any Android 7+ phone, or an emulator) and a wallet that speaks Mobile Wallet Adapter. On an emulator use the official [Solana Fake Wallet](https://github.com/solana-mobile/mobile-wallet-adapter/releases).

1. Install the APK from the [Releases page](https://github.com/definitlynotme/mintlens/releases/latest): `adb install mintlens-v1.0.0.apk`
2. Open MintLens and tap **SKR · Seeker** under "Try one". That is a full X-Ray with no wallet needed.
3. **Connect:** Me tab → _Connect with Mobile Wallet Adapter_ → approve in your wallet.
4. **Sign a message:** _Sign in with Solana_. The wallet signs a Sign In With Solana message; the API verifies the Ed25519 signature and opens a session for your watchdogs.
5. **Sign a transaction:** open any token → _Stamp_ → _Sign with wallet_. The verdict is written on-chain as a Memo and linked to the explorer. The app starts on **devnet**, so this costs nothing real ([devnet faucet](https://faucet.solana.com)).
6. **Watch it:** open any token → _Watch_ → pick a rule. Watchdogs tab → _Send test alert_ shows the notification path end to end.
7. **Share to it:** in any app, select text that contains a token address or a DEX link → Share → MintLens.

Swaps settle on mainnet only. Switch the network in Settings when you want a real one; the risk check and the quote work on either network.

## Only on a phone

- **Share target and text selection.** MintLens is in the Android share sheet and the text-selection menu. The address never has to be copied.
- **Camera.** QR codes and Solana Pay requests go straight to a verdict; a plain SOL request audits the recipient wallet instead.
- **Haptics.** Three distinct patterns for the three verdicts.
- **Notifications and background work.** Watchdogs are evaluated on the server every five minutes and collected by a background task, so the phone buzzes when a pool is being drained.
- **The wallet is already in your pocket.** Connect, sign in, stamp and swap all go through Mobile Wallet Adapter to Seed Vault or any installed wallet. No seed phrase, no browser extension, no account.

## How the CoinGecko API is used

CoinGecko is the only market-data source. Every number on every screen comes from it, and the risk engine is a deterministic function of its responses plus two facts read from the chain. Nineteen endpoints are in use:

| CoinGecko endpoint                                          | What MintLens does with it                                                                                                                       |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/onchain/networks/solana/tokens/{address}`                 | Price, FDV, market cap, 24h volume, supply. The basis of every X-Ray.                                                                            |
| `/onchain/networks/solana/tokens/{address}/info`            | GeckoTerminal trust score and its five components, holder count and distribution, honeypot flag, authorities, socials, CoinGecko listing status. |
| `/onchain/networks/solana/tokens/{address}/pools`           | Every pool for the token: depth, age, DEX, buy/sell counts per window, community reports. Drives the liquidity, age and sell-pressure checks.    |
| `/onchain/networks/solana/tokens/{address}/top_holders` ¹   | Top-holder table with PnL; whale concentration check.                                                                                            |
| `/onchain/networks/solana/tokens/{address}/holders_chart` ¹ | Seven-day holder trend: is the holder base growing or leaving.                                                                                   |
| `/onchain/networks/solana/tokens/{address}/top_traders` ¹   | The most profitable wallets and whether they are still in ("smart money" check).                                                                 |
| `/onchain/networks/solana/pools/{pool}/liquidity_events` ¹  | Liquidity adds and removes: the rug-pull early warning and the liquidity-drain watchdog.                                                         |
| `/onchain/networks/solana/pools/{pool}/trades`              | Whale tape: the largest recent trades in the deepest pool.                                                                                       |
| `/onchain/networks/solana/pools/{pool}/ohlcv/{timeframe}`   | The price and volume chart (1H to 1M).                                                                                                           |
| `/onchain/networks/solana/trending_pools`                   | Radar → Trending (5m, 1h, 6h, 24h).                                                                                                              |
| `/onchain/networks/solana/new_pools`                        | Radar → Just launched.                                                                                                                           |
| `/onchain/pools/megafilter` ¹                               | Radar → Vetted: trending pools with a good GT score, a CoinGecko listing, socials and real liquidity.                                            |
| `/onchain/search/pools`                                     | Search by name or `$ticker`.                                                                                                                     |
| `/onchain/networks/solana/tokens/multi/{addresses}`         | Batch pricing and artwork for the wallet audit and for tokenized-stock listings on Solana.                                                       |
| `/onchain/wallets/{wallet}/balances` ¹                      | Wallet audit: priced holdings.                                                                                                                   |
| `/onchain/wallets/{wallet}/pnl` ¹                           | Wallet audit: realised and unrealised PnL per token.                                                                                             |
| `/rwas/markets`                                             | Radar → Stocks: tokenized equities with seven-day sparklines.                                                                                    |
| `/rwas/{id}`                                                | Tokenized-asset detail: tokens per chain, the underlying, perps.                                                                                 |
| `/rwas/{id}/tickers` ¹                                      | Where the tokenized stock trades and at what premium or discount to the underlying.                                                              |

¹ Analyst plan. On a Demo key these sections show an honest "unlocks on the Analyst plan" notice and the verdict is computed from the signals that are available; the screen says how many sources answered.

**No key in the app.** The app talks to exactly one server, the MintLens API. The CoinGecko key is a Cloudflare Worker secret and never enters the repository, the JavaScript bundle or the APK. That is checked on every release build, not promised: see [Security](#security-no-keys-in-the-app).

**Attribution.** "Data provided by CoinGecko" and "On-chain data provided by GeckoTerminal", both linked, appear on every screen that shows market data, on the shared verdict card, in the API responses and on the backend landing page.

**Respecting the quota.** Responses are cached per endpoint (from 30 seconds for prices to 15 minutes for holder history) and concurrent requests for the same token share one upstream burst. Optional sources have a deadline, so a slow one never blocks the verdict: its previous answer is used for up to fifteen minutes while the fresh one finishes in the background, and the app asks again by itself. The Worker rate-limits clients before CoinGecko has to. A cold X-Ray of SKR, BONK or JUP comes back in under three seconds.

## How Solana Mobile is used

The app was scaffolded from the official Solana Mobile Expo template (`expo-kit-wallet`) and is a native Android app (Expo SDK 58, React Native 0.88, New Architecture).

| Solana Mobile capability             | Where                                                                                                                                                                                                                                                       |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Mobile Wallet Adapter: authorize** | Connect from the Me tab, the header chip, or the first time an action needs a wallet. Works with Seed Vault Wallet on Seeker, Phantom, Solflare, Backpack and the Solana Fake Wallet.                                                                       |
| **MWA: Sign In With Solana**         | One wallet prompt authorizes and signs the SIWS message. The API verifies the Ed25519 signature against the nonce and domain it issued and returns a short-lived session. Wallets without native SIWS fall back to `sign_messages` inside the same session. |
| **MWA: sign and send transactions**  | Verdict stamps (Memo program) and Jupiter swaps are built on the server, shown in full in the wallet, and signed there. MintLens never holds a key.                                                                                                         |
| **Fee-sponsored stamps (devnet)**    | A relayer co-signs as fee payer, so a first-time user can stamp a verdict with an empty wallet. The relayer only signs the exact Memo transaction it prepared.                                                                                              |
| **Seeker Genesis Token**             | The Me tab and every wallet audit check for the soulbound Seeker Genesis Token and show "Seeker Genesis verified".                                                                                                                                          |
| **`.skr` names**                     | Your primary `.skr` name is shown as your identity, and anywhere an address is accepted a `name.skr` works too.                                                                                                                                             |
| **SKR token**                        | Holding 100 SKR raises the watchdog limit from 5 to 25, checked on-chain. SKR is the first quick pick and has a live spotlight on Radar.                                                                                                                    |
| **Verified app identity**            | The API origin is the app's MWA identity and serves `/.well-known/assetlinks.json` for the release certificate (Digital Asset Links), so a wallet can tie the name and icon it shows to the signed APK.                                                     |
| **dApp Store readiness**             | Release-signed APK (never the debug key), arm64-v8a, no dev client in release, privacy policy and terms served by the backend.                                                                                                                              |

Tested end to end on an Android 16 (API 36) emulator with the Solana Fake Wallet: connect, Sign In With Solana, watchdog creation, test alert and notification deep link, stamp flow, swap quote and risk gate. It has not yet been run on a physical Seeker.

## Architecture

```mermaid
flowchart LR
  subgraph Phone["Seeker / Android"]
    App["MintLens app<br/>Expo · React Native"]
    Wallet["Seed Vault or any MWA wallet"]
    App <-- "Mobile Wallet Adapter<br/>authorize · SIWS · sign & send" --> Wallet
  end
  subgraph Edge["Cloudflare Worker · mintlens-api"]
    Risk["Risk engine<br/>deterministic, tested"]
    Cache["Cache · rate limit"]
    Alerts["Watchdogs<br/>cron + KV"]
  end
  App -- "HTTPS, no secrets" --> Edge
  Edge -- "CoinGecko key<br/>(Worker secret)" --> CG["CoinGecko API<br/>on-chain · RWA"]
  Edge --> RPC["Solana RPC<br/>authorities · SGT · SKR"]
  Edge --> Jup["Jupiter<br/>quote · swap tx"]
  Wallet --> Chain["Solana"]
```

The Worker has no runtime dependencies. It is plain TypeScript on Web APIs: Ed25519 verification, transaction encoding and the Memo/versioned-transaction builders are written against `crypto.subtle`, which keeps the deployed bundle small and the audit surface readable.

## The risk engine

The verdict is not a model output and not a black box. It is a fixed list of checks, each with a severity and a signed score impact, and the X-Ray shows all of them with their source.

- **Deal-breakers** cap the score and force High risk on their own: a honeypot flag, buys with zero sells, liquidity under $5K, most of the liquidity pulled in a day, a handful of wallets holding nearly all supply.
- **Context matters.** An active mint authority is normal for a verified stablecoin and a red flag on an anonymous launch. The engine reads CoinGecko listing and GeckoTerminal verification before deciding which one it is.
- **A check that could not run is not a check that passed.** If authorities or holder data cannot be read, or a core source was rate-limited, the scan is marked incomplete, the verdict is capped at Caution, the screen says what was not checked, and watchdogs do not fire on it.
- **Honest about coverage.** Every X-Ray shows how many data sources answered and lists the ones that did not.

MintLens screens for risk. It cannot promise a token is safe, and nothing in it is financial advice. The app says so where it matters.

## Security: no keys in the app

- The app's only configuration is `EXPO_PUBLIC_API_BASE_URL`, a public URL.
- Secrets exist in two places only: Cloudflare Worker secrets in production and `mintlens-api/.dev.vars` (gitignored) on a developer machine.
- `npm run release` ends with a scan of every file packed in the APK and every file git would publish. It looks for key shapes, for any direct CoinGecko host or key header inside the app, and, verbatim, for the real secret values on the build machine. It also looks for the build machine's own folder paths, which C++ assertions would otherwise carry into the native libraries; a config plugin remaps them at compile time. The build fails if anything matches. Run it on its own with `npm run scan:secrets`.
- Sessions are HMAC-signed, wallet-scoped and expire after seven days. They grant access to that wallet's watchdog rules and nothing else.
- Swap and stamp transactions are built server-side but signed only in the user's wallet, which shows the full transaction. The devnet relayer validates that a transaction is byte-for-byte the Memo it prepared before co-signing.
- Release builds allow cleartext HTTP only to loopback (for a self-hosted API through `adb reverse`); everything else is HTTPS. App backup is disabled.

## Run it yourself

Requirements: Node 22.18+ (Node 24 recommended), JDK 17 or newer, Android SDK. The backend needs nothing else; it runs its TypeScript directly on Node.

### 1. Backend

```bash
cd mintlens-api
cp .dev.vars.example .dev.vars     # add COINGECKO_API_KEY (Analyst or Demo) and a SESSION_SECRET
npm test                           # 70 tests, no network, no key needed
npm run dev                        # http://127.0.0.1:8787
```

With no key at all the dev server falls back to GeckoTerminal's public API so you can try the app; it is slow and rate-limited, and production refuses to run that way.

Deploy:

```bash
npx wrangler login
npx wrangler kv namespace create ALERTS_KV      # paste the id into wrangler.toml
npx wrangler secret put COINGECKO_API_KEY
npx wrangler secret put SESSION_SECRET
npx wrangler secret put SOLANA_DEVNET_RPC       # devnet RPC URL from any provider: stamps need it, public devnet nodes refuse Workers
npx wrangler deploy
```

See [`mintlens-api/README.md`](mintlens-api/README.md) for every setting, the optional devnet fee relayer and the API reference. `GET /v1/health/rpc` on the deployed URL shows which Solana RPC endpoints it can reach.

### 2. App

```bash
cd mintlens
npm install
cp .env.example .env               # set EXPO_PUBLIC_API_BASE_URL to your Worker URL
npm run android                    # development build on a device or emulator
```

For a local backend leave `EXPO_PUBLIC_API_BASE_URL` unset and forward the port: `adb reverse tcp:8787 tcp:8787`.

Signed release APK:

```bash
npm run release -- --api https://<your-worker>.workers.dev
```

It reads the keystore location and passwords from the environment or from a private file outside the repository (see the header of [`mintlens/scripts/build-release.mjs`](mintlens/scripts/build-release.mjs)), builds, verifies the signature and runs the secret scan. Put the certificate fingerprint it prints into `ANDROID_CERT_SHA256` in `wrangler.toml` so wallets can verify the app.

## Quality gates

|                 |                                                                                                                                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Backend tests   | `npm test` in `mintlens-api`: 70 tests covering the risk engine, every endpoint, SIWS verification, alert evaluation, swap guard, stamp relayer and failure modes (rate limits, slow sources, partial data, wrong plan). |
| Types           | `tsc --noEmit` in both packages; the API contract is a single file shared by both (`npm run sync:contract`).                                                                                                             |
| Lint and format | `npm run lint:check` and `npm run format:check` in `mintlens`, with the React Compiler rules on.                                                                                                                         |
| Secrets         | `npm run scan:secrets`, and automatically at the end of every release build.                                                                                                                                             |
| CI              | All of the above on every push, from a clean checkout on Linux: [`.github/workflows/ci.yml`](.github/workflows/ci.yml).                                                                                                  |

## Repository layout

```
mintlens/            Expo app (scaffolded from solana-mobile expo-kit-wallet)
  src/app/           screens: Lens, Radar, Watchdogs, Me, token X-Ray, swap, scan, share, wallet audit
  src/features/      X-Ray sections and actions, wallet session, cluster
  src/lib/           API client, contract, storage, notifications, haptics, text extraction
  plugins/           config plugins: share intent, release signing, network security, private build paths
  scripts/           release build, secret scan, contract sync
mintlens-api/        Cloudflare Worker
  src/               risk engine, X-Ray, radar, wallet audit, alerts, auth, stamp, swap, Solana primitives
  test/              node:test suites and response fixtures
docs/                screenshots
.github/workflows/   CI
```

## Known limits

- Verified on the emulator with the Solana Fake Wallet, not yet on a physical Seeker.
- Watchdog alerts are collected by a periodic background task, so delivery can lag by the Android background-work interval. There is no push service by design: no device token ever leaves the phone.
- The fee-sponsored stamp needs a funded devnet relayer on the backend; without one the stamp is paid by the user's wallet (about 0.000005 SOL).
- Sections that need the CoinGecko Analyst plan are shown as locked on a Demo key.
- The Solana Fake Wallet checks the app identity by fetching the asset-links file with a one-second timeout. On a slow or proxied connection its status line reads "Verification failed"; connecting and signing work either way. A build signed with another key (a debug build, your own keystore) does not match the published certificate until `ANDROID_CERT_SHA256` is set on your own backend.

## Data attribution and disclaimer

Data provided by [CoinGecko](https://www.coingecko.com/en/api). On-chain data provided by [GeckoTerminal](https://www.geckoterminal.com).

MintLens is an automated screening tool. Verdicts are estimates from data that can be incomplete, delayed or wrong. A "Low risk" verdict is not a recommendation to buy, and nothing here is financial advice.

## License

Apache-2.0. See [`LICENSE`](LICENSE).
