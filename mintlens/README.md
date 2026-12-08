# MintLens app

The Android app. Product overview, screenshots, and how CoinGecko and Solana Mobile are used are in the [repository README](../README.md).

Scaffolded from the official Solana Mobile template (`npx solana-mobile create … --template expo-kit-wallet`): Expo SDK 58, React Native 0.88 on the New Architecture, [`@solana/kit`](https://www.solanakit.com/), [`@wallet-ui/react-native-kit`](https://wallet-ui.dev/) for Mobile Wallet Adapter, `@solana-mobile/skr-genesis-token` and `@solana-mobile/skr-domain` for Seeker identity.

## Run

```bash
npm install
cp .env.example .env     # EXPO_PUBLIC_API_BASE_URL = your MintLens API (a public URL, never a key)
npm run android          # development build on a connected device or emulator
```

The app needs native modules, so it runs as a development build, not in Expo Go.

To use a local API, leave `EXPO_PUBLIC_API_BASE_URL` unset, start `npm run dev` in [`../mintlens-api`](../mintlens-api) and forward the port:

```bash
adb reverse tcp:8787 tcp:8787
```

On an emulator, install the [Solana Fake Wallet](https://github.com/solana-mobile/mobile-wallet-adapter/releases) to approve wallet requests.

## Release APK

```bash
npm run release -- --api https://<your-worker>.workers.dev
```

The script ([`scripts/build-release.mjs`](scripts/build-release.mjs)) regenerates the native project, builds `assembleRelease`, verifies the signature and scans the result for secrets. Output: `dist/mintlens-v<version>.apk`.

Signing material comes from the environment or from a private file outside the repository (`MINTLENS_SIGNING_ENV`, default `~/.mintlens/release-signing.env`):

```
MINTLENS_KEYSTORE_PATH=/absolute/path/to/release.jks
MINTLENS_KEYSTORE_PASSWORD=<keystore password>
MINTLENS_KEY_ALIAS=<key alias>
MINTLENS_KEY_PASSWORD=<key password>
```

Create a keystore once with `keytool -genkeypair -storetype PKCS12 -keystore release.jks -alias mintlens -keyalg RSA -keysize 4096 -validity 10950`, and keep it: every update must be signed with the same key.

## Scripts

|                                                                     |                                                                               |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `npm run android`                                                   | Development build and install.                                                |
| `npm run release`                                                   | Signed release APK, verified and scanned.                                     |
| `npm run scan:secrets`                                              | Scan everything git would publish (add `-- --apk <file>` to scan an APK too). |
| `npm run typecheck` · `npm run lint:check` · `npm run format:check` | Quality gates.                                                                |
| `npm run sync:contract`                                             | Copy the API contract from `../mintlens-api/src/contract.ts`.                 |

## Where things are

```
src/app/(tabs)/        Lens (home), Radar, Watchdogs, Me
src/app/token/         X-Ray screen
src/app/swap.tsx       guarded swap
src/app/scan.tsx       QR and Solana Pay scanner
src/app/share.tsx      landing screen for text shared from other apps
src/app/wallet/        wallet audit
src/features/xray/     X-Ray sections, Watch / Stamp / Share sheets
src/features/wallet/   wallet session (MWA + Sign In With Solana), stamp and swap execution
src/lib/               API client and contract, storage, notifications, haptics, text extraction, theme
plugins/               share intent, release signing, network security, Windows build path fix
```

## Deep links

`mintlens://token/<mint>`, `mintlens://wallet/<address>`, `mintlens://scan`, `mintlens://settings`. Shared text and the text-selection menu arrive at `mintlens://share`.
