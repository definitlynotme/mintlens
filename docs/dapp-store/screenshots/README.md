# dApp Store previews

Six portrait previews for the MintLens listing. The dApp Store takes 4 to 8 previews, sets the orientation from the first one (portrait 9:16 here) and requires every other preview to have the same dimensions, at most 3 MB each, with 1080 px or more on each side advised. All six are 1080 × 1920 PNG files in this folder, under the names below.

Two ways to make them:

1. **Framed (recommended).** Capture each screen at the device's own resolution (a 1080 × 2424 emulator, for example), name the raw files as below, put them in one folder and run, from the repository root:

   ```bash
   python docs/dapp-store/frame-screenshots.py <folder with the raw captures>
   ```

   Each capture is scaled into a 1080 × 1920 canvas on the brand background, under its caption, and written here. The script checks the size and the 3 MB limit.

2. **Plain.** Switch the emulator to a 9:16 screen before capturing (`adb shell wm size 1080x1920`, and `adb shell wm size reset` afterwards) and put the captures here as they are.

Rules for every capture:

- The release build of the APK that is being submitted, talking to the production API, so the data and the attribution are real. Nothing is edited after capture except cropping the system status bar if it shows notifications from other apps.
- Dark theme as shipped, no debug overlays, no developer menu.
- No personal data on screen: no account names, no e-mail addresses, no local file paths. Wallet addresses that appear are public on-chain addresses shown by the app itself.
- Keep "Data provided by CoinGecko" or the full attribution line in frame wherever the screen shows market data.
- Token names and artwork come from the market. Avoid tokens whose name or image is offensive, shows a real person, or imitates a brand from outside crypto: the Publisher Policy rules out anything likely to be confused with a third party's brand.

| #   | File                  | Screen and state to capture                                                                                                                                                                                     | Caption                                          |
| --- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| 1   | `01-xray-verdict.png` | Lens → **SKR · Seeker** under "Try one". Top of the X-Ray: token header, verdict badge and score, the one-line summary, and the attribution links right under it.                                               | Know before you ape                              |
| 2   | `02-why-verdict.png`  | Same X-Ray scrolled to **Why this verdict**: several checks visible, each with its score impact and source label (CoinGecko, GeckoTerminal, Solana RPC).                                                        | Every check, and where it came from              |
| 3   | `03-high-risk.png`    | X-Ray of a token the engine rates **High risk** (a drained or brand-new pool from Radar → Just launched), showing the red verdict and its deal-breakers.                                                        | The red flags that should stop you               |
| 4   | `04-radar.png`        | Radar → **Just launched** (or **Trending**), with the risk dots and reasons on each row and the legend "Deep and seasoned / Thin or young / Rug-prone" in view.                                                 | New and trending pools, pre-screened             |
| 5   | `05-watchdogs.png`    | Watchdogs tab while signed in: at least two armed rules, the `n / limit` counter and the **SKR holder perk** card. Optional variant: the notification shade showing a MintLens alert above the app.             | Alerts when price, liquidity or the verdict move |
| 6   | `06-guarded-swap.png` | Guarded swap on mainnet for a high-risk token: **Risk check: stop and read**, the warnings, price impact, "Your trade vs pool liquidity", and the **I read the warnings and want to swap anyway** switch (off). | A swap that checks the risk first                |

Reserve shots, if one of the six cannot be captured cleanly (the framing script knows their captions too):

| File                  | Screen and state to capture                                                                                             | Caption                                |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `07-wallet-audit.png` | Me → **Audit any wallet** for a public trader address: holdings flagged "Illiquid" or "Hard to exit", and the PnL card. | Which holdings you could actually sell |
| `08-stamp.png`        | The **Stamped on Solana devnet** receipt after **Sign with wallet**.                                                    | Your verdict, stamped on Solana        |
| `09-share-entry.png`  | The Android share sheet or the text-selection menu with **X-Ray with MintLens**.                                        | Share any post to get a verdict        |

Order in the listing: 1 → 6. The first two carry the product on their own; the swap is last because it is the only screen that needs mainnet.

The images in [`docs/screenshots/`](../../screenshots/) are 720 × 1616 captures of version 1.0.0 for the repository's front page. They are not store previews.
