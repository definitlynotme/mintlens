# MintLens

**MintLens helps Seeker users spot lookalike Solana tokens before signing.** Share a link, compare CoinGecko liquidity and exit quotes, then verify how past verdicts held up.

> **Prospective on-chain track record (`2026-12-14 04:36 UTC` snapshot, Method v1 frozen on Solana devnet):** Every hour MintLens commits the SHA-256 hash of newly sampled verdicts on devnet **before** 24 h / 72 h outcomes happen. Snapshot counts: **`1,013`** distinct mints sampled — **`1,007`** sealed across **`106`** confirmed hourly devnet batches (verified via [`verify-commitment.mjs`](mintlens-api/scripts/verify-commitment.mjs)), with **`6`** in the open/unsealed hour; **`328`** measured at 72 h (`685` pending) and **`782`** measured at 24 h (`231` pending).
> - **72 h cohort, initial liquidity ≥ `$5,000` (`120` measured, `71` severe-loss events):** High risk **85.5%** (`53/62`, 95% Wilson CI `74.7–92.2%`), Caution **43.9%** (`18/41` — `18` severe-loss events not in High risk), Low risk **0.0%** (`0/17`, 95% Wilson upper bound `18.4%` — never a safety guarantee), AUC **0.868**. Equal-budget Pool-Age comparator (`K = 62` youngest pools): `52/62` (`AUC 0.839`; unique events caught: X-Ray `14` vs Age `13`). Compared with Radar's quick pre-screen (`33/35`), X-Ray added **`27`** High-risk flags (`20` severe-loss events, `7` non-events; `0` dropped).
> - **24 h cohort, initial liquidity ≥ `$5,000` (`268` measured, `167` severe-loss events):** High risk **84.9%** (`118/139`, CI `78.0–89.9%`), Caution **48.0%** (`49/102`), Low risk **0.0%** (`0/27`, 95% Wilson upper bound `12.5%`), AUC **0.865**. Equal-budget Pool-Age comparator (`K = 139`): `118/139` (`AUC 0.837`; unique events `34` vs `34`). Compared with Radar's quick pre-screen (`69/74`), X-Ray added **`67`** High-risk flags (`50` events, `17` non-events; `2` dropped with `1` event / `1` non-event).
> - **Pre-registered new-pool benchmark (`benchmark-v1`, frozen `2026-12-14 05:00 UTC`):** On mixed old + new `$5K+` pools, pool age alone is already a strong baseline. Inside exploratory young pools (`age < 24 h`, `$5K+`), X-Ray separated outcomes better than pool age (`24 h`, `N=197`: X-Ray AUC **0.712** vs Age **0.521**, Δ`+0.190`; `72 h`, `N=85`: X-Ray AUC **0.670** vs Age **0.545**, Δ`+0.125`). Because that subgroup was found post-hoc, [`/v1/track-record/benchmark/protocol`](https://mintlens-api.mark-wexler.workers.dev/v1/track-record/benchmark/protocol) freezes the `<24 h` subgroup, equal-budget pool-age rule, and both `24 h` / `72 h` horizons prospectively at `2026-12-14 05:00 UTC` — separating Exploratory (`t0 < cutoff`) from strictly out-of-sample Prospective Holdout (`t0 >= cutoff`), live at [`/v1/track-record/benchmark`](https://mintlens-api.mark-wexler.workers.dev/v1/track-record/benchmark) and reproducible via [`verify-benchmark.mjs`](mintlens-api/scripts/verify-benchmark.mjs). Method v1 commitments on devnet are untouched.
> - **All measured tokens (includes `<$5K` & missing-liquidity pools) & concrete error examples:** At **72 h** (`328` measured): High risk **24.6%** (`66/268`), Caution **46.5%** (`20/43`), Low risk **0.0%** (`0/17`), AUC **0.448**. At **24 h** (`782` measured): High risk **23.9%** (`155/649`), Caution **49.1%** (`52/106`), Low risk **0.0%** (`0/27`), AUC **0.448** (micro-pools under `$5K` are flagged for immediate exit risk even when inactive pools rarely drop another 90%). Concrete 72 h `$5K+` error examples in the committed archive: **missed collapse** `AU79` (`CQAQ…pump`, batch `2026-12-10T00`, rated Caution `71/100` on `$750K` liq / `0.55%` top-10 / `685×` FDV-to-liq → fell `-100%` to `$1,006` liq by 72 h); **High-risk non-event** `DOG` (`dog1…N65u`, batch `2026-12-09T22`, CoinGecko-listed 658 d bridged token with `$54.5K` Solana liq below the `$100K` established cutoff, rated High risk `41/100` on `97.7%` custody/bridge top-10 → survived `-5.1%` at 72 h). Outcome definition (v1): ≥90% drop in price or liquidity from first sight, or CoinGecko no longer returns the token or its price (measures severe drawdown/vanishing, not legal proof of fraud). Live data & raw exports: [`/track-record`](https://mintlens-api.mark-wexler.workers.dev/track-record).

Built for the Superteam Earn track **"Seeker Mobile Apps with CoinGecko Data"**.

[![CI](https://github.com/definitlynotme/mintlens/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/definitlynotme/mintlens/actions/workflows/ci.yml)

|                 X-Ray verdict                  |           Impostor caught above the fold            |               Live on-chain track record                |                     Wallet audit                      |
| :--------------------------------------------: | :-------------------------------------------------: | :-----------------------------------------------------: | :---------------------------------------------------: |
| ![X-Ray verdict](docs/screenshots/01-xray.png) | ![Fake SKR impostor](docs/screenshots/02-high-risk.png) | ![On-chain track record](docs/screenshots/03-track-record.png) | ![Wallet audit](docs/screenshots/04-wallet-audit.png) |

- **Install:** [`mintlens-v1.1.1.apk`](https://github.com/definitlynotme/mintlens/releases/download/v1.1.1/mintlens-v1.1.1.apk), the signed release APK (`v1.1.1`, `versionCode 6`, `58,866,132` bytes, SHA-256 `b8de4d4cf71eb80f9d7a77568545cd2a27b268e8ce52a61ae2b4e902705a0a90`) from the [Releases page](https://github.com/definitlynotme/mintlens/releases/latest) (arm64-v8a for Seeker and phones, x86_64 for emulators)
- **Demo video (2:23, English narration):** watch it at <https://definitlynotme.github.io/mintlens/#demo>, or download [`MintLens-demo.mp4`](https://github.com/definitlynotme/mintlens/releases/download/v1.1.1/MintLens-demo.mp4) from the same release
- **Live API & track record:** <https://mintlens-api.mark-wexler.workers.dev> — [`/v1/health`](https://mintlens-api.mark-wexler.workers.dev/v1/health) shows what is switched on; [`/track-record`](https://mintlens-api.mark-wexler.workers.dev/track-record) publishes MintLens's live prospective accuracy benchmark with hourly on-chain commitments
- **Code:** the app in [`mintlens/`](mintlens/); the backend, a Cloudflare Worker, in [`mintlens-api/`](mintlens-api/)

## For judges: where each criterion shows up

Each row takes about thirty seconds on the release APK. Code paths are relative to the repository root.

| Criterion                       | Where to see it in the app                                                                                                                                                                                                                                                                                                                                                          | Code                                                                                                                                                                                                    |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Usefulness**                  | Lens tab → **SKR · Seeker** under "Try one", or share a lookalike `$SKR` mint: contract identity (mint tail, CoinGecko listing status, side-by-side lookalike comparison & loading/unverified states) renders **first**, above the verdict ring even on compact 360×720 dp screens. Below: one-line score thresholds, every reason behind the verdict, live Jupiter exit quote, LP pullability, same-ticker ranking, and **Your bag exit** quote when held. On Lens: **Does the verdict hold up?** shows 24 h / 72 h `$5K+` and all-sample results with 95% Wilson bounds and hourly devnet commitments ([`/track-record`](https://mintlens-api.mark-wexler.workers.dev/track-record)). | `mintlens-api/src/scoring.ts`, `mintlens-api/src/sell-probe.ts`, `mintlens-api/src/lp.ts`, `mintlens-api/src/lookalike.ts`, `mintlens-api/src/trackrecord.ts`, `mintlens/src/features/xray/`, `mintlens/src/features/track-record/` |
| **CoinGecko data at work**      | Any X-Ray → **Why this verdict** names the source of each check; **Data coverage** at the bottom lists every source and whether it answered. Radar → **Stocks** → any stock → **On Solana**: each Solana token's premium or discount to CoinGecko's reference price. Me → **Audit any wallet**: priced holdings and PnL.                                                            | `mintlens-api/src/xray.ts`, `mintlens-api/src/market.ts`, `mintlens-api/src/wallet.ts`, `mintlens-api/src/upstream.ts`; all 20 endpoints are [listed below](#how-the-coingecko-api-is-used)             |
| **Execution**                   | Empty-wallet quick check (default mainnet): **Me → Connect wallet → Sign in with Solana** → **Signed in** verifies MWA connection and Ed25519 SIWS signature. For a fee-sponsored Memo stamp, switch both MintLens and your wallet to devnet, reconnect, then open a token → **Stamp → Sign with wallet → View on Solana Explorer**. [Wallet tests and warnings](docs/wallet-matrix.md). | `mintlens/src/features/wallet/`, `mintlens-api/src/auth.ts`, `mintlens-api/src/stamp.ts`, tests in `mintlens-api/test/`                                                                                 |
| **Solana integration (MWA)**    | Connect, Sign In With Solana, sign-only sponsored stamp, and sign-and-send swap. **Guarded swap** displays contract short-address & CoinGecko listing status next to **both** pay and receive amounts (plus an explicit same-ticker direction summary in confirmation & footer when swapping identical tickers), preserves payment amount when switching to a listed token (clearing safely if incompatible), stops spinning immediately on no-route/quote errors (`Change amount` / `Retry quote`), switches unfunded connected wallets to an honest **Recheck balance** CTA, invalidates stale quotes on the exact frame input changes, permanently clears revoked risk confirmations on auto-refresh (`100→97→100` never auto-restores), re-verifies both clicked snapshot and live quote after awaiting wallet return, separates estimated quantity from source-attributed reference valuation, and runs a live point-in-time reverse exit quote for the exact buy amount. Buys with extreme impact (`≥50%`), no exit route, or `≥90%` round-trip loss are paused identically at `/quote` and `/build` while leaving sells open; unverified exit quotes (`unavailable`) never pass green and require retry or explicit override. Before MWA opens, the client verifies wallet signer, target mints/ATAs, amounts, slippage, zero platform fee, and allowlisted programs. | `mintlens/src/features/wallet/data-access/use-wallet-session.ts`, `mintlens/src/features/wallet/util/execute-stamp.ts`, `mintlens/src/features/wallet/util/execute-swap.ts`, `mintlens/src/features/swap/quote-state.ts`, `mintlens-api/src/swap.ts` |
| **Design and demo**             | Ways in that only a phone has: share a post or X/Twitter link to **X-Ray with MintLens** (resolves public X post URLs to extract contract addresses or `$ticker`s), open verified App Links (`/token/:mint`, with live HTML web preview fallback), select an address in Chrome, **Scan a QR code** (Solana Pay requests too), pin a token shortcut, or add the **home-screen widget** (shows armed watchdogs or falls back to recent X-Rays) and **Quick Settings tile** from Me. Watchdogs → **Send test alert** → tap the notification: it opens the X-Ray. Each verdict has its own haptic. | `mintlens/plugins/with-share-intent.js`, `mintlens-api/src/post.ts`, `mintlens/modules/home-surfaces/`, `mintlens/src/app/scan.tsx`, `mintlens/src/lib/notifications.ts`, `mintlens/src/lib/haptics.ts` |
| Bonus: **SKR**                  | Watchdogs tab: the counter reads `n / 5`, or `n / 25` for a wallet holding 100 SKR or a Seeker Genesis Token (the API reads both from Solana mainnet), and the **Seeker / SKR perk** card says which applies. SKR is the first "Try one" pick and has its own card on Radar.                                                                                                                     | `mintlens-api/src/alerts.ts` (`alertLimit`), `mintlens-api/src/seeker.ts`, `mintlens-api/src/wallet.ts` (`fetchSkrBalance`), `mintlens/src/app/(tabs)/alerts.tsx`                                                                     |
| Bonus: **Seeker Genesis Token** | Me → **Seeker identity**: the app reads the Seeker Genesis Token and the wallet's `.skr` name from Solana mainnet. A wallet that holds the token gets the **Seeker Genesis verified** tag, on the Me tab and on any audited wallet. No Seeker at hand? Me → **Audit any wallet** → `gm.skr`: the name resolves to its owner's wallet, which holds a Seeker Genesis Token.           | `mintlens/src/features/wallet/data-access/use-has-seeker-genesis-token.ts`, `mintlens/src/features/wallet/data-access/use-skr-name.ts`, `mintlens/src/app/wallet/[address].tsx`                         |
| Bonus: **dApp Store readiness** | [`docs/dapp-store/`](docs/dapp-store/): listing copy, store assets and a checklist against Solana Mobile's publishing requirements. The release build refuses to finish with the Android debug key, and the privacy policy and terms are live at `/privacy` and `/terms` on the API.                                                                                                | `mintlens/plugins/with-release-build.js`, `mintlens/scripts/build-release.mjs`, `mintlens-api/src/pages.ts`                                                                                             |

---

## The problem

Long-tail tokens reach people on their phone: a contract address in a Telegram chat, a link under a post on X, a QR code at a meetup. The decision to buy is made in the next thirty seconds, in a wallet app, with no research. Desktop dashboards answer the question too late.

MintLens puts the answer between the link and the buy button.

## What it does

|                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **X-Ray**         | One screen per token: a 0–100 score and a Low risk / Caution / High risk verdict, with every reason behind it. Liquidity depth and age, valuation against liquidity, mint and freeze authority read from the chain, holder concentration, trend and creator holdings, whether buyers manage to sell, buy/sell pressure, sharp price drops, liquidity being pulled, GeckoTerminal trust score, CoinGecko listing, Token-2022 extensions. The largest recent trades and the most profitable wallets are shown alongside. |
| **Three ways in** | Share any post, message or link to MintLens from another app: token links (Birdeye, Solscan, pump.fun, Jupiter, GeckoTerminal and more), pool links (DexScreener, GeckoTerminal, Photon, Axiom, Meteora) and wallet pages. Scan a QR code or a Solana Pay request. Paste an address, a `.skr` name or a `$ticker`; search puts tokens listed on CoinGecko first and marks the rest **Unlisted**.                                                                                                                       |
| **Radar**         | Trending and just-launched Solana pools with a quick-risk flag on every row, a vetted list, tokenized stocks, and a live SKR spotlight. Each stock opens to its tokens on Solana and their premium or discount to CoinGecko's reference price for that asset.                                                                                                                                                                                                                                                          |
| **Watchdogs**     | Scheduled alerts that keep checking after you close the app: defaults to liquidity-pull monitoring when a positive baseline exists (or price drop when liquidity is missing/zero, flagging rules waiting for their first positive reading). "Verdict gets worse" is disabled client- and server-side on tokens already rated High risk, existing ineffective rules are flagged for reset, and duplicate tickers always carry their short mint address across chips, lists, sheets, notifications, and widgets. Displays last actual server check time, minimum rotation time on the shared 2-tokens/15 min deep-scan budget, delay status, and notification permission; local notifications track per-wallet progress, query with a 10-minute overlap window (`>=` server cutoff), deduplicate strictly by event ID, persist pending events before advancing cursors so early, late-arriving, same-timestamp, wallet-switched, and transiently failed OS notifications each deliver exactly once (handling disabled permissions and muted tokens separately), and batches of 5+ events collapse into prioritized alerts plus a summary notification. |
| **Guarded swap**  | A Jupiter swap that keeps the same contract address and lookalike warning from X-Ray, shows short contract addresses and listing status next to **both** pay and receive amounts (with an explicit same-ticker direction summary in confirmation & footer), preserves pay currency and amount when switching to the listed mint (or clears safely if incompatible), stops spinning on no-route/quote errors (`Change amount` / `Retry quote`), switches unfunded connected wallets to an honest **Recheck balance** CTA, immediately invalidates stale quotes when input changes, permanently clears revoked risk confirmations on auto-refresh (`100→97→100` never auto-restores), re-verifies clicked snapshot against live quote changes after awaiting wallet return, separates estimated/min quantity from source-attributed reference valuation, and reverse-quotes a live point-in-time immediate exit for the exact buy amount. Buys with extreme impact (`≥50%`), no exit route, or `≥90%` round-trip loss are paused identically at `/quote` and `/build` while leaving sells open; unverified exit quotes (`unavailable`) switch to an amber caution state with retry + explicit confirmation. Before MWA opens, MintLens verifies the wallet signer, target mints/ATAs, amounts, slippage, zero platform fee, and allowlisted programs locally. |
| **Verdict stamp** | Sign the verdict onto Solana as a Memo transaction: a permanent receipt of what you knew before you bought.                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Track record**  | Live prospective accuracy benchmark: every hour the backend samples newly trending and just-launched tokens, freezes each verdict's SHA-256 on Solana devnet before outcomes occur, measures 24 h and 72 h collapses, and exposes raw exports plus [`verify-commitment.mjs`](mintlens-api/scripts/verify-commitment.mjs) for independent cryptographic verification. Shown live on the Lens tab with a 24 h / 72 h toggle and at [`/track-record`](https://mintlens-api.mark-wexler.workers.dev/track-record). |
| **Wallet audit**  | Which of the tokens in a wallet could actually be sold. Your own wallet after connecting, or any address or `.skr` name before you copy-trade it.                                                                                                                                                                                                                                                                                                                                                                      |

A verdict is something you can feel: each one has its own haptic pattern, so the answer arrives before you have read a word.

## Try it in five minutes

You need Android (a Seeker, any Android 7+ phone, or an emulator) and a wallet that speaks Mobile Wallet Adapter. On an emulator use the official [Solana Fake Wallet](https://github.com/solana-mobile/mobile-wallet-adapter/releases).

1. Install the APK from the [Releases page](https://github.com/definitlynotme/mintlens/releases/latest): `adb install mintlens-v1.1.1.apk`
2. Open MintLens and tap **SKR · Seeker** under "Try one". That is a full X-Ray with no wallet needed.
3. **Connect:** Me tab → _Connect wallet_ → approve in your wallet.
4. **Sign a message:** _Sign in with Solana_. The wallet signs a Sign In With Solana message; the API verifies the Ed25519 signature and opens a session for your watchdogs.
5. **Sign a transaction.** MintLens starts on **mainnet**. For a test receipt, switch both apps to devnet. In Phantom use Settings → Developer Settings → Testnet Mode → Solana Devnet. Open a token → _Stamp_, check for **Devnet** and **Fee sponsored**, reconnect if needed and review the Memo. _View on Solana Explorer_ opens the transaction. Stop if your wallet warns or blocks the request. Restore mainnet in both apps after the test.
6. **Watch it:** open any token → _Watch_ → pick a rule → _Arm watchdog_. Watchdogs tab → _Send test alert_ shows the notification path end to end; tapping the notification opens the X-Ray.
7. **Share to it:** in any app, share a post or link that contains a token address, or a DexScreener link, and pick **X-Ray with MintLens**. Or select an address in Chrome and pick the same entry from the text-selection menu; other apps offer it where their menu lists Android's text actions.

Swaps settle on mainnet only. Switch the network in Settings when you want a real one; the quote and the risk check work on either network.

**Using the Solana Fake Wallet?**

- The Fake Wallet creates a new account for every new authorization. After you switch the network (in Settings, or from the swap screen) MintLens is talking to a different account: sign in again, and the watchdogs of the previous account are no longer listed.
- A swap needs a wallet with mainnet SOL. With any wallet you can still see the Jupiter quote, the risk check and the high-risk stop; with an empty one, MintLens shows the mainnet shortfall and switches the button to **Recheck balance** instead of promising to open the wallet.
- In the Solana Fake Wallet test app, its app-identity status line can read "Verification failed" even when Android App Links report `verified`. **Never ignore an identity warning in a real wallet** — stop and do not sign if a production wallet warns about app identity (see [Known limits](#known-limits)).

## Only on a phone

- **Share target, App Links and text selection.** MintLens is in the Android share sheet (including public X/Twitter post links via `/v1/resolve-post`), handles verified `https://mintlens-api.mark-wexler.workers.dev/token/…` App Links (with a server-rendered X-Ray preview page for browsers), and appears in the text-selection menu of Chrome and other apps that expose Android's text actions. The address never has to be copied.
- **Home-screen surfaces.** Add a MintLens home-screen widget (showing up to three watched tokens — or recent X-Rays before watchdogs are set up — with verdict, score, liquidity and 24 h change), a Quick Settings tile for one-tap paste/scan from anywhere, or pin any token's X-Ray directly to your launcher from its header.
- **Camera.** A QR code with a token address goes straight to its X-Ray, and so does a Solana Pay request for a token. A Solana Pay request for SOL, USDC or USDT audits the recipient's wallet instead.
- **Haptics.** Three distinct patterns for the three verdicts.
- **Notifications and background work.** The server checks price and liquidity rules every five minutes; holder, sell-pressure and verdict rules need a fresh scan, so every fifteen minutes it rescans two watched tokens, the longest-waiting first. The app collects the results every 90 seconds while it is open and with a background task otherwise, and raises a notification that opens the X-Ray.
- **The wallet is already in your pocket.** Connect, sign in, stamp and swap all go through Mobile Wallet Adapter to Seed Vault or any installed wallet. No seed phrase, no browser extension, no account.

## How the CoinGecko API is used

MintLens sources all of its market data from CoinGecko. Prices, liquidity, pools, holders, trades, charts, tokenized stocks and wallet valuations all come from it, and the risk engine is a deterministic function of its responses plus facts read from the chain. Swap quotes and price impact come from Jupiter, and balances, the Seeker Genesis Token and `.skr` names are read from Solana RPC. Twenty CoinGecko endpoints are in use:

| CoinGecko endpoint                                          | What MintLens does with it                                                                                                                                                                                                                                  |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/onchain/networks/solana/tokens/{address}`                 | Price, FDV, market cap, 24h volume, supply, total liquidity. The basis of every X-Ray.                                                                                                                                                                      |
| `/onchain/networks/solana/tokens/{address}/info`            | GeckoTerminal trust score and its five components, holder count and distribution, mint and freeze authority (cross-checked against the chain), creator holdings, socials, CoinGecko listing status.                                                         |
| `/onchain/networks/solana/tokens/{address}/pools`           | Every pool for the token: depth, age, DEX, buy and sell counts and distinct buyers and sellers per window, community reports. Drives the liquidity, age, sell-pressure and can-buyers-sell checks.                                                          |
| `/onchain/networks/solana/tokens/{address}/top_holders` ¹   | Top-holder table with PnL; the top-10 concentration check.                                                                                                                                                                                                  |
| `/onchain/networks/solana/tokens/{address}/holders_chart` ¹ | Seven-day holder trend: is the holder base growing or leaving.                                                                                                                                                                                              |
| `/onchain/networks/solana/tokens/{address}/top_traders` ¹   | The most profitable wallets and whether they are still in (Smart money: shown, not scored).                                                                                                                                                                 |
| `/onchain/networks/solana/pools/{pool}/liquidity_events` ¹  | Liquidity adds and removes in the deepest pool: the X-Ray's "liquidity pulled" check, over the last 24 hours or the shorter span the latest 50 events cover. CoinGecko publishes these events for pools on some DEXes only; elsewhere the check is skipped. |
| `/onchain/networks/solana/pools/{pool}/trades`              | Largest trades: the biggest recent buys and sells in the deepest pool.                                                                                                                                                                                      |
| `/onchain/networks/solana/pools/{pool}/ohlcv/{timeframe}`   | The price and volume chart (1H to 1M).                                                                                                                                                                                                                      |
| `/onchain/networks/solana/trending_pools`                   | Radar → Trending (5m, 1h, 6h, 24h).                                                                                                                                                                                                                         |
| `/onchain/networks/solana/new_pools`                        | Radar → Just launched.                                                                                                                                                                                                                                      |
| `/onchain/pools/megafilter` ¹                               | Radar → Vetted: trending pools with a good GT score, a CoinGecko listing, socials and at least $200K in the pool.                                                                                                                                           |
| `/onchain/search/pools`                                     | Search by name or `$ticker` (`WIF`, `wif` and `$WIF` find the same token), tokens listed on CoinGecko first. Also finds the real address behind the lowercased one in a DexScreener link.                                                                   |
| `/onchain/networks/solana/pools/{pool}`                     | Turns a pool address from a shared or pasted link into the token it trades, when search does not know the pool.                                                                                                                                             |
| `/onchain/networks/solana/tokens/multi/{addresses}`         | Batch pricing and artwork for the wallet audit, and the on-chain price of each Solana token of a tokenized stock.                                                                                                                                           |
| `/onchain/wallets/{wallet}/balances` ¹                      | Wallet audit: priced holdings.                                                                                                                                                                                                                              |
| `/onchain/wallets/{wallet}/pnl` ¹                           | Wallet audit: realised and unrealised PnL per token.                                                                                                                                                                                                        |
| `/rwas/markets`                                             | Radar → Stocks: tokenized equities with seven-day sparklines.                                                                                                                                                                                               |
| `/rwas/{id}`                                                | Tokenized-asset detail: CoinGecko's reference price for the asset, its tokens per chain, perps. The premium or discount of each Solana token is measured against that price.                                                                                |
| `/rwas/{id}/tickers` ¹                                      | Where the tokenized stock trades: venue, pair, price, volume, bid-ask spread and ±2% depth.                                                                                                                                                                 |

¹ Analyst plan. On a Demo key these sections say they unlock on the Analyst plan, and the verdict is computed from the signals that are available; the X-Ray shows how many sources answered.

**No key in the app.** The app carries no third-party API key, and all market data reaches it through the MintLens API. Besides the API, the app reads Solana RPC (SOL balance, Seeker Genesis Token, `.skr` name), through the public endpoints or the RPC URL set in Settings, and shows token artwork from the image URLs CoinGecko returns. The CoinGecko key is a Cloudflare Worker secret and never enters the repository, the JavaScript bundle or the APK. That is checked on every release build, not promised: see [Security](#security-no-keys-in-the-app).

**Attribution.** "Data provided by CoinGecko" and "On-chain data provided by GeckoTerminal" appear on every screen that shows market data (as clickable links), on the home-screen widget (with a link to CoinGecko), in watchdog notifications, on the shared verdict image and text, in every API response, and on the backend's web pages.

**Respecting the quota.** Responses are cached per endpoint (from 30 seconds for prices to 15 minutes for holder history) and concurrent requests for the same token share one upstream burst. Optional sources have a deadline, so a slow one never blocks the verdict: its previous answer is used for up to fifteen minutes while the fresh one finishes in the background, and the app asks again by itself. Each Worker isolate holds itself to 250 CoinGecko calls a minute with a token bucket (the Analyst-plan default); after a 429 it answers from cache for 15 seconds instead of asking again, and an address CoinGecko does not know is remembered for a minute. Clients are rate-limited before CoinGecko has to be: one client can scan at most 20 different tokens a minute. Measured on the deployed Worker, a server-side X-Ray usually takes 0.3 to 1.5 seconds; for the largest tokens it can take about 4 seconds.

## How Solana Mobile is used

The app was scaffolded from the official Solana Mobile Expo template (`expo-kit-wallet`) and is a native Android app (Expo SDK 58, React Native 0.88, New Architecture).

| Solana Mobile capability             | Where                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Mobile Wallet Adapter: authorize** | Connect from Me, the header chip or an action requiring a wallet. Tested with Solana Fake Wallet and Phantom. See the [wallet matrix](docs/wallet-matrix.md) for the Phantom identity warning and retries. |
| **MWA: Sign In With Solana**         | One wallet prompt: before connecting, the wallet authorizes and signs the SIWS message on one screen; once connected, it signs that one message. The API verifies the Ed25519 signature against the nonce and domain it issued and returns a wallet-scoped session that lasts seven days. A wallet without native SIWS signs the same message with `sign_messages`, which can take a second prompt. |
| **MWA: sign and send transactions**  | Verdict stamps (Memo program) are built by the API; swaps are built by Jupiter through the API. Both are signed in the wallet. MintLens never holds the user's key.                                                                                                                                                                                                                                 |
| **Fee-sponsored stamps (devnet)**    | A relayer co-signs and pays the fee. After the daily allowance runs out, paying from your own wallet requires a separate tap. An expired or cancelled request never starts a paid transaction. |
| **Seeker Genesis Token**             | The app reads it from Solana mainnet for the connected wallet (Me → Seeker identity) and for any audited wallet, and shows "Seeker Genesis verified" when it is there. To see it without a Seeker, audit `gm.skr`: that name belongs to a wallet that holds one.                                                                                                                                    |
| **`.skr` names**                     | Your `.skr` name is shown as your identity (the wallet's primary name or, when none is set, the first of its names alphabetically), and the wallet audit takes a `name.skr` wherever it takes an address (the Lens search box, Me → Audit any wallet).                                                                                                                                              |
| **SKR token**                        | Holding 100 SKR raises the watchdog limit from 5 to 25; the API reads the balance from Solana mainnet. SKR is the first quick pick and has a live spotlight on Radar.                                                                                                                                                                                                                               |
| **App identity**            | The API serves `/.well-known/assetlinks.json` for the package and release certificate. Google confirmed the association. Phantom 26.46.0 still warned about identity on the Xiaomi with build5. |
| **dApp Store readiness**             | Release-signed APK (the build fails on the debug key) that registers only its own `mintlens://` link scheme, arm64-v8a and x86_64, privacy policy and terms served by the backend, and the listing kit in [`docs/dapp-store/`](docs/dapp-store/).                                                                                                                                                   |

On a Xiaomi running HyperOS 4.0 and Android 17, the [physical-device runs](docs/wallet-matrix.md) covered sign-in, wallet-error recovery, Android App Links verification and sponsored stamps across builds 5–7 with Solana Fake Wallet and Phantom. The [Phantom receipt](https://explorer.solana.com/tx/4p2AF7qmQK59PWbYuNWEBZZ5Gyxy4fwiSCjsuVFRFju5RopdAcBfCUM5YNA8XWz7RYD3D1zsNnaN7ZLaAybzcxit?cluster=devnet) finalized on the fourth devnet attempt, and the v1.1.0 (build 7) [Fake Wallet receipt](https://explorer.solana.com/tx/4FipPjgJgapa6NTrxN2RxfJjTbcgHU8s1Nwpv5gHF7yKtMYExLL9FsfryaAsihi9sf8FF5mgsSrdvuWd61Y6JBu7?cluster=devnet) finalized in devnet slot 532565287. These tests did not spend mainnet funds.

Tested end to end with v1.1.0 on an Android 16 (API 36) emulator with the Solana Fake Wallet:

- Stamping before connecting: **Connect wallet & sign** takes two wallet screens, authorize then sign, and the stamp landed on devnet with the fee sponsored.
- Sign In With Solana in one wallet prompt, connected or not; the notification permission request after sign-in; a test alert whose notification opens the X-Ray.
- Solana Pay requests through the share entry: a token request opens its X-Ray, a SOL, USDC or USDT request audits the recipient's wallet. Shared text with `&`, `#`, emoji and Chinese arrives intact.
- The wallet audit of `gm.skr`, with its name and **Seeker Genesis verified**; with a dead mainnet RPC set in Settings the name lookup fails, and it resolves again once the field is cleared.
- The swap balance check: with too little mainnet SOL, MintLens shows how much is missing and switches the button to **Recheck balance** instead of opening the wallet.
- The guarded swap's three risk states on live tokens: passed with a score, **Risk check: caution** with its warning, and a SOL→USDC trade with no score to show. On devnet it says first that **Switch app** moves the whole app, stamps included, to mainnet.
- Shared text with no address: **Search in MintLens** and the back button both return to the Lens tab, and Back from there leaves the app instead of reopening the share screen.

Earlier test builds also covered a shared Birdeye link opening the X-Ray, tokenized-stock detail, the scanner's camera-permission flow, and a guarded swap up to the wallet's signing screen, cancelled there; that swap transaction was simulated against mainnet without being sent, and no real funds were traded. Not tested yet: QR recognition itself (the emulator shows no camera picture) and a physical Seeker.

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
  App -- "balance · SGT · .skr" --> RPC["Solana RPC"]
  Edge -- "CoinGecko key<br/>(Worker secret)" --> CG["CoinGecko API<br/>on-chain · RWA"]
  Edge -- "authorities · holders · balances · stamps" --> RPC
  Edge --> Jup["Jupiter<br/>quote · swap tx"]
  Wallet --> Chain["Solana"]
```

The Worker has no runtime dependencies. It is plain TypeScript on Web APIs: Ed25519 signing and verification and HMAC use `crypto.subtle`, and base58, the transaction wire format and the legacy Memo message builder are written by hand in [`mintlens-api/src/solana.ts`](mintlens-api/src/solana.ts). That keeps the deployed bundle small and the audit surface readable.

## The risk engine

The verdict is not a model output and not a black box. It is a fixed list of checks, each with a severity and a signed score impact, and the X-Ray shows all of them with their source. The score starts at 100 and each check takes its impact off it: under 45 is High risk, under 75 Caution.

- **Established or not.** A token counts as established when it is listed on CoinGecko, has traded for 30 days and has at least $100K of liquidity; project info verified on GeckoTerminal is not enough. On an established token an active mint or freeze authority is expected (stablecoins, tokenized stocks) and concentrated supply is usually treasury, staking or exchange wallets. On any other token the same facts are red flags.
- **Deal-breakers** force High risk on their own: no tradable liquidity or less than $5K of it; buyers who cannot sell (see the next point); half or more of the main pool's liquidity pulled within the last 24 hours, or the shorter span CoinGecko's latest events cover; the price down 40% or more in the last hour; a Token-2022 token that cannot be transferred, arrives frozen or charges a transfer tax of 30% or more. On a token that is not established, also: the top 10 wallets holding 80% or more, mint and freeze authority both still active, a Token-2022 extension that can block or take holders' tokens, or no liquidity figure anywhere for a token not listed on CoinGecko. On an established token, top 10 wallets holding 95% or more keep the verdict at Caution: those are usually issuer, custody or exchange wallets.
- **Before CoinGecko reports a token's liquidity.** A new token's own liquidity figure can lag behind its pools. Until it arrives, the reserves of all its pools, both sides counted, are an upper bound: under $5K is a deal-breaker, under $25K a failed check, and the X-Ray shows "≤ $X". The bound only ever makes a verdict stricter; it never stands in for the real figure.
- **Can buyers sell?** CoinGecko publishes no honeypot flag for Solana tokens, so MintLens reads behaviour instead. Thirty or more buys and zero sells in a day is a deal-breaker. With at least 200 buyers in a day, fewer than 5% as many sellers is a failed check, and fewer than 2% counts as nobody selling: a deal-breaker too. Radar's quick-risk dot applies the same rule. When nobody sells, the guarded swap refuses to build a buy.
- **Valuation against liquidity.** On a token that is not established, a fully diluted valuation 500 times its liquidity is a warning and 1,000 times a failed check: paper value nobody can sell into.
- **Low risk is a high bar.** It takes no failed check, at least $100K of liquidity and more than three days of trading, and two weeks of trading for a token that is not established. Short of that the verdict is Caution at most, whatever the score.
- **A check that could not run is not a check that passed.** If authorities or holder data cannot be read, or a core source was rate-limited, the scan is marked incomplete, the verdict is capped at Caution, the screen says what was not checked, and the coverage count leaves those gaps out. The "verdict gets worse" watchdog counts an incomplete scan only when it already shows High risk.
- **Shown, not scored.** The largest recent trades and the most profitable wallets (Smart money) give context on the X-Ray but do not move the score.
- **Honest about coverage.** Every X-Ray shows how many data sources answered and lists the ones that did not.
- **Exit, sell test and lookalikes (shown, not scored).** Three extra checks sit beside "Why this verdict" (with contract identity, side-by-side same-ticker comparison, loading/unverified status, and no-exit-route warnings rendered **first** under the X-Ray header, above the score ring). None moves the score or the verdict: the track record froze Method v1 on chain, so new evidence is shown beside the verdict without altering frozen hashes.
  - *Can you sell it right now? (Jupiter exit quote) & Your bag exit.* MintLens queries a live Jupiter exit quote (`$100` to USDC, or `$25` on pools under `$2.5K`) to verify an active exit route exists right now and report price impact and effective loss vs CoinGecko's price (note: this is a live routing quote, not an on-chain VM transaction simulation). If Jupiter finds no route (or 95%+ exit loss), an above-the-fold warning banner flags the token as unsellable. When a connected wallet holds the token, the X-Ray also quotes a full-bag exit to USDC and links straight to Guarded Swap.
  - *Can the liquidity be pulled in one transaction?* This looks at the X-Ray's main pool only. For a PumpSwap pool, MintLens reads the pool account from Solana. Withdrawals there are priced against the pool's own LP counter, which burning LP tokens does not lower, so every share is measured against that counter. MintLens reads two things: how much of the LP has been burned (the counter minus the LP mint's supply), and, for a pool a wallet created, how much its creator still holds. The creator holding half or more means "Yes, by a wallet". A counter down to the minimum PumpSwap keeps locked means the liquidity was already pulled. Otherwise 95% or more burned counts as locked, 50–95% as partly locked, and less as not locked. A pool created by pump.fun's graduation has pump.fun's `pool-authority` PDA as its creator: no wallet received its launch LP, and later deposits are counted by the same burned share. Concentrated-liquidity pools (Orca Whirlpools, Raydium CLMM, Meteora DLMM, Byreal and others) are shown as "Unclear": their liquidity sits in separate positions rather than one LP token, so no lock figure applies. For other pools, MintLens uses CoinGecko's `locked_liquidity_percentage` when CoinGecko reports one, with the same 95% and 50% thresholds. Launchpad bonding curves have no LP until they graduate. Every line names its source (Solana RPC or CoinGecko). When neither source answers, the X-Ray says "Not checked". A failed chain read is shown as such and asked again on the next request. Answers that can change are re-read after a minute.
  - *Not covered:* LP held by the creator in an account other than its associated LP accounts; LP moved to another wallet the creator controls; who holds the LP that is not burned, outside the creator's own share; lockers that CoinGecko does not count; pools other than the main one; and who holds the positions in a concentrated-liquidity pool.
  - *Same ticker on Solana.* MintLens runs one CoinGecko pool search for the ticker and keeps the Solana tokens whose ticker matches exactly, ignoring case, `$` and punctuation. Full-width letters and common Cyrillic and Greek lookalike letters are folded too, so `ВОNK` matches `BONK`. It ranks them by CoinGecko listing, then liquidity (each token's own CoinGecko figure, never a pool reserve), then the age of their oldest pool. Sharing a ticker proves nothing by itself, so the result is neutral unless one of two things holds:
    - "Possible lookalike" (caution): this token is not listed on CoinGecko while a listed token uses the same ticker. The X-Ray names that token and offers a tap to X-Ray it.
    - "Original": this token is listed on CoinGecko and ranks first.
    - Otherwise it says "Shared ticker", "Largest, none listed", or "None found in search".
    The GT Score is shown for the top entries but is not used in the ranking. When a listed token ranks first while an unlisted one reports more liquidity, the X-Ray says so.
  - *Not covered:* tokens beyond the 20 pools the search returns, so a very popular ticker can have more copies than shown, and "None found in search" is not proof that none exist; similar-looking but different tickers (`WIFF` for `WIF`); copies on other chains; and fake CoinGecko listings, since the listing is taken as CoinGecko states it.

MintLens screens for risk. It cannot promise a token is safe, and nothing in it is financial advice. The app says so where it matters.

## Security: no keys in the app

- The app's only configuration is `EXPO_PUBLIC_API_BASE_URL`, a public URL.
- Secrets exist in two places only: Cloudflare Worker secrets in production and `mintlens-api/.dev.vars` (gitignored) on a developer machine.
- `npm run release` ends with a scan of every file packed in the APK and every file git would publish. It looks for key shapes, for any direct CoinGecko host or key header inside the app, and, verbatim, for the real secret values on the build machine. It also looks for the build machine's own folder paths, which C++ assertions would otherwise carry into the native libraries; a config plugin remaps them at compile time. The build fails if anything matches. Run it on its own with `npm run scan:secrets`.
- Sessions are HMAC-signed, wallet-scoped and expire after seven days. They grant access to that wallet's watchdog rules and nothing else.
- Without a session secret configured, sign-in, stamps and swap quotes answer 503: there is no built-in default key.
- Swap quotes leave the server with an HMAC seal over the fields the risk check and the price depend on. A swap is built only from a quote whose seal verifies and that is less than five minutes old, so an edited or stale quote is refused.
- Request bodies are capped at 64 KB.
- Swap and stamp transactions are built server-side but signed only in the user's wallet, which shows the transaction for approval. The devnet relayer verifies the signed Memo and permits only [bounded compute-budget changes](docs/wallet-matrix.md#how-the-stamp-tolerates-wallet-fee-edits) before co-signing.
- Release builds allow cleartext HTTP only to loopback (for a self-hosted API through `adb reverse`); everything else is HTTPS. App backup is disabled.

## Run it yourself

Requirements: Node 22.18+ (Node 24 recommended), JDK 17 or newer, Android SDK. The backend needs nothing else; it runs its TypeScript directly on Node.

### 1. Backend

```bash
cd mintlens-api
cp .dev.vars.example .dev.vars     # add COINGECKO_API_KEY (Analyst or Demo) and a SESSION_SECRET
npm test                           # 353 tests, no network, no key needed
npm run dev                        # http://127.0.0.1:8787
```

Run `npm ci` once in `mintlens-api/` before `npm run typecheck` or `npx wrangler deploy`.

With no key at all the dev server falls back to GeckoTerminal's public API for on-chain data so you can try the app; it is slow and rate-limited. The checked-in `wrangler.toml` turns that fallback off for deployments (`ALLOW_PUBLIC_FALLBACK = "false"`), so set `COINGECKO_API_KEY` before you deploy.

Deploy:

```bash
npx wrangler login
npx wrangler kv namespace create ALERTS_KV      # put its id in wrangler.toml, in place of the one there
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

|                 |                                                                                                                                                                                                                                                     |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend tests   | `npm test` in `mintlens-api`: 353 tests covering the risk engine, exit/exit-quote/lookalike checks, X post link resolver, `/token/:mint` web preview, privacy policy disclosures, prospective track record, pre-registered pool-age benchmark (`benchmark-v1`) & on-chain commitments, Seeker identity, every endpoint, SIWS verification, watchdog evaluation (including High-risk rule rejection, legacy rule flagging, pending zero/null liquidity baselines, inclusive `>=` overlap queries, shared schedule metadata, and recovery-then-worsening), swap valuation conflict detection, reverse exit quotes (including unverified exit override enforcement), quote/build parity, the stamp relayer (including bounded fee-edit tolerance), and failure modes. |
| App tests       | `npm test` in `mintlens`: 30 tests covering stamp sponsorship & wallet recovery (`stamp.test.mjs`), client-side pre-sign swap transaction verification against real Jupiter v0 wire bytes, immediate stale-quote invalidation, quote-error/no-route & empty-balance CTA states, same-ticker identity, permanent confirmation revocation across refresh (`100→97→100`), post-wait live-quote conflict checks & listed-token amount preservation (`swap.test.mjs`), and lookalike short-address notifications, 6-event batch summary, disabled permissions, muted tokens, per-wallet cursors, 10-minute overlap window, late/equal-timestamp/wallet-switch ID deduplication & persist-before-cursor retry delivery (`notifications.test.mjs`). |
| Types           | `tsc --noEmit` in both packages; the API contract is a single file shared by both (`npm run sync:contract`).                                                                                                                                        |
| Lint and format | `npm run lint:check` and `npm run format:check` in `mintlens`, with the React Compiler rules on.                                                                                                                                                    |
| Secrets         | `npm run scan:secrets`, and automatically at the end of every release build.                                                                                                                                                                        |
| CI              | All of the above on every push, from a clean checkout on Linux: [`.github/workflows/ci.yml`](.github/workflows/ci.yml).                                                                                                                             |

## Repository layout

```
mintlens/            Expo app (scaffolded from solana-mobile expo-kit-wallet)
  src/app/           screens: Lens, Radar, Watchdogs, Me, token X-Ray, swap, scan, share, paste, wallet audit
  src/features/      X-Ray sections & extra checks, track-record card, home surfaces, wallet session, cluster
  src/lib/           API client, contract, storage, notifications, haptics, text extraction
  modules/           native Android modules (home-screen widget, Quick Settings tile, pinned shortcuts, wallet keep-alive)
  plugins/           config plugins: share intent, release signing, network security, private build paths
  scripts/           release build, secret scan, contract sync, stamp recovery tests
mintlens-api/        Cloudflare Worker
  src/               risk engine, X-Ray, Jupiter sell probe, LP exit & lookalikes, X post resolver, track record, Seeker identity, radar, wallet audit, alerts, auth, stamp, swap, Solana primitives
  scripts/           relayer keygen, independent on-chain track-record commitment verifier (verify-commitment.mjs) and pre-registered pool-age benchmark verifier (verify-benchmark.mjs)
  test/              node:test suites and response fixtures
docs/                screenshots, wallet test matrix & evidence, dApp Store listing kit
.github/workflows/   CI
```

## Known limits

- Tested on an emulator and a Xiaomi phone. A physical Seeker and Seed Vault Wallet remain untested.
- The server pauses the watchdogs of a wallet that has not opened MintLens for 14 days, keeping its rules, until the app checks in again.
- Some Android skins, HyperOS among them, pause apps that leave the screen. While a wallet request is open, MintLens holds a short, quiet foreground service (`shortService`, `types=0x00000800`) to stay ready for the wallet response — verified on a physical Xiaomi running HyperOS 4.0 / Android 17 (see [wallet matrix](docs/wallet-matrix.md)). If an answer is lost anyway, MintLens says so and opens its App info page, where battery restrictions can be lifted, instead of reporting a cancel.
- Watchdog alerts are collected by a periodic background task, so delivery can lag by the Android background-work interval. There is no push service by design: no device token ever leaves the phone.
- Sponsorship requires a funded relayer. Self-payment costs about 0.000005 SOL plus any wallet priority fee. Check the network and payer before signing.
- CoinGecko publishes liquidity add and remove events for pools on some DEXes only. For other pools the "liquidity pulled" check does not run, and Data coverage lists that source as "Not on this DEX".
- Sections that need the CoinGecko Analyst plan are shown as locked on a Demo key.
- When a wallet audit reads balances from Solana RPC (on a Demo key, or when CoinGecko's wallet data does not answer), it prices up to 60 tokens: SOL, then majors such as USDC, JUP and liquid-staking SOL, then the largest balances. Any others are still listed and counted, without a price.
- The Solana Fake Wallet test tool checks app identity by fetching `/.well-known/assetlinks.json` with a one-second timeout and can still show "Verification failed" even when Android App Links report `verified`. Those two checks are independent; **on any real wallet (Phantom, Seed Vault, Solflare), always stop and do not sign if an identity warning appears**. A build signed with another key (a debug build, your own keystore) does not match the published certificate until `ANDROID_CERT_SHA256` is set on your own backend.

## Data attribution and disclaimer

Data provided by [CoinGecko](https://www.coingecko.com/en/api). On-chain data provided by [GeckoTerminal](https://www.geckoterminal.com).

MintLens is an automated screening tool. Verdicts are estimates from data that can be incomplete, delayed or wrong. A "Low risk" verdict is not a recommendation to buy, and nothing here is financial advice.

## License

Apache-2.0. See [`LICENSE`](LICENSE).
