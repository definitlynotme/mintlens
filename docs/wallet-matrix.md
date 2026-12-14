# Wallet matrix

These tests used Mobile Wallet Adapter (MWA). Seeker Connect needs separate device verification. This page lists only what somebody actually ran,
with the wallet version, the device, the date and the evidence. Expectations for untested wallets are kept apart
and say so.

A row moves into "Tested" only with a date, a version and evidence (a screenshot or an Explorer link).

## Tested

| Wallet | Version | Device | Date | Connect | Sign in (SIWS) | Fee-sponsored stamp | Wallet-request recovery | Evidence |
|---|---|---|---|---|---|---|---|---|
| Solana Fake Wallet | `tools/fakewallet-v1-release.apk` | Android 16 emulator (`seeker_dev_api36`) | 2026-12-08 | Pass (devnet) | Pass | Pass (MintLens v1.1.0, stamp without compute budget) | n/a | README, "Tested end to end with v1.1.0" |
| Solana Fake Wallet | same | same | 2026-12-09 | Pass (devnet) | Pass | Not run in this build | Pass: deliberate Back → "Cancelled"; app frozen 5 s → "Wallet answer missed" with App settings; prompt left open → "Wallet did not respond" after ~90 s | Keep-alive hand-over, screenshots e3–e6 |
| Solana Fake Wallet | 1.0 (code 1) | Xiaomi 2410DPN6CC, HyperOS 4.0, Android 17, MintLens build5 | 2026-12-12 | Pass on devnet and mainnet. Switching networks disconnected the wallet. | Pass on devnet | Pass on devnet. The SKR memo finalized in slot 532306970. | After at least 9 s in the wallet, connect, SIWS and stamp approvals returned successfully. Back from an open connect request returned to Me with the wallet disconnected. | [Phone receipt](evidence/2026-12-12-hyperos-build5-stamp.png) · [Finalized devnet transaction](https://explorer.solana.com/tx/9Qi77fhRriAywgREaiMyM49XuqbfnQfdTXT2rnFJKK6xB6gQXnvnVjyyFzzasHW4Jv19S8VTvrDzT3NAD8xBn8x?cluster=devnet) |
| Phantom (Android) | 26.46.0 (57120) | Xiaomi 2410DPN6CC, HyperOS 4.0, Android 17, MintLens build5 | 2026-12-13 | Mainnet and devnet connected with an identity warning. Mainnet reconnect persisted across restart. | Pass on mainnet. The same account reused its session on devnet. | SKR, CAUTION 71/100, finalized in devnet slot 532540812. | With both apps on devnet, two stalled attempts and an expired transaction preceded success on attempt four. | [SIWS](evidence/2026-12-13-phantom-siws.png) · [Receipt](evidence/2026-12-13-phantom-stamp.png) · [Explorer](https://explorer.solana.com/tx/4p2AF7qmQK59PWbYuNWEBZZ5Gyxy4fwiSCjsuVFRFju5RopdAcBfCUM5YNA8XWz7RYD3D1zsNnaN7ZLaAybzcxit?cluster=devnet) |
| Solana Fake Wallet | 1.0 (code 1) | Xiaomi 2410DPN6CC, HyperOS 4.0, Android 17, MintLens build6 | 2026-12-13 | Pass on devnet. Android App Links verified for `mintlens-api.mark-wexler.workers.dev`. | Pass on devnet | Pass on devnet. Simulated internal error stayed on `Fee sponsored` without falling into self-pay; manual retry finalized (`2xvZs9cW6i…a1ktavUyfd`). | Network mismatch prompt offered **Switch to devnet** before opening the wallet; Phantom still showed the identity warning and was safely abandoned with no self-pay fallback. | [Network check](evidence/2026-12-13-build6-network.png) · [Wallet error](evidence/2026-12-13-build6-wallet-error.png) · [Receipt](evidence/2026-12-13-build6-stamp.png) |
| Solana Fake Wallet | 1.0 (code 1) | Xiaomi 2410DPN6CC, HyperOS 4.0, Android 17, MintLens v1.1.0 (build7) | 2026-12-13 | Pass on devnet. Clean disconnect and return to mainnet verified. | Pass on devnet (native SIWS) | Pass on devnet. SKR LOW RISK 78/100 memo finalized in devnet slot 532565287. | End-to-end demo run also verified Watchdogs (2 armed rules + SKR perk), `gm.skr` Seeker Genesis audit, Radar/RWA, Mainnet Guarded Swap, and the unified 24 h / 72 h track-record card. | [24 h card](evidence/2026-12-13-build7-24h.png) · [72 h card](evidence/2026-12-13-build7-72h.png) · [Finalized devnet transaction](https://explorer.solana.com/tx/4FipPjgJgapa6NTrxN2RxfJjTbcgHU8s1Nwpv5gHF7yKtMYExLL9FsfryaAsihi9sf8FF5mgsSrdvuWd61Y6JBu7?cluster=devnet) |
| Solana Fake Wallet | 1.0 (code 1) | Xiaomi 2410DPN6CC, HyperOS 4.0, Android 17, MintLens v1.1.0 (versionCode 3) | 2026-12-13 | Pass on mainnet via MWA chooser. | Pass on mainnet (native SIWS against live API) | Not re-run (unchanged stamp path; verified in build7 above) | Smoke-tested all 8 dApp Store screens on release APK (`c7bee0bd…`): live Track Record (`88/88` devnet commitments), real mainnet fake `$SKR` impostor banner (`0/100`), honest Jupiter exit quote, unclipped Radar, 2 armed Watchdogs (`Bonk` + `SKR`), Guarded Swap (`HALH`), `gm.skr` wallet audit, and Android Share Sheet X-post resolution (`/v1/resolve-post`). | [Track record](dapp-store/screenshots/02-track-record.png) · [Fake SKR impostor](dapp-store/screenshots/03-high-risk.png) · [Exit & lookalikes](dapp-store/screenshots/04-exit-lookalikes.png) · [Watchdogs](dapp-store/screenshots/06-watchdogs.png) |
| Solana Fake Wallet | 1.0 (code 1) | Xiaomi 2410DPN6CC, HyperOS 4.0, Android 17, MintLens v1.1.2 (versionCode 7) | 2026-12-14 | Pass on mainnet. Fake Wallet displayed **`Status: Verification successful`** · **`Scope: app,10601`** with the MintLens icon; Android App Links reported `verified`. | Pass on mainnet (Ed25519 SIWS against live API v1.1.2 → `Signed in`). | Not re-run (unchanged stamp path; verified in build7 above). | **1-tap Decline** returned immediately to MintLens with `"Declined in wallet"` and zero second authorization popup (verified in logcat). Empty-wallet swap transitioned `Updating quote… → Checking balance… → Recheck balance` with zero `Review in wallet` flash. Unlisted `$SKR` (`2Q1v…eyo2`) paused at `0.05 SOL` → 1-tap switch to listed `$SKR` (`SKRb…ZhW3`) preserved `0.05 SOL`. Watchdogs `Send test alert` → notification shade `EXIT TO USDC` opened listed SKR sell screen with empty-holding notice. | [Verified identity](evidence/2026-12-14-v112-fakewallet-verified.png) · [1-tap Decline](evidence/2026-12-14-v112-single-decline.png) · [SIWS](evidence/2026-12-14-v112-siws-signed-in.png) · [Checking balance](evidence/2026-12-14-v112-checking-balance.png) · [Recheck balance](evidence/2026-12-14-v112-empty-wallet-recheck.png) · [SKR switch 0.05 SOL](evidence/2026-12-14-v112-skr-switched-005.png) · [Test alert → Exit](evidence/2026-12-14-v112-exit-to-usdc.png) |

The build5 APK installed on the Xiaomi had SHA-256 `db599b9c98ca76223a66c95ef223a9a74996baf87191f9d0759597a18f75a1c3`.
The earlier v1.1.0 (build7 / versionCode 2) APK verified on the same Xiaomi had SHA-256 `00b11032c0ff6b68a5020bf2029e328fcd20cd7a06a1b01009c13334e85ac077`.
The v1.1.0 (versionCode 3) APK verified on the same Xiaomi had SHA-256 `c7bee0bd6ed7e13e37355c4fd044b18534ed9713f6f102da11bb18e54fa80a85`.
The current release **v1.1.2 (versionCode 7)** APK verified on the same Xiaomi has SHA-256 `6fece12408b07590403de180d28aa99a61e1f7027a5d75f2ba7de2dc0af2a40a` (`58,885,472` bytes).
Notice on Fake Wallet identity verification: Solana Mobile's `URISourceVerifier` enforces a strict 1.0-second HTTP timeout when fetching `/.well-known/assetlinks.json`. On the physical Xiaomi's fast network (warm response ~270 ms), Fake Wallet succeeded and displayed `Status: Verification successful` (`Scope: app,10601`); on slower proxied/emulator networks where TLS setup exceeds 1.0 s, Fake Wallet reports `"Verification failed"` even when Android App Links are `verified`. Never ignore an identity warning in a real production wallet.
For the Fake Wallet run, Android reported `isForeground=true` and `types=0x00000800` while each wallet prompt was open. A later idle check found no MintLens service running.
The devnet RPC returned the same token, score and timestamp as the phone receipt, with `finalized` status and no transaction error.

### Phantom on the Xiaomi

- The APK certificate and `/.well-known/assetlinks.json` matched. Google's Digital Asset Links check returned `linked: true`. Phantom still showed an [identity warning](evidence/2026-12-13-phantom-identity.png). No wallet verification badge is claimed.
- With Phantom on mainnet, the [devnet request was blocked](evidence/2026-12-13-phantom-blocked.png). That request was abandoned. No mainnet transaction was sent. For a sponsored test, set both MintLens and Phantom to devnet. In Phantom use Settings → Developer Settings → Testnet Mode → Solana Devnet. Stop if a wallet warns or blocks a request.
- On devnet one failed attempt misleadingly reported a low SOL balance and another [timed out](evidence/2026-12-13-phantom-devnet-timeout.png). The signed Memo on the successful attempt matched the receipt at `2026-12-13T07:00:43Z`. Devnet RPC reported `finalized` and no error. Both apps were returned to mainnet.
- The follow-up build asks for the same network before opening the wallet. A sponsored request that fails can no longer start a self-paid transaction. A separate **Pay fee** action is available when the relayer declines or the wallet explicitly lacks sign-only support. These changes are separate from the build5 phone results above.

## Not tested yet (expectations, not results)

| Wallet | What we expect | Why |
|---|---|---|
| Seed Vault Wallet (Seeker) | Connect and sign in should work. The stamp should survive the wallet's fee rewrite. | Seed Vault raises `SetComputeUnitPrice` below 100,000 µlamports (MWA issue #1459). The stamp now starts at 100,000, and the relayer accepts bounded compute-budget edits. No Seeker was available to test. |
| Solflare | Connect on mainnet should work. A devnet stamp may fail. | MWA maintainers reproduced a devnet "network mismatch" bug (MWA issue #958). |
| Backpack, Jupiter Mobile | Unknown | Listed as MWA-compatible on wallets.solanamobile.com. No devnet mode is documented. |

## How the stamp tolerates wallet fee edits

Some wallets change the fee instructions of a transaction before they sign it. Phantom adds a priority fee, and
Seed Vault raises a low one. The MintLens relayer re-checks the signed transaction and accepts it when:

- the fee payer, the signers and the memo are unchanged;
- the only other instructions are `SetComputeUnitLimit` (at most 200,000 units), `SetComputeUnitPrice` (at most
  2,000,000 µlamports) and `SetLoadedAccountsDataSizeLimit`, each at most once;
- the priority fee is at most 100,000 lamports.

Anything else is refused with `stamp_edited`, and the relayer does not sign. The user's signature is verified
over the exact message the wallet returned.

## Seeker Connect

| Path | Status |
|---|---|
| Certified (Seeker's built-in wallet) | **Not tested.** No Seeker device was available. |
| Fallback (any MWA wallet) | Not tested yet. |
