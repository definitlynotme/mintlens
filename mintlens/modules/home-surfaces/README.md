# home-surfaces

A local Expo module (Android only; autolinked, no config plugin) that puts MintLens on the phone outside the app:
a Watchdogs home-screen widget, an "X-Ray copied" Quick Settings tile, and launcher shortcuts. The JS side is
`src/lib/home-surfaces.ts`; on iOS or in Expo Go `HomeSurfaces` is `null` and every call is a no-op.

## What it does

- **Widget (4x2, `WatchdogWidgetProvider`).** It shows up to three enabled watchdogs. Each row has a verdict dot,
  the symbol, the score, liquidity and the 24 h change, all from CoinGecko on-chain data through the MintLens API.
  Below the rows are the last alert, "Updated hh:mm" (with the age in a caution colour once the data is an hour
  old or more) and "Data: CoinGecko". The Scan and Paste buttons and each row deep-link into the app (a row opens
  its X-Ray). JS writes the state to SharedPreferences after every watchdog poll (`pollAlerts`, foreground and
  background task) and on app start, then calls `updateWidgets`. The widget never fetches on its own.
  `requestPinAppWidget` comes from Me → "On your home screen" → Add widget.
- **Tile (`XRayTileService`, "X-Ray copied").** Tapping it collapses the shade and opens `mintlens://paste?auto=1`
  through `startActivityAndCollapse(PendingIntent)` on API 34+ (the Intent overload below that). It unlocks first
  if the phone is locked. `paste.tsx` reads the clipboard once MintLens has focus, because Android only lets the
  focused app read it, and hands the text to the share screen. `requestAddTileService` (API 33+) comes from
  Me → Add tile.
- **Shortcuts.** Dynamic shortcuts are Paste, Scan, Watchdogs and the last two X-Rays (from history). The X-Ray
  screen's pin button calls `requestPinShortcut` for that token. Its icon is a neutral ticker letter and never
  carries a verdict, because a verdict baked into a pinned icon would go stale.
- **Actionable alerts** (in `src/lib/notifications.ts`, not this module). Alerts have Open X-Ray, Exit to USDC (only
  for liquidity drop, price below and verdict worsens) and Mute 24 h. Every action opens the app in the
  foreground; nothing is signed in the background. Liquidity drops and verdicts that worsen to DANGER go to the
  `watchdog-critical` channel with a distinct vibration (test alerts never do). Exit opens the guarded swap prefilled as a max sell to USDC. Its quote shows a "Fair
  price (CoinGecko)" row, and it is gated when a buy pays 5% or more over CoinGecko.

## Verified on the emulator (AVD `seeker_dev_api36`, Pixel launcher, release build, 2026-12-09)

- Widget pin dialog → placed → filled within seconds with live Bonk and SKR rows, "Updated 7:21 PM" and
  "Data: CoinGecko"; tapping a row opens its X-Ray.
- The Add tile dialog adds the tile; with a token address on the clipboard, a tile tap opens its X-Ray; with an
  empty clipboard it shows "Nothing copied" and a Paste again button that works.
- Dynamic shortcuts are registered (Paste, Scan, Watchdogs, Bonk, SKR); the pinned SKR shortcut has a neutral
  ticker icon.
- The test alert is labelled "Test alert: …" and uses the live watchdog; the shade shows Open X-Ray, Exit to USDC
  and Mute 24 h. Open X-Ray goes to the X-Ray. Mute shows "Bonk muted for 24 h". With the process killed, Exit to
  USDC cold-starts into "Guarded swap · Bonk", set to sell with USDC selected and a "nothing to exit" notice for a
  wallet without Bonk. A 600k BONK quote shows "Fair price (CoinGecko) 0.1% below". It stops at the quote; nothing
  was signed.

## Not verified

- HyperOS and other OEM launchers: the pin dialogs for the widget, tile and shortcut, the widget layout at other
  cell sizes, and whether HyperOS's autostart rules block the background task that refreshes the widget.
- A tile tap while the "Nothing copied" screen is still open (it now re-reads the clipboard when MintLens comes
  back to the foreground). The emulator clipboard could not be emptied again to test this.
- The widget refresh from the background task on a schedule (only foreground polls and pin-time refresh were seen),
  and the critical-channel vibration on real hardware.
- A real alert (as opposed to a test alert) firing an action from a killed app on a physical phone.
