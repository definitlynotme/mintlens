# dApp Store previews

Eight portrait previews for the MintLens listing. The dApp Store takes 4 to 8 previews, sets the orientation from the first one (portrait 9:16 here) and requires every other preview to have the same dimensions, at most 3 MB each, with 1080 px or more on each side advised. All eight are 1080 × 1920 PNG files in this folder (299–499 KB each), framed with `--crop-top 128` to remove the Android status bar, under the names below.

Two ways to make them:

1. **Framed (recommended).** Capture each screen at the device's own resolution (a 1080 × 2424 emulator, for example), name the raw files as below, put them in one folder and run, from the repository root:

   ```bash
   python docs/dapp-store/frame-screenshots.py <folder with the raw captures> --crop-top 128
   ```

   Each capture is scaled into a 1080 × 1920 canvas on the brand background, under its caption, and written here. The script checks the size and the 3 MB limit.

2. **Plain.** Switch the emulator to a 9:16 screen before capturing (`adb shell wm size 1080x1920`, and `adb shell wm size reset` afterwards) and put the captures here as they are.

Rules for every capture:

- The release build of the APK that is being submitted, talking to the production API, so the data and the attribution are real. Nothing is edited after capture except cropping the system status bar if it shows notifications from other apps.
- Dark theme as shipped, no debug overlays, no developer menu.
- No personal data on screen: no account names, no e-mail addresses, no local file paths. Wallet addresses that appear are public on-chain addresses shown by the app itself.
- Keep "Data provided by CoinGecko" or the full attribution line in frame wherever the screen shows market data.
- Token names and artwork come from the market. Avoid tokens whose name or image is offensive, shows a real person, or imitates a brand from outside crypto: the Publisher Policy rules out anything likely to be confused with a third party's brand.

| #   | File                      | Screen and state to capture                                                                                                                                                                                             | Caption                           |
| --- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| 1   | `01-xray-verdict.png`     | Lens → **SKR · Seeker** under "Try one". Top of the X-Ray: token header, verdict badge and score, the one-line summary, and the attribution links right under it.                                                       | Know before you ape               |
| 2   | `02-track-record.png`     | Lens tab scrolled to **Does the verdict hold up?**: live prospective accuracy card with `$5K+` High risk / Caution / Low risk breakdown and confirmed hourly devnet SHA-256 commitments.                                | Proven on-chain: 85% vs 0%        |
| 3   | `03-high-risk.png`        | X-Ray of a token the engine rates **High risk** (a drained or brand-new pool from Radar → Just launched), showing the red verdict and its deal-breakers.                                                                | Red flags that stop you           |
| 4   | `04-exit-lookalikes.png`  | X-Ray scrolled to **Exit, sell test and lookalikes**: live Jupiter exit quote, LP exit check, and same-ticker lookalike ranking (or above-the-fold impostor banner).                                                    | Exit quote, LP lock & clones      |
| 5   | `05-radar.png`            | Radar → **Trending** (or **Just launched**), with the SKR spotlight card, risk dots and reasons on each row, and zero truncated volume columns.                                                                         | New & trending, pre-screened      |
| 6   | `06-watchdogs.png`        | Watchdogs tab while signed in: armed rules, the `n / limit` counter, wallet/recent watch chips and the **Seeker / SKR perk** card.                                                                                      | Rug alerts when risk moves        |
| 7   | `07-guarded-swap.png`     | Guarded swap on mainnet for a high-risk token: **Risk check: stop and read**, CoinGecko fair price, price impact, and the **I read the warnings and want to swap anyway** switch (off).                                 | Swaps guarded by live risk        |
| 8   | `08-wallet-audit.png`     | Me → **Audit any wallet** for `gm.skr`: **Seeker Genesis verified**, `.skr` name, CoinGecko realized/unrealized PnL and exit-risk holdings.                                                                             | Audit any wallet or .skr name     |

Reserve shots, if one of the eight needs to be swapped (the framing script knows their captions too):

| File                 | Screen and state to capture                                                      | Caption                         |
| -------------------- | -------------------------------------------------------------------------------- | ------------------------------- |
| `09-stamp.png`       | The **Stamped on Solana devnet** receipt after **Sign with wallet**.             | Your verdict, stamped on Solana |
| `10-share-entry.png` | The Android share sheet or the text-selection menu with **X-Ray with MintLens**. | Share any post to get a verdict |

Order in the listing: 1 → 8. The first three carry the product on their own (verdict, on-chain proof, and real mainnet impostor catch).

The images in [`docs/screenshots/`](../../screenshots/) are 720 × 1515 captures of version 1.1.0 (versionCode 3, status bar cropped) for the repository's front page. They are not store previews.
