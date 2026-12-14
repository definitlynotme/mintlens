# Solana dApp Store listing kit

Everything needed to list MintLens on the Solana dApp Store: a checklist against the official requirements, the facts the publisher portal asks for, the listing copy, the store art and the publishing steps.

The requirements were checked against Solana Mobile's publishing documentation ([submit a new app](https://docs.solanamobile.com/dapp-store/submit-new-app), [listing page guidelines](https://docs.solanamobile.com/dapp-store/listing-page-guidelines), [build and sign an APK](https://docs.solanamobile.com/dapp-store/build-and-sign-an-apk), [pre-submission checklist](https://docs.solanamobile.com/dapp-store/checklist)), the [Publisher Policy](https://legal.solanamobile.com/publisher-policy-web) and the [Developer Agreement](https://legal.solanamobile.com/developer-agreement-web) on 8 December 2026. Steps marked **Publisher** need the publisher's own account, identity documents or wallet; nothing in this repository can do them.

## Checklist

| Requirement                                                                                                                                        | MintLens                                                                                                                                                | Status                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| A signed release APK, not a debug build                                                                                                            | `npm run release` signs with the release keystore, refuses the Android debug key and verifies the signature with `apksigner`                            | Ready                                      |
| An APK, not an Android App Bundle                                                                                                                  | [`mintlens-v1.1.1.apk`](https://github.com/definitlynotme/mintlens/releases/download/v1.1.1/mintlens-v1.1.1.apk)                                        | Ready                                      |
| A signing key of its own, never used for Google Play, and the same key for every update                                                            | A keystore created for MintLens alone; its certificate is in [App facts](#app-facts)                                                                    | Ready; keep the keystore backed up         |
| Supports arm64-v8a                                                                                                                                 | arm64-v8a, plus x86_64 for emulators                                                                                                                    | Ready                                      |
| At most 2 GB                                                                                                                                       | Well under: version 1.1.1 (`versionCode 6`) is 56.1 MiB (58.9 MB, `58,866,132` bytes, SHA-256 `b8de4d4cf71eb80f9d7a77568545cd2a27b268e8ce52a61ae2b4e902705a0a90`) | Ready                                      |
| Package name equal to the APK's application ID, not used by another app, never changed                                                             | `com.mintlens.app`                                                                                                                                      | Ready; the portal checks that it is unused |
| A higher versionCode for every update                                                                                                              | Set in `mintlens/app.json` (`android.versionCode`)                                                                                                      | Ready                                      |
| App name of at most 25 characters                                                                                                                  | MintLens (8)                                                                                                                                            | Ready                                      |
| Short description of at most 50 characters                                                                                                         | 35 characters, in [Listing copy](#listing-copy)                                                                                                         | Ready                                      |
| Icon 512 × 512 with an opaque background                                                                                                           | [`icon-512.png`](../../mintlens/assets/store/icon-512.png), RGB with no alpha channel                                                                   | Ready                                      |
| Banner 1200 × 600                                                                                                                                  | [`banner-1200x600.png`](../../mintlens/assets/store/banner-1200x600.png)                                                                                | Ready                                      |
| 4 to 8 previews with the dimensions of the first one (portrait 9:16 or landscape 16:9), at most 3 MB each, 1080 px or more on each side advised    | Eight portrait previews at 1080 × 1920 (299–499 KB each, system status bar cleanly removed) captured from the v1.1.0 (versionCode 3) release APK in [`screenshots/`](screenshots/) | Ready                                      |
| A public website about the app                                                                                                                     | <https://definitlynotme.github.io/mintlens/>                                                                                                            | Ready                                      |
| A privacy policy on its own public HTTPS page                                                                                                      | <https://mintlens-api.mark-wexler.workers.dev/privacy>                                                                                                  | Ready                                      |
| Terms of use on their own public HTTPS page                                                                                                        | <https://mintlens-api.mark-wexler.workers.dev/terms>                                                                                                    | Ready                                      |
| The privacy policy and the end-user terms reachable inside the app (Developer Agreement §2.1)                                                      | Me → Settings → **Privacy policy** and **Terms of use**                                                                                                 | Ready                                      |
| End-user terms with a warranty disclaimer, a limitation of liability and a statement that Solana Mobile is not a party (Developer Agreement §10.6) | `/terms` has the disclaimer, the limitation of liability and "Solana Mobile is not a party to them and is not responsible for MintLens or its content." | Ready                                      |
| A test account for App Review if anything is gated                                                                                                 | Nothing is gated: no account, any Mobile Wallet Adapter wallet works                                                                                    | Ready                                      |
| Wallet tests | [Phantom 26.46.0 and Solana Fake Wallet](../wallet-matrix.md) on a Xiaomi (HyperOS 4.0 / Android 17, builds 5–7 and v1.1.0 versionCode 3). Phantom showed an identity warning and needed retries for a devnet stamp; Fake Wallet finalized devnet stamp end to end and passed mainnet SIWS, Watchdogs, and X-post share-sheet checks on versionCode 3. | Retest on physical Seeker / Seed Vault Wallet and Solflare when available. |
| Publisher profile, identity verification, publisher wallet, support and contact email                                                              | —                                                                                                                                                       | **Publisher**                              |

There is no official pre-submission validator. The portal checks that every link is a public HTTPS page and processes the APK; `npx solana-mobile@latest doctor` only checks the development environment.

## App facts

|                              |                                                                                                                                                                                                       |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App name                     | MintLens                                                                                                                                                                                              |
| Package name                 | `com.mintlens.app`                                                                                                                                                                                    |
| Version                      | 1.1.1 (versionCode 6)                                                                                                                                                                                 |
| APK                          | [`mintlens-v1.1.1.apk`](https://github.com/definitlynotme/mintlens/releases/download/v1.1.1/mintlens-v1.1.1.apk) from the [Releases page](https://github.com/definitlynotme/mintlens/releases/latest) |
| Signing certificate SHA-256  | `C6:BF:16:A2:24:4A:CC:13:A9:AC:A7:B2:0D:23:42:12:0F:4D:33:16:B3:0C:62:AD:D2:46:32:16:5D:2B:92:E6`, the same fingerprint the API publishes in `/.well-known/assetlinks.json` for wallets               |
| Android                      | minSdk 24 (Android 7.0), targetSdk 36, portrait; a camera is used when present but not required                                                                                                       |
| Native code                  | arm64-v8a (Seeker and other phones), x86_64 (emulators)                                                                                                                                               |
| Size                         | Listed with the APK on the [Releases page](https://github.com/definitlynotme/mintlens/releases/latest)                                                                                                |
| App website                  | <https://definitlynotme.github.io/mintlens/>                                                                                                                                                          |
| Source code                  | <https://github.com/definitlynotme/mintlens>                                                                                                                                                          |
| Privacy policy               | <https://mintlens-api.mark-wexler.workers.dev/privacy>                                                                                                                                                |
| Terms of use                 | <https://mintlens-api.mark-wexler.workers.dev/terms>                                                                                                                                                  |
| License                      | Apache-2.0, see [`LICENSE`](../../LICENSE)                                                                                                                                                            |
| Support email, contact email | Filled in by the publisher in the portal                                                                                                                                                              |

Permissions in the APK, and why:

| Permission                                                               | Why                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CAMERA`                                                                 | Lens → **Scan a QR code**. Frames are read on the device and never uploaded or saved.                                                                                                                                                                             |
| `INTERNET`, `ACCESS_NETWORK_STATE`                                       | The MintLens API and Solana RPC.                                                                                                                                                                                                                                  |
| `POST_NOTIFICATIONS`                                                     | Watchdog alerts.                                                                                                                                                                                                                                                  |
| `VIBRATE`                                                                | A distinct haptic pattern for each verdict.                                                                                                                                                                                                                       |
| `RECEIVE_BOOT_COMPLETED`, `WAKE_LOCK`                                    | Background work: the task that collects watchdog results while the app is closed.                                                                                                                                                                                 |
| `FOREGROUND_SERVICE`                                                     | A short, quiet foreground service (type `shortService`, at most 3 minutes) that runs only while a Mobile Wallet Adapter request is open, so skins such as HyperOS do not freeze MintLens before the wallet answers. Also declared by the background-work library. |
| `com.google.android.c2dm.permission.RECEIVE`                             | Declared by the notifications library. MintLens never requests a push token; alerts are local notifications.                                                                                                                                                      |
| `com.google.android.finsky.permission.BIND_GET_INSTALL_REFERRER_SERVICE` | Declared by a library. MintLens does not read the install referrer.                                                                                                                                                                                               |
| `com.mintlens.app.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`              | Added by AndroidX for broadcasts that stay inside the app.                                                                                                                                                                                                        |

## Listing copy

Paste these as they are. Every claim in them is backed by the code in this repository; the [main README](../../README.md) says where each feature lives.

**App name**

```text
MintLens
```

**Short description** (35 of 50 characters)

```text
Rug-risk X-Ray for any Solana token
```

**Long description** (about 2,900 characters; the docs set no limit)

```text
MintLens puts a rug-risk check between a token link and the buy button.

Share a post or a token, pool or wallet link to MintLens (Birdeye, DexScreener, pump.fun, Jupiter and more), select an address in Chrome, scan a QR code, or paste an address, a .skr name or a $ticker. Seconds later you have an X-Ray of the token: a 0–100 score, a Low risk, Caution or High risk verdict, and every check behind it with its source.

What the X-Ray checks
• Liquidity depth, pool age, and valuation against liquidity
• Mint and freeze authority, read from the chain
• Holder concentration, the seven-day holder trend and creator holdings
• Whether buyers manage to sell, and buy and sell pressure
• Liquidity removed from the pool, on DEXes that report it
• GeckoTerminal trust score, CoinGecko listing and Token-2022 extensions
It also shows the largest recent trades and whether the most profitable wallets are selling.

Low risk is a high bar: a failed check, thin liquidity or a launch only days old keeps a token at Caution. If a core check cannot run, the verdict is capped at Caution and the screen says what was not checked.

Radar
Trending and just-launched Solana pools with a quick risk flag on every row, a vetted list, and tokenized stocks: open one to see each of its Solana tokens' premium or discount to CoinGecko's reference price.

Watchdogs
Arm a rule on any token — including one-tap suggestions from risky tokens in your connected wallet: price above or below a level, liquidity pulled, a sell-pressure spike, top holders accumulating, or a worse verdict. The server checks prices and liquidity every five minutes and rescans tokens for the other rules in rotation. Each rule alerts once per crossing as a local notification (no push-token tracking) with Open X-Ray, Exit to USDC and Mute 24 h actions. Holding 100 SKR or a Seeker Genesis Token raises the limit from 5 to 25 watchdogs.

Guarded swap
A Jupiter swap that runs the risk check first: price impact, your trade against pool depth, slippage set from liquidity, and a stop you must read through on high-risk tokens; a token whose buyers cannot sell is refused. You approve the exact transaction in your own wallet. MintLens takes no fee and never holds funds.

Verdict stamp
Sign the verdict onto Solana as a Memo transaction: a timestamped receipt of what you knew before you traded. On devnet MintLens can sponsor the network fee, so even an empty wallet can stamp.

Wallet audit
See which tokens in a wallet could actually be sold, with priced holdings and profit and loss: your own after you connect, or any address or .skr name before you copy-trade it.

Made for Seeker
• Connect, Sign In With Solana and signing through Mobile Wallet Adapter, with Seed Vault Wallet or any MWA wallet
• Your Seeker Genesis Token and .skr name on your profile
• Share sheet, text-selection menu, camera, and a distinct vibration for each verdict

Data provided by CoinGecko. On-chain data provided by GeckoTerminal. Swap routes by Jupiter.

MintLens screens for risk. It cannot promise that a token is safe, and nothing in it is financial advice.
```

**What's new** (required with every release)

```text
First release on the Solana dApp Store: token X-Ray with a 0–100 risk verdict, Radar with tokenized stocks, watchdog alerts, guarded Jupiter swaps, on-chain verdict stamps and wallet audits.
```

**Seeker features.** The publishing specification has an optional field for features specific to Solana Mobile devices; the docs do not say whether the portal shows it. If it does:

```text
Shows your Seeker Genesis Token and .skr name, read from Solana mainnet, and tags any audited wallet that holds the token. Holding 100 SKR or a Seeker Genesis Token raises the watchdog limit from 5 to 25. Connect and sign with Seed Vault Wallet through Mobile Wallet Adapter.
```

**Notes for App Review.** No portal field is documented for test instructions. Use this wherever the portal or a reviewer asks how to test:

```text
Open Lens → SKR for a scan without a wallet. MintLens starts on mainnet. For a test Memo, set both MintLens and the wallet to devnet. In Phantom select Settings → Developer Settings → Testnet Mode → Solana Devnet. Connect and sign in from Me. Open SKR → Stamp. Check for Devnet and Fee sponsored, then review the Memo in your wallet. Stop on a warning or block. View the receipt in Explorer. Watchdogs → Send test alert opens a local notification. Return both apps to mainnet after testing. No swap is required.
```

**Category.** The docs list no categories and say approved apps are placed in an appropriate one. If the portal asks, MintLens belongs with finance and trading tools.

## Store art

| Asset           | Requirement                                                                                                                     | File                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Icon            | 512 × 512, opaque background                                                                                                    | [`mintlens/assets/store/icon-512.png`](../../mintlens/assets/store/icon-512.png)                   |
| Banner          | 1200 × 600, shown behind the icon at the top of the listing                                                                     | [`mintlens/assets/store/banner-1200x600.png`](../../mintlens/assets/store/banner-1200x600.png)     |
| Feature graphic | Not in the current docs; the earlier publishing tool accepted an optional 1200 × 1200 image. Upload it only if the portal asks. | [`mintlens/assets/store/feature-1200x1200.png`](../../mintlens/assets/store/feature-1200x1200.png) |
| Previews        | 4 to 8, all 1080 × 1920 (9:16)                                                                                                  | [`screenshots/`](screenshots/)                                                                     |

- `python docs/dapp-store/generate-store-art.py` redraws the icon, banner and feature graphic from the brand drawing code (needs Pillow). `mintlens/scripts/generate-brand-assets.py` also writes into `mintlens/assets/store/`, so run the store script after it.
- `python docs/dapp-store/frame-screenshots.py <folder>` turns raw captures into the 1080 × 1920 previews; see [`screenshots/README.md`](screenshots/README.md).
- The demo video is landscape, and every preview must have the dimensions of the first one, so it is not part of the portrait set. A portrait 1080 × 1920 `.mp4` of at most 30 MB could be one of the eight.

## Publishing steps

The [Publisher Portal](https://publish.solanamobile.com) is the documented way to create the publisher profile and to submit a new app.

1. **Publisher.** Create an account at [publish.solanamobile.com](https://publish.solanamobile.com) with an email address and sign in with the code it sends.
2. **Publisher.** Create the publisher profile: individual or organization, a name, and a public website about the app or its developer. The app website above qualifies.
3. **Publisher.** Verify identity: KYC for an individual, KYB for an organization. A dApp can be added only after approval, and the Developer Agreement requires the developer to be 18 or older.
4. **Publisher.** Connect a browser-extension wallet such as Phantom or Solflare that holds a small amount of SOL. Solana Mobile advises a new wallet used only for publishing this app: it becomes the app's permanent publisher wallet and has to sign every future release.
5. **Publisher.** Add the dApp: package name `com.mintlens.app`, app website, support email, contact email, terms of use and privacy policy links, all listed in [App facts](#app-facts). Saving asks the wallet to approve the transaction that mints the App NFT.
6. Store listing: paste the [listing copy](#listing-copy) and upload the [store art](#store-art) and the previews.
7. **Publisher.** Releases → New Version: upload the APK or give its release URL, paste What's new, submit, and approve every signing request; skipping one stops the submission. The docs ask for "a small amount of SOL"; the open-source publishing client checks for at least 0.016 SOL before each release.
8. Review: apps are reviewed in the order they arrive, typically in 3 to 4 business days for a new app and 1 to 2 for an update. The result arrives by email, and an approved app goes live right away.

**Updates.** Raise `version` and `android.versionCode` in `mintlens/app.json`, build with `npm run release` and the same keystore, then add a new version in the portal or publish it with the [`dapp-store` CLI](https://docs.solanamobile.com/dapp-store/publishing-cli), which takes a portal API key and the publisher wallet's keypair.

## Before submitting

- `apksigner verify --print-certs` on the APK shows the certificate SHA-256 in [App facts](#app-facts). `npm run release` already runs this check.
- The website, privacy and terms links open in a private browser window.
- Repeat the [wallet tests](../wallet-matrix.md) on the exact release APK. Check Phantom identity warnings and verify the Seed Vault Wallet and Solflare paths.
- The previews were captured from the APK being submitted.

## Policy notes

How MintLens lines up with the parts of the Publisher Policy that matter for a risk-screening app with swaps:

- **Non-custodial.** Keys stay in the user's wallet; MintLens never asks for or stores credentials, and every transaction is approved in the wallet.
- **User data.** No account, no ads, no analytics SDKs. The privacy policy lists what is processed and how to delete it; watchdogs are deleted in the app.
- **Honest wording.** Verdicts read Low risk, Caution or High risk, never "safe", and the app and the terms say that a verdict is not financial advice.
- **Third parties.** CoinGecko and GeckoTerminal data is attributed wherever it is shown, and the terms state that MintLens is not affiliated with or endorsed by CoinGecko, Solana Mobile, Jupiter or any token issuer.
