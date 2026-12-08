import { ATTRIBUTION } from './contract.ts'

const UPDATED = 'December 7, 2026'
const TERMS_UPDATED = 'December 8, 2026'

function shell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · MintLens</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #05080f; color: #d7e0ee; font: 16px/1.65 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 720px; margin: 0 auto; padding: 48px 22px 72px; }
  h1 { font-size: 30px; line-height: 1.2; margin: 0 0 6px; color: #fff; letter-spacing: -0.02em; }
  h2 { font-size: 18px; margin: 34px 0 8px; color: #3df5b6; }
  p, li { color: #b4c0d3; }
  a { color: #2bd9f5; }
  code { background: #0f1726; padding: 2px 6px; border-radius: 6px; font-size: 14px; color: #e6edf7; }
  .muted { color: #6f7f97; font-size: 14px; }
  .brand { display: inline-block; font-weight: 700; letter-spacing: 0.08em; font-size: 13px; color: #3df5b6; margin-bottom: 18px; text-decoration: none; }
  footer { margin-top: 48px; padding-top: 18px; border-top: 1px solid #172033; font-size: 14px; color: #6f7f97; }
  table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 14px; }
  td, th { text-align: left; padding: 8px 10px; border-bottom: 1px solid #172033; color: #b4c0d3; }
  th { color: #e6edf7; }
</style>
</head>
<body>
<main>
<a class="brand" href="/">MINTLENS</a>
${body}
<footer>
  <a href="${ATTRIBUTION.coingecko.url}">${ATTRIBUTION.coingecko.label}</a> ·
  <a href="${ATTRIBUTION.geckoterminal.url}">${ATTRIBUTION.geckoterminal.label}</a><br>
  <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a>
</footer>
</main>
</body>
</html>`
}

export function landingPage(): string {
  return shell(
    'MintLens API',
    `<h1>MintLens API</h1>
<p class="muted">The data proxy behind MintLens, the pocket rug-check for Solana Seeker.</p>
<p>MintLens scans any Solana token and turns CoinGecko on-chain data into a plain-language risk verdict in seconds. This service is the only component that talks to CoinGecko: the API key lives here as a server secret and is never shipped in the app.</p>
<h2>Endpoints</h2>
<table>
<tr><th>Route</th><th>What it returns</th></tr>
<tr><td><code>GET /v1/xray/:mint</code></td><td>Token X-Ray: market, security, holders, order flow, liquidity events, verdict</td></tr>
<tr><td><code>GET /v1/ohlcv/:mint</code></td><td>Price candles for the token's deepest pool</td></tr>
<tr><td><code>GET /v1/radar</code></td><td>Trending and new Solana pools, vetted picks, SKR spotlight, tokenized stocks</td></tr>
<tr><td><code>GET /v1/rwa/:id</code></td><td>Tokenized stock detail with Solana premium / discount</td></tr>
<tr><td><code>GET /v1/search</code></td><td>Token search</td></tr>
<tr><td><code>GET /v1/wallet/:address</code></td><td>Wallet audit: holdings flagged by exit risk</td></tr>
<tr><td><code>/v1/auth/*</code></td><td>Sign-In With Solana session</td></tr>
<tr><td><code>/v1/alerts/*</code></td><td>Rug-watch alerts</td></tr>
<tr><td><code>/v1/swap/*</code></td><td>Risk-guarded swap quotes and transactions</td></tr>
<tr><td><code>/v1/stamp/*</code></td><td>On-chain verdict stamps</td></tr>
<tr><td><code>GET /v1/health</code></td><td>Service status and data tier</td></tr>
</table>
<p class="muted">MintLens output is information, not financial advice.</p>`,
  )
}

export function privacyPage(): string {
  return shell(
    'Privacy Policy',
    `<h1>Privacy Policy</h1>
<p class="muted">Last updated ${UPDATED}</p>
<p>MintLens is a token risk scanner for Solana. It is built to work with as little personal data as possible: no account, no email, no advertising and no analytics SDKs.</p>

<h2>What MintLens processes</h2>
<ul>
<li><strong>Token addresses you scan.</strong> Sent to the MintLens API so it can fetch market data. They are not linked to you.</li>
<li><strong>Your wallet's public address.</strong> Only if you connect a wallet. It is used to read public balances, to sign you in, and to store your alerts. MintLens never sees or stores private keys or seed phrases; signing always happens inside your wallet app.</li>
<li><strong>Alerts you create.</strong> Stored on the MintLens API under your public wallet address (token, condition, threshold) and deleted when you delete the alert.</li>
<li><strong>Addresses you audit.</strong> When you audit a wallet, its public address is sent to the MintLens API to look up public on-chain balances.</li>
<li><strong>Technical logs.</strong> Our hosting provider may keep short-lived request logs (such as IP address and timestamp) for security and abuse prevention.</li>
</ul>

<h2>What stays on your device</h2>
<ul>
<li><strong>Camera.</strong> Used only to read QR codes. Frames are processed on the device and are never uploaded or saved.</li>
<li><strong>Clipboard and shared text.</strong> Read only when you tap paste or share text to MintLens, to find a token address in it.</li>
<li><strong>Scan history and watchlist.</strong> Stored locally on your device.</li>
<li><strong>Notifications.</strong> Alerts are shown as local notifications generated on your device.</li>
</ul>

<h2>Third parties</h2>
<ul>
<li><strong>CoinGecko / GeckoTerminal</strong> provide the market and on-chain data. Requests are made by the MintLens API, so CoinGecko does not receive your IP address or wallet address from the app.</li>
<li><strong>Solana RPC providers</strong> receive the public addresses and transactions needed to read balances and submit transactions you sign.</li>
<li><strong>Jupiter</strong> provides swap routes. Quote requests are made by the MintLens API.</li>
<li><strong>Your wallet app</strong> handles approvals through the Solana Mobile Wallet Adapter under its own privacy policy.</li>
</ul>

<h2>What MintLens does not do</h2>
<p>MintLens does not sell personal data, does not use it for advertising, and does not track you across apps or websites.</p>

<h2>Retention and deletion</h2>
<p>Alerts and alert history are kept until you delete them, and alert history expires automatically after 30 days. Disconnecting your wallet in the app removes your local session. To have server-side alert data for a wallet removed, delete the alerts in the app or contact us through the project's public repository.</p>

<h2>Children</h2>
<p>MintLens is not directed to anyone under 18.</p>

<h2>Changes</h2>
<p>If this policy changes, the updated version will be published at this address with a new date.</p>`,
  )
}

export function termsPage(): string {
  return shell(
    'Terms of Use',
    `<h1>Terms of Use</h1>
<p class="muted">Last updated ${TERMS_UPDATED}</p>

<h2>What MintLens is</h2>
<p>MintLens is an information tool. It summarises publicly available market and on-chain data about Solana tokens into a risk verdict. It is provided free of charge, as is.</p>

<h2>Not financial advice</h2>
<p>Nothing in MintLens is financial, investment, legal or tax advice. A "Low risk" verdict is not a recommendation to buy and does not mean a token is safe; a "High risk" verdict is not a statement of fact about any person or project. Verdicts are automated estimates based on data that can be incomplete, delayed or wrong. Always do your own research. You alone are responsible for your decisions and for any loss.</p>

<h2>Your wallet and your transactions</h2>
<p>MintLens is non-custodial. It never holds your funds or keys. Every transaction is built for your review and must be approved by you in your own wallet app. Blockchain transactions are irreversible; MintLens cannot cancel or refund them. Swaps are routed through third-party liquidity (Jupiter) and are subject to slippage, fees and the risks of the underlying tokens.</p>

<h2>Data sources</h2>
<p>Market and on-chain data is provided by CoinGecko and GeckoTerminal and is used under their terms. MintLens is not affiliated with or endorsed by CoinGecko, Solana Mobile, Jupiter or any token issuer. Availability and accuracy of third-party data are not guaranteed.</p>

<h2>Acceptable use</h2>
<p>Do not abuse the service, attempt to overload or scrape the API, or use MintLens for anything unlawful where you live. Access may be rate limited or suspended to protect the service.</p>

<h2>No warranty and limitation of liability</h2>
<p>MintLens is provided "as is" without warranties of any kind. To the maximum extent permitted by law, the authors are not liable for any loss or damage arising from use of the app or reliance on its output.</p>

<h2>Solana dApp Store</h2>
<p>These terms are between you and the authors of MintLens only: Solana Mobile is not a party to them and is not responsible for MintLens or its content.</p>

<h2>Changes</h2>
<p>These terms may be updated; the current version is always available at this address.</p>`,
  )
}
