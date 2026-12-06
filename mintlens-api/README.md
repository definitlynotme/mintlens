# mintlens-api — MintLens Backend Proxy (Cloudflare Worker)

Server-side proxy for the MintLens Seeker mobile app so **zero CoinGecko API keys ever ship in the APK or Git repo**.

## Endpoints
- `GET /v1/health` — Service status + attribution metadata.
- `GET /v1/xray/:mint` — Parallel fan-out across CoinGecko Analyst Solana on-chain endpoints (`/tokens/:mint`, `/info`, `/top_holders`, `/holders_chart`, `/top_traders`, `/pools`, `/trades`, `/liquidity_events`) + deterministic Rug-Shield risk score (`SAFE` / `CAUTION` / `DANGER`).
- `GET /v1/ohlcv/:mint?tf=hour&aggregate=1&limit=48` — Candlestick OHLCV feed for native charts.
- `GET /v1/radar` — Solana trending pools, new pools, RWA tokenized stocks (`/rwas/markets`), and pinned `SKR` spotlight.
- `GET /v1/wallet/:pubkey` — Connected wallet CoinGecko balances + realized/unrealized PnL.
- `POST /v1/auth/siws` — Ed25519 Sign-In-With-Solana verification issuing a wallet-scoped HS256 JWT.
- `GET / POST / DELETE /v1/alerts` — Wallet-scoped Watchdog Alert rules (price, liquidity drain %, whale concentration, sell-pressure surge).

## Local Development & Testing
```bash
# Run built-in Node 24 unit tests (zero external keys needed)
npm test

# Copy local secrets template (NEVER commit .dev.vars)
cp .dev.vars.example .dev.vars
```

## Production Deploy (Human Action)
```bash
npx wrangler login
npx wrangler secret put COINGECKO_API_KEY
npx wrangler secret put SESSION_SECRET
npx wrangler deploy
```

> Data provided by CoinGecko (https://www.coingecko.com/en/api) • On-chain data by GeckoTerminal (https://www.geckoterminal.com).
