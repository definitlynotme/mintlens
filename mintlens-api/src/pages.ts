import { BENCHMARK_CASE_STUDIES, BENCHMARK_PROTOCOL, type BenchmarkHorizonComparison, type BenchmarkPeriodReport, type BenchmarkReport } from './benchmark.ts'
import { ATTRIBUTION, type RiskVerdict, type XRayResponse } from './contract.ts'
import type { BaselineGroup, BucketStats, CalibrationStats, CommitStatus, HorizonStats, OutcomeClass, Proportion, RuleHorizon, ScoreFit, TrackReport, VerdictBucket } from './trackrecord.ts'
import { fmtPrice, fmtUsd, shortAddress } from './util.ts'

const UPDATED = 'December 14, 2026'
const TERMS_UPDATED = 'December 8, 2026'

function shell(title: string, body: string, headExtra = ''): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · MintLens</title>
${headExtra}<style>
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
<tr><td><code>GET /v1/xray/:mint/extra</code></td><td>Extra checks beside the verdict: LP exit check, ticker lookalikes, and Jupiter sell probe</td></tr>
<tr><td><code>GET /token/:mint</code></td><td>Shareable web preview and Android App Link landing page for any Solana token</td></tr>
<tr><td><code>GET /v1/resolve-post</code></td><td>Resolves a public X/Twitter post URL to its text for share-sheet token extraction</td></tr>
<tr><td><code>GET /v1/ohlcv/:mint</code></td><td>Price candles for the token's deepest pool</td></tr>
<tr><td><code>GET /v1/radar</code></td><td>Trending and new Solana pools, vetted picks, SKR spotlight, tokenized stocks</td></tr>
<tr><td><code>GET /v1/rwa/:id</code></td><td>Tokenized stock detail with Solana premium / discount</td></tr>
<tr><td><code>GET /v1/search</code></td><td>Token search</td></tr>
<tr><td><code>GET /v1/wallet/:address</code></td><td>Wallet audit: holdings flagged by exit risk</td></tr>
<tr><td><code>/v1/auth/*</code></td><td>Sign-In With Solana session</td></tr>
<tr><td><code>/v1/alerts/*</code></td><td>Rug-watch alerts</td></tr>
<tr><td><code>/v1/swap/*</code></td><td>Risk-guarded swap quotes and transactions</td></tr>
<tr><td><code>/v1/stamp/*</code></td><td>On-chain verdict stamps</td></tr>
<tr><td><code>GET /v1/track-record</code></td><td>Track record: how MintLens verdicts held up 24 and 72 hours later (<a href="/track-record">page</a>, raw data per UTC day listed at <code>/v1/track-record/samples</code>, as JSON and CSV; hourly commitments on Solana devnet at <code>/v1/track-record/commitments</code>; the frozen method as hashed at <code>/v1/track-record/method</code>; pre-registered equal-budget pool-age benchmark at <code>/v1/track-record/benchmark</code> and frozen protocol at <code>/v1/track-record/benchmark/protocol</code>; a compact summary at <code>/v1/track-record/card</code>)</td></tr>
<tr><td><code>GET /v1/health</code></td><td>Service status and data tier</td></tr>
</table>
<p class="muted">MintLens output is information, not financial advice.</p>`,
  )
}

/** Everything a token's creator chose (its symbol, its name) is escaped before it goes into a page. */
function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

function rate(h: HorizonStats, liftNote: string): string {
  if (h.measured === 0) return '<span class="muted">no outcomes yet</span>'
  const interval = h.ci95 ? `<br><span class="muted">95% CI ${h.ci95[0]}–${h.ci95[1]}%</span>` : ''
  const lift = liftNote && h.lift !== null ? `<br><span class="muted">×${h.lift.toFixed(2)} ${liftNote}</span>` : ''
  return `<strong>${h.collapsedPct}%</strong> (${h.collapsed} of ${h.measured})${interval}${lift}`
}

function change(h: HorizonStats): string {
  const value = h.medianPriceChangePct
  return value === null ? '—' : `${value > 0 ? '+' : ''}${value}%`
}

/**
 * One table of groups, closed by its reference row (all sampled tokens, or all of a liquidity band). Each group's
 * collapse rate carries its lift over the reference; the reference row its own lift over all sampled tokens, if any.
 */
function statsTable(rows: BucketStats[], first: string, reference: BucketStats, liftNote: string, referenceLiftNote = '', medians = true): string {
  const median = (b: BucketStats) => (medians ? `<td>${change(b.h24)} / ${change(b.h72)}</td>` : '')
  const row = (b: BucketStats, note: string, cls = '') =>
    `<tr${cls}><td>${escapeHtml(b.label)}${b.incomplete > 0 ? `<br><span class="muted">${b.incomplete} with gaps</span>` : ''}</td><td>${b.n}</td><td>${rate(b.h24, note)}</td><td>${b.h24.pending}</td><td>${rate(b.h72, note)}</td><td>${b.h72.pending}</td>${median(b)}</tr>`
  return `<div class="scroll"><table>
<tr><th>${first}</th><th>Tokens</th><th>Collapsed after 24 h</th><th>Pending</th><th>Collapsed after 72 h</th><th>Pending</th>${medians ? '<th>Median price change 24 h / 72 h</th>' : ''}</tr>
${rows.map((b) => row(b, liftNote)).join('\n')}
${row(reference, referenceLiftNote, ' class="base"')}
</table></div>`
}

function recallTable(report: TrackReport): string {
  const { h24, h72 } = report.recall
  const cell = (k: number, pct: number | null, total: number) => (total === 0 ? '<span class="muted">no collapses yet</span>' : `<strong>${pct}%</strong> (${k} of ${total})`)
  const rows = h24.byVerdict.map((v, i) => `<tr><td>${escapeHtml(v.label)}</td><td>${cell(v.collapsed, v.sharePct, h24.collapsed)}</td><td>${cell(h72.byVerdict[i].collapsed, h72.byVerdict[i].sharePct, h72.collapsed)}</td></tr>`)
  rows.push(`<tr class="base"><td>High risk or Caution</td><td>${cell(h24.flagged, h24.flaggedPct, h24.collapsed)}</td><td>${cell(h72.flagged, h72.flaggedPct, h72.collapsed)}</td></tr>`)
  return `<div class="scroll"><table>
<tr><th>Verdict at first sight</th><th>Of the tokens collapsed after 24 h</th><th>Of the tokens collapsed after 72 h</th></tr>
${rows.join('\n')}
</table></div>`
}

const utc = (at: string) => `${at.slice(0, 16).replace('T', ' ')} UTC`

/** k of n as a percentage with its 95% interval, or a note while there is nothing to count. */
function share(p: Proportion, empty: string): string {
  if (p.n === 0 || p.pct === null) return `<span class="muted">${empty}</span>`
  const interval = p.ci95 ? `<br><span class="muted">95% CI ${p.ci95[0]}–${p.ci95[1]}%</span>` : ''
  return `<strong>${p.pct}%</strong> (${p.k} of ${p.n})${interval}`
}

function headlineTable(report: TrackReport): string {
  const rows = report.headlineRows.flatMap((r) =>
    ([24, 72] as const).map((h, i) => {
      const at = h === 24 ? r.h24 : r.h72
      const group = i === 0 ? `<td rowspan="2">${escapeHtml(r.label)}<br><span class="muted">${r.n} tokens</span></td>` : ''
      const lift = at.lift === null ? '—' : `×${at.lift.toFixed(2)}`
      return `<tr${i === 0 && r.key === 'all' ? ' class="base"' : ''}>${group}<td>${h} h</td><td>${share(at.highRisk, 'no outcomes yet')}</td><td>${share(at.others, 'no outcomes yet')}</td><td>${share(at.all, 'no outcomes yet')}</td><td>${lift}</td></tr>`
    }),
  )
  return `<div class="scroll"><table>
<tr><th>Tokens</th><th>After</th><th>Rated High risk</th><th>Rated Caution or Low risk</th><th>All of them</th><th>High risk lift</th></tr>
${rows.join('\n')}
</table></div>`
}

function ruleCells(h: RuleHorizon): string {
  if (h.measured === 0) return '<td colspan="3"><span class="muted">no outcomes yet</span></td>'
  const precision = h.flagged === 0 ? '<span class="muted">flags none</span>' : share(h.precision, '')
  const lift = h.lift === null ? '—' : `<strong>×${h.lift.toFixed(2)}</strong>${h.liftCi95 ? `<br><span class="muted">range ×${h.liftCi95[0].toFixed(2)}–${h.liftCi95[1].toFixed(2)}</span>` : ''}`
  return `<td>${precision}</td><td>${share(h.recall, 'no collapses yet')}</td><td>${lift}</td>`
}

function baselineTable(g: BaselineGroup): string {
  const base = (p: Proportion) => (p.n === 0 ? 'no outcomes yet' : `${p.pct}% (${p.k} of ${p.n})`)
  const rows = g.rules.map((r) => {
    const label = r.key === 'mintlens' ? `<strong>${escapeHtml(r.label)}</strong>` : escapeHtml(r.label)
    return `<tr><td>${label}</td><td>${r.inputKnown} of ${r.n}</td>${ruleCells(r.h24)}${ruleCells(r.h72)}</tr>`
  })
  return `<h3>${escapeHtml(g.label)}: ${g.n} tokens</h3>
<p class="muted">Base rate: ${base(g.baseRate.h24)} collapsed after 24 h, ${base(g.baseRate.h72)} after 72 h.</p>
<div class="scroll"><table class="wide">
<tr><th rowspan="2">Rule</th><th rowspan="2">Input known</th><th colspan="3">After 24 h</th><th colspan="3">After 72 h</th></tr>
<tr><th>Precision</th><th>Recall</th><th>Lift</th><th>Precision</th><th>Recall</th><th>Lift</th></tr>
${rows.join('\n')}
</table></div>`
}

function baselinesSection(report: TrackReport): string {
  return `<h2>Against simple rules</h2>
<p>The verdict next to rules anyone could apply, on the same tokens. Precision: of the tokens a rule flags, the share that collapsed. Recall: of the collapsed tokens, the share it flagged. Lift: precision over the base rate. Where a simple rule does as well as the verdict or better, the table shows it.</p>
${report.baselines.map(baselineTable).join('\n')}
<ul class="muted">${report.method.baselines.rules.map((r) => `<li><strong>${escapeHtml(r.label)}</strong>: ${escapeHtml(r.rule)}</li>`).join('')}</ul>
<p class="muted">${escapeHtml(report.method.baselines.text)} ${escapeHtml(report.method.metrics)}</p>`
}

function calibrationTable(c: CalibrationStats): string {
  const fit = (f: ScoreFit, h: number) =>
    f.n === 0
      ? `${h} h: no outcomes yet.`
      : `${h} h, over ${f.n} tokens (${f.collapsed} collapsed): Brier score ${f.brier} against ${f.reference} for the base rate${f.skill !== null ? ` (skill ${f.skill})` : ''}${f.auc !== null ? `, AUC ${f.auc}` : ''}.`
  const rows = c.buckets.map((b) => `<tr><td>${b.from}–${b.to}</td><td>${b.impliedRiskPct[0]}–${b.impliedRiskPct[1]}%</td><td>${share(b.h24, '—')}</td><td>${share(b.h72, '—')}</td></tr>`)
  return `<div class="scroll"><table>
<tr><th>Score</th><th>As a forecast</th><th>Collapsed after 24 h</th><th>Collapsed after 72 h</th></tr>
${rows.join('\n')}
</table></div>
<p>${fit(c.h72, 72)} ${fit(c.h24, 24)}</p>`
}

function calibrationSection(report: TrackReport): string {
  return `<h2>Score calibration</h2>
<p>The X-Ray score against what happened. Read as a forecast, a score of 80 stands for a 20% chance of collapse; the last two columns show the share that did collapse.</p>
<h3>Liquidity $5K or more at the verdict</h3>
${calibrationTable(report.calibrationFloor)}
<h3>All tokens</h3>
${calibrationTable(report.calibration)}
<p class="muted">Tokens already under $5K of liquidity at first sight are always rated High risk (low score), yet many are inactive micro-pools whose price barely moves further (0% median change), so they rarely cross the 90%-further-drop collapse rule and count as survived. The $5K+ row above removes that floor effect while this row keeps every sampled token.</p>
<p class="muted">${escapeHtml(report.method.calibration.text)}</p>`
}

function frozenMethodSection(report: TrackReport): string {
  const m = report.methodCommitment
  const c = report.method.methodCommitment
  const tx =
    m.signature && m.explorerUrl
      ? `<a href="${escapeHtml(m.explorerUrl)}"><code>${escapeHtml(m.signature.slice(0, 20))}…</code></a><br><span class="muted">${COMMIT_TEXT[m.status]}${m.sentAt ? `, sent ${escapeHtml(utc(m.sentAt))}` : ''}</span>`
      : report.commitments.enabled
        ? 'not sent yet: a coming cron run sends it'
        : 'not sent: commitments are not switched on for this server'
  const outcomes = m.outcomesAtFreeze === null ? '—' : `${m.outcomesAtFreeze}${m.samplesAtFreeze !== null ? ` (${m.samplesAtFreeze} token${m.samplesAtFreeze === 1 ? '' : 's'} sampled by then)` : ''}`
  const previous = m.previous.length
    ? `<p class="muted">Earlier commitments of the method: ${m.previous
        .map((p) => `${escapeHtml(p.version)} frozen at ${escapeHtml(utc(p.frozenAt))}, <code>${escapeHtml(p.sha256.slice(0, 16))}…</code>${p.explorerUrl ? ` (<a href="${escapeHtml(p.explorerUrl)}">transaction</a>, ${p.outcomes ?? '—'} outcomes by then)` : ' (never sent)'}`)
        .join('; ')}.</p>`
    : ''
  return `<h2>${m.status === 'confirmed' && m.outcomesAtFreeze === 0 ? 'Method frozen before the outcomes' : 'Method commitment'}</h2>
<div class="scroll"><table>
<tr><td>Method</td><td>${escapeHtml(m.version)}, frozen at ${escapeHtml(utc(m.frozenAt))}</td></tr>
<tr><td>SHA-256</td><td><code class="hash">${m.sha256 ? escapeHtml(m.sha256) : '—'}</code><br><a href="${escapeHtml(m.canonical)}">canonical JSON</a></td></tr>
<tr><td>Devnet transaction</td><td>${tx}</td></tr>
<tr><td>Outcomes recorded when it was sent</td><td>${outcomes}</td></tr>
</table></div>
<p class="muted">${escapeHtml(c.text)} To check it: download the canonical JSON, hash it with SHA-256 and compare with the memo, <code>${escapeHtml(m.memo ?? c.memo)}</code>.</p>
${previous}
<p>${escapeHtml(m.noBacktest)}</p>`
}

function delay(seconds: number | null): string {
  if (seconds === null) return '—'
  const s = Math.round(seconds)
  return Math.abs(s) < 60 ? `${s} s` : `${Math.trunc(s / 60)} min ${Math.abs(s % 60)} s`
}

const COMMIT_TEXT: Record<CommitStatus, string> = {
  confirmed: 'confirmed on devnet',
  sent: 'sent, waiting for confirmation',
  pending: 'not sent yet',
  missed: 'missed: not on-chain before the first outcome read',
  none: 'stored before commitments started',
}

function commitmentsSection(report: TrackReport): string {
  const c = report.commitments
  const m = report.method.commitment
  const rows = c.latest
    .map((v) => {
      const status = v.explorerUrl ? `<a href="${escapeHtml(v.explorerUrl)}">${COMMIT_TEXT[v.status]}</a>` : COMMIT_TEXT[v.status]
      const hash = v.sha256 ? `<code>${escapeHtml(v.sha256.slice(0, 16))}…</code>` : '—'
      return `<tr><td>${escapeHtml(v.hour.replace('T', ' '))}:00</td><td>${v.tokens}</td><td>${hash}<br><a href="${escapeHtml(v.canonical)}">canonical JSON</a></td><td>${status}</td></tr>`
    })
    .join('\n')
  const account = c.account
    ? `<p class="muted">Every commitment is signed and paid by the devnet account <a href="https://explorer.solana.com/address/${escapeHtml(c.account)}?cluster=devnet"><code>${escapeHtml(c.account)}</code></a>, so its transactions can be listed there too.</p>`
    : '<p class="muted">Commitments are not switched on for this server yet. Until they are, each hour is shown as missed once its first outcome is read.</p>'
  const counts = c.hours
    ? `<p>${c.confirmed} of ${c.hours} stored hours committed and confirmed; ${c.sent} waiting for confirmation, ${c.pending} not sent yet, ${c.missed} missed${c.none ? `, ${c.none} stored before commitments started` : ''}.</p>`
    : '<p class="muted">No hour has ended yet.</p>'
  return `<h2>Committed on-chain before any outcome</h2>
<p>${escapeHtml(m.text)}</p>
${counts}
${rows ? `<div class="scroll"><table>\n<tr><th>Hour (UTC)</th><th>Tokens</th><th>SHA-256</th><th>Devnet transaction</th></tr>\n${rows}\n</table></div>` : ''}
${account}
<p class="muted">To check an hour: download its canonical JSON, hash the file with SHA-256 (for example <code>sha256sum</code>), and compare with the memo of its transaction, <code>${escapeHtml(m.memo)}</code>. The JSON holds only what was known at first sight: ${m.fields.map((f) => `<code>${f}</code>`).join(', ')}. Every hour's commitment: <a href="${escapeHtml(c.index)}">JSON</a>.</p>`
}

function methodSection(report: TrackReport): string {
  const m = report.method
  const s = m.scoring
  const k = s.critical
  return `<h2>Method ${escapeHtml(m.version)}, frozen at ${escapeHtml(utc(m.frozenAt))}</h2>
<p><strong>Universe.</strong> ${escapeHtml(m.universe)}</p>
<p><strong>Selection.</strong> ${escapeHtml(m.selection)}</p>
<p><strong>Verdict.</strong> ${escapeHtml(m.verdict)}</p>
<p><strong>What "collapsed" means.</strong> ${escapeHtml(m.collapse.summary)}</p>
<ul>${m.collapse.rules.map((rule) => `<li>${escapeHtml(rule)}</li>`).join('')}</ul>
<p class="muted">${escapeHtml(m.measuredFrom)} ${escapeHtml(m.measurement)} ${escapeHtml(m.classes)}</p>
<p class="muted">${escapeHtml(m.rates)} ${escapeHtml(m.liquidityBands.text)} ${escapeHtml(m.headline.text)}</p>
<p><strong>Scoring.</strong> ${escapeHtml(s.score)} High risk: a score under ${s.verdict.highRiskBelowScore}, or any critical flag. Low risk: a score of ${s.verdict.lowRiskFromScore} or more. ${escapeHtml(s.verdict.lowRiskAlsoNeeds)} Unknown: ${escapeHtml(s.verdict.unknownWhen)} ${escapeHtml(s.verdict.scoreShown)}</p>
<p class="muted">Critical flags: liquidity under $${k.liquidityUnderUsd.toLocaleString('en-US')}; the top 10 holders owning ${k.top10HoldersFromPct.untrusted}% of supply or more on an untrusted token, ${k.top10HoldersFromPct.undetermined}% or more on one that is not established; the price down ${k.priceDropIn1hFromPct}% or more in 1 h; ${k.liquidityRemovedFromPct}% or more of the liquidity removed; ${k.buysWithZeroSellsFrom} buys or more and no sells; under ${k.sellersPerBuyerUnder * 100}% as many sellers as buyers, from ${k.sellersPerBuyerMinBuyers} buyers; a transfer tax of ${k.transferTaxFromPct}% or more. ${escapeHtml(k.text)} ${escapeHtml(s.penalties.text)} ${escapeHtml(s.trust)} The canonical JSON that the method's commitment hashes lists these thresholds and pins the full point table by the SHA-256 of scoring.ts (scoreRisk): <code class="hash">${escapeHtml(s.sourceSha256)}</code>.</p>`
}

const VERDICT_TEXT: Record<VerdictBucket, string> = { SAFE: 'Low risk', CAUTION: 'Caution', DANGER: 'High risk', UNKNOWN: 'Unknown', NONE: 'No verdict' }
const OUTCOME_TEXT: Record<OutcomeClass, string> = { pending: 'pending', collapsed: 'collapsed', survived: 'survived', unknown: 'unknown' }

function benchmarkRow(label: string, h: BenchmarkHorizonComparison): string {
  if (h.measured === 0) {
    const due = h.earliestDueAt ? ` · earliest due ${escapeHtml(utc(h.earliestDueAt))}` : ''
    return `<tr><td>${escapeHtml(label)}</td><td>${h.horizonHours} h</td><td colspan="5"><span class="muted">awaiting outcomes (sampled ${h.sampled}, pending ${h.pending}${h.unknown ? `, unknown ${h.unknown}` : ''}${due})</span></td></tr>`
  }
  const denomNote = h.pending || h.unknown ? `<br><span class="muted">sampled ${h.sampled}${h.pending ? ` · pending ${h.pending}` : ''}${h.unknown ? ` · unknown ${h.unknown}` : ''}</span>` : ''
  const xrayCell = `<strong>${h.xray.eventsCaught}/${h.xray.flagged}</strong><br><span class="muted">AUC ${h.xray.auc ?? '—'} · missed Caution ${h.xray.missedInCaution.collapsed}/${h.xray.missedInCaution.measured}, Low ${h.xray.missedInLowRisk.collapsed}/${h.xray.missedInLowRisk.measured}</span>`
  const ageCell = `<strong>${h.poolAgeEqualBudget.eventsCaught}/${h.poolAgeEqualBudget.flagged}</strong><br><span class="muted">AUC ${h.poolAgeEqualBudget.auc ?? '—'} · ΔAUC ${h.poolAgeEqualBudget.aucDelta !== null ? `${h.poolAgeEqualBudget.aucDelta >= 0 ? '+' : ''}${h.poolAgeEqualBudget.aucDelta}` : '—'}</span>`
  const uniqueCell = `X-Ray only: ${h.poolAgeEqualBudget.xrayOnlyEvents}<br><span class="muted">Age only: ${h.poolAgeEqualBudget.ageOnlyEvents}</span>`
  const quickCell = `${h.quickCheckTradeoff.quickEventsCaught}/${h.quickCheckTradeoff.quickFlagged}<br><span class="muted">+${h.quickCheckTradeoff.xrayAddedTotal} flags (${h.quickCheckTradeoff.xrayAddedEvents} events, ${h.quickCheckTradeoff.xrayAddedNonEvents} non-events)</span>`
  return `<tr><td>${escapeHtml(label)}</td><td>${h.horizonHours} h</td><td>${h.events}/${h.measured}${denomNote}</td><td>${xrayCell}</td><td>${ageCell}</td><td>${uniqueCell}</td><td>${quickCell}</td></tr>`
}

function benchmarkPeriodTable(period: BenchmarkPeriodReport): string {
  const rows = period.cohorts.flatMap((c) => [benchmarkRow(c.label, c.h24), benchmarkRow(c.label, c.h72)])
  return `<h3>${escapeHtml(period.label)}</h3>
<div class="scroll"><table class="wide">
<tr><th>Cohort</th><th>Horizon</th><th>Events/N</th><th>X-Ray High risk (K)</th><th>Pool age (same K)</th><th>Unique hits</th><th>vs Radar quick-check</th></tr>
${rows.join('\n')}
</table></div>`
}

function benchmarkSection(benchmark: BenchmarkReport | null): string {
  const proto = BENCHMARK_PROTOCOL
  const hashNote = benchmark
    ? `SHA-256 <code class="hash">${escapeHtml(benchmark.protocol.sha256.slice(0, 16))}…</code> · `
    : ''
  const tables =
    benchmark && benchmark.coverage.complete && benchmark.combined.totalSamples > 0
      ? `${benchmarkPeriodTable(benchmark.prospective)}\n${benchmarkPeriodTable(benchmark.postRelease)}\n${benchmarkPeriodTable(benchmark.exploratory)}`
      : `<p class="muted">Live equal-budget pool-age comparison (Exploratory, Prospective Holdout, and Post-Release Holdout) is served at <a href="/v1/track-record/benchmark"><code>/v1/track-record/benchmark</code></a> and independently reproducible via <code>mintlens-api/scripts/verify-benchmark.mjs</code>.</p>`
  const scopeNote = benchmark
    ? `<p class="muted">${escapeHtml(benchmark.commitmentScopeNote)}</p>`
    : `<p class="muted">Method v1 devnet commitments seal first-sight COMMIT_FIELDS only; pool age (<code>radar.ageHours</code>) and the <code>benchmark-v1</code> protocol hash are published separately so frozen Method v1 commitments remain untouched.</p>`
  const cases = BENCHMARK_CASE_STUDIES.map(
    (c) =>
      `<li><strong>${escapeHtml(c.label)} — ${escapeHtml(c.symbol)} (<code>${escapeHtml(shortAddress(c.mint))}</code>, batch <code>${escapeHtml(c.hour)}</code>):</strong> ${escapeHtml(c.summary)} <em>Limitation:</em> ${escapeHtml(c.limitation)} (<a href="/v1/track-record/samples?day=${escapeHtml(c.day)}">raw JSON</a>)</li>`,
  ).join('\n')
  return `<h2>Pre-registered pool-age benchmark &amp; concrete limitations (${escapeHtml(proto.version)})</h2>
<p>On mixed old and new $5K+ pools, simple pool age already separates many collapses. To test whether X-Ray adds ranking power inside newly launched pools without post-hoc cherry-picking, <code>${escapeHtml(proto.version)}</code> freezes two fixed cohorts (<code>$5K+ all ages</code> and <code>$5K+ &amp; age &lt; 24 h</code>), equal-budget pool-age comparison, and both 24 h and 72 h horizons at <strong>${escapeHtml(utc(proto.frozenAt))}</strong> (${hashNote}<a href="/v1/track-record/benchmark/protocol">frozen protocol JSON</a> · <a href="/v1/track-record/benchmark">live benchmark JSON</a>). Samples before that cutoff are Exploratory; samples at or after it are Prospective Holdout, with the strictly post-public-release subset reported alongside.</p>
${scopeNote}
${tables}
<h3>Concrete error examples from the committed archive</h3>
<ul>${cases}</ul>`
}

/** The public track record: every sampled token counted, with the method, the commitments and the raw data one click away. */
export function trackRecordPage(report: TrackReport, benchmark: BenchmarkReport | null = null): string {
  const since = report.collectionStartedAt ? `${report.collectionStartedAt.slice(0, 16).replace('T', ' ')} UTC` : 'the first cron run'
  const s = report.sampling
  const integrity = report.integrity.unreadableDays.length
    ? `<p><strong>Note:</strong> ${report.integrity.unreadableDays.length} stored day(s) could not be read just now, so ${report.integrity.samplesNotShown} token(s) are missing from the counts below. Reload in a minute.</p>`
    : ''
  const recent = report.recent
    .map(
      (r) =>
        `<tr><td>${escapeHtml(r.t0.slice(0, 16).replace('T', ' '))}</td><td>${escapeHtml(r.symbol)}<br><span class="muted">${escapeHtml(r.mint.slice(0, 4))}…${escapeHtml(r.mint.slice(-4))}</span></td><td>${r.sources.map((x) => (x === 'new' ? 'Just launched' : 'Trending')).join(', ')}</td><td>${VERDICT_TEXT[r.verdict]}${r.score !== null ? ` (${r.score})` : ''}</td><td>${OUTCOME_TEXT[r.h24]}</td><td>${OUTCOME_TEXT[r.h72]}</td></tr>`,
    )
    .join('\n')
  const days = report.data.days.length
    ? `<ul>${report.data.days.map((d) => `<li>${escapeHtml(d.day)}: ${d.samples} tokens${d.updatedAt ? ` (updated ${escapeHtml(utc(d.updatedAt))})` : ''} · <a href="${escapeHtml(d.json)}">JSON</a> · <a href="${escapeHtml(d.csv)}">CSV</a></li>`).join('')}</ul>`
    : '<p class="muted">No data yet.</p>'
  const bands = report.byLiquidity
    .filter((band) => band.key !== 'unknown' || band.all.n > 0)
    .map((band) => `<h3>${escapeHtml(band.label)}</h3>\n${statsTable(band.byVerdict, 'Verdict', band.all, 'vs the band', 'vs all sampled', false)}`)
    .join('\n')
  const reasons = s.withoutVerdictReasons
  const delays = s.xrayDelaySec
  return shell(
    'Track record',
    `<style>.scroll { overflow-x: auto; } .scroll table { min-width: 640px; } .scroll table.wide { min-width: 880px; } code.hash { word-break: break-all; } .lead { color: #e6edf7; } h3 { font-size: 16px; margin: 22px 0 4px; color: #e6edf7; } tr.base td { border-top: 2px solid #2a3a55; color: #e6edf7; }</style>
<h1>Track record</h1>
<p class="muted">Collecting since ${escapeHtml(since)} · observed through ${escapeHtml(report.snapshot.observedUntil ? utc(report.snapshot.observedUntil) : utc(report.generatedAt))} · snapshot <code>${escapeHtml(report.snapshot.snapshotId)}</code> · method ${escapeHtml(report.method.version)}</p>
<p>Does a MintLens verdict tell you which Solana tokens are about to collapse? This page checks in public. The MintLens API picks tokens as they first appear on the Radar, scores each one with the same X-Ray the app uses, and looks again 24 and 72 hours later. Every picked token is counted, including those without a verdict; nothing is removed afterwards.${report.commitments.enabled ? " Each hour's verdicts are committed on Solana devnet before any outcome is read." : ''}</p>
${report.headline ? `<p class="lead"><strong>${escapeHtml(report.headline)}</strong></p>` : '<p class="lead">No outcomes yet. The first 24-hour results arrive about a day after collection started, the 72-hour ones three days after.</p>'}
${integrity}
<h2>High risk against the rest</h2>
${headlineTable(report)}
<p class="muted">${escapeHtml(report.method.headline.text)} Two separate risks are at play: (1) <strong>Can you exit now?</strong> Pools already under $5K or missing liquidity at first sight are hard to exit immediately and are flagged High risk, even though inactive micro-pools rarely fall another 90% and therefore count as survived (pulling the All-tokens High-risk rate down). (2) <strong>Will a tradable $5K+ pool drop ≥90% next?</strong> Measured by the $5K+ row above. Even when Low risk shows 0 collapses so far, its 95% Wilson upper bound remains non-zero and is never a safety guarantee.</p>
${frozenMethodSection(report)}
<h2>By MintLens verdict</h2>
${statsTable(report.byVerdict, 'Verdict', report.overall, 'vs all sampled')}
<p class="muted">Collapse rates are out of the tokens measured so far; the last row is the base rate. A scan with gaps is never rated Low risk.</p>
${baselinesSection(report)}
${benchmarkSection(benchmark)}
<h2>Which verdicts the collapsed tokens had</h2>
<p>Of the tokens counted as collapsed, the share each verdict had been given at first sight.</p>
${recallTable(report)}
${calibrationSection(report)}
<h2>By liquidity at first sight</h2>
<p>Small pools collapse more often whatever their verdict, so the verdicts are also compared within each band of the pool liquidity the Radar card showed at first sight. Each band's last row is its own base rate.</p>
${bands}
<h2>By the Radar's quick check</h2>
${statsTable(report.byQuickRisk, 'Quick check', report.overall, 'vs all sampled')}
<h2>By Radar list</h2>
${statsTable(report.bySource, 'List', report.overall, 'vs all sampled')}
<p class="muted">${escapeHtml(s.note)}</p>
${commitmentsSection(report)}
${methodSection(report)}
<h2>How tokens were picked</h2>
<table>
<tr><th>Count</th><th>Trending</th><th>Just launched</th></tr>
<tr><td>Seen for the first time</td><td>${s.firstSeen.trending}</td><td>${s.firstSeen.new}</td></tr>
<tr><td>Picked</td><td>${s.picked.trending}</td><td>${s.picked.new}</td></tr>
<tr><td>Not picked (never picked later)</td><td>${s.notPicked.trending}</td><td>${s.notPicked.new}</td></tr>
</table>
<p class="muted">${s.sampled} tokens sampled: ${s.withVerdict} with a verdict, ${s.withoutVerdict} without (${reasons.notFound} unknown to CoinGecko, ${reasons.scansFailed} with every scan failed, ${reasons.noBudget} with no request budget left); ${s.awaitingScan} waiting for their scan. X-Ray delay after first sight: median ${delay(delays.median)}, 90th percentile ${delay(delays.p90)}, longest ${delay(delays.max)}, over ${delays.n} verdicts. ${s.radarReads} Radar reads${s.failedRadarReads ? `, ${s.failedRadarReads} failed` : ''}.</p>
<h2>Latest tokens</h2>
${recent ? `<div class="scroll"><table>\n<tr><th>Verdict at (UTC)</th><th>Token</th><th>List</th><th>Verdict (score)</th><th>24 h</th><th>72 h</th></tr>\n${recent}\n</table></div>` : '<p class="muted">None yet.</p>'}
<h2>Raw data</h2>
<p>Every sample with its raw figures, one file per UTC day. The outcome classes are recomputed from the raw figures, so anyone can apply a different definition.</p>
${days}
<p class="muted">The list of days as <a href="${report.data.index}">JSON</a>; this summary as <a href="/v1/track-record">JSON</a>.</p>
<p class="muted">Information, not financial advice. A Low risk verdict does not mean a token is safe.</p>`,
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
<li><strong>Seeker badge.</strong> After you sign in, MintLens keeps your wallet's Seeker Genesis Token mint and .skr name on its server for up to 24 hours, and only if the wallet holds one, so the Seeker badge loads quickly. These are public on-chain facts; nothing else is kept for the badge.</li>
<li><strong>Addresses you audit.</strong> When you audit a wallet, its public address is sent to the MintLens API to look up public on-chain balances.</li>
<li><strong>Shared X / Twitter links.</strong> Only when you share or paste a public X/Twitter post URL: the MintLens API fetches that public post text to extract any Solana contract address, pool link or ticker inside it. It is not linked to your wallet.</li>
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
<li><strong>Jupiter</strong> provides swap and exit routing quotes. Quote requests are made by the MintLens API.</li>
<li><strong>FxTwitter and X oEmbed</strong> (<code>api.fxtwitter.com</code>, <code>publish.twitter.com</code>) are queried by the MintLens API only when you share a public X/Twitter post URL so MintLens can read the post text. They never receive your IP address or wallet address from the app.</li>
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

const VERDICT_META: Record<RiskVerdict, { label: string; color: string; bg: string }> = {
  SAFE: { label: 'LOW RISK', color: '#3df5b6', bg: 'rgba(61, 245, 182, 0.14)' },
  CAUTION: { label: 'CAUTION', color: '#ffc043', bg: 'rgba(255, 192, 67, 0.14)' },
  DANGER: { label: 'HIGH RISK', color: '#ff5470', bg: 'rgba(255, 84, 112, 0.14)' },
  UNKNOWN: { label: 'UNKNOWN', color: '#8c9bb5', bg: 'rgba(140, 155, 181, 0.14)' },
}

const RELEASE_URL = 'https://github.com/definitlynotme/mintlens/releases/latest'

/**
 * Web preview + Android App Links fallback for `https://<host>/token/:mint`.
 * Devices with MintLens installed open the native X-Ray screen directly via Digital Asset Links;
 * browsers and desktop recipients land on this live X-Ray card.
 */
export function tokenPage(mint: string, xray: XRayResponse | null, errorMessage?: string): string {
  const safeMint = escapeHtml(mint)
  const appLink = `mintlens://token/${encodeURIComponent(mint)}`
  const style = `<style>
  .card { background: #0c1322; border: 1px solid #1b2840; border-radius: 16px; padding: 20px; margin: 18px 0; }
  .pill { display: inline-block; padding: 4px 10px; border-radius: 999px; font-weight: 700; font-size: 13px; letter-spacing: 0.04em; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 10px; margin: 16px 0; }
  .stat { background: #080e1a; border: 1px solid #172033; border-radius: 10px; padding: 10px 12px; }
  .stat .k { font-size: 12px; color: #6f7f97; text-transform: uppercase; letter-spacing: 0.05em; }
  .stat .v { font-size: 17px; font-weight: 700; color: #fff; margin-top: 2px; }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; margin: 20px 0; }
  .btn { display: inline-block; padding: 11px 18px; border-radius: 10px; font-weight: 700; text-decoration: none; background: #3df5b6; color: #04130d; }
  .btn.alt { background: #142036; color: #d7e0ee; border: 1px solid #243656; }
  .flags { border-left: 3px solid #ff5470; padding-left: 12px; margin: 14px 0; }
  .flags li { color: #ff9eb0; }
</style>`

  if (!xray) {
    const note = escapeHtml(errorMessage ?? 'No market data found for this Solana address.')
    return shell(
      `Token ${shortAddress(mint)}`,
      `${style}
<h1>MintLens X-Ray</h1>
<p><code>${safeMint}</code></p>
<div class="card">
  <p>${note}</p>
</div>
<div class="actions">
  <a class="btn" href="${escapeHtml(appLink)}">Open in MintLens</a>
  <a class="btn alt" href="${RELEASE_URL}">Download Android APK</a>
</div>`,
    )
  }

  const meta = VERDICT_META[xray.risk.verdict]
  const sym = escapeHtml(xray.token.symbol)
  const name = escapeHtml(xray.token.name)
  const headline = escapeHtml(xray.risk.headline)
  const summary = escapeHtml(xray.risk.summary)
  const ogTitle = `${xray.token.symbol} — ${meta.label} ${xray.risk.score}/100 · MintLens X-Ray`
  const ogDesc = `${xray.risk.headline}. ${xray.risk.summary}`
  const headExtra = `<meta property="og:title" content="${escapeHtml(ogTitle)}">
<meta property="og:description" content="${escapeHtml(ogDesc)}">
<meta name="twitter:card" content="summary">
`
  const flagsHtml = xray.risk.criticalFlags.length
    ? `<div class="flags"><strong>Red flags</strong><ul>${xray.risk.criticalFlags.map((f) => `<li>${escapeHtml(f)}</li>`).join('')}</ul></div>`
    : ''
  const checksHtml = xray.risk.checks
    .slice(0, 5)
    .map((c) => `<li><strong>${escapeHtml(c.label)}</strong> — ${escapeHtml(c.detail)}</li>`)
    .join('')

  const liqLabel =
    xray.market.liquidityUsd !== null
      ? fmtUsd(xray.market.liquidityUsd)
      : xray.market.poolReserveUsd != null
        ? `≤ ${fmtUsd(xray.market.poolReserveUsd)}`
        : '—'

  return shell(
    `${sym} (${meta.label} ${xray.risk.score}/100)`,
    `${style}
<h1>${sym} <span class="muted" style="font-weight:400;font-size:20px">${name}</span></h1>
<p class="muted"><code>${safeMint}</code></p>
<div class="card">
  <span class="pill" style="color:${meta.color};background:${meta.bg}">${meta.label} · ${xray.risk.score}/100</span>
  <h2 style="margin-top:14px;color:#fff">${headline}</h2>
  <p>${summary}</p>
  ${flagsHtml}
  <div class="stats">
    <div class="stat"><div class="k">Price</div><div class="v">${escapeHtml(fmtPrice(xray.market.priceUsd))}</div></div>
    <div class="stat"><div class="k">Liquidity</div><div class="v">${escapeHtml(liqLabel)}</div></div>
    <div class="stat"><div class="k">Holders</div><div class="v">${xray.holders.count !== null ? escapeHtml(xray.holders.count.toLocaleString('en-US')) : '—'}</div></div>
    <div class="stat"><div class="k">Top 10 share</div><div class="v">${xray.holders.top10Pct !== null ? `${xray.holders.top10Pct.toFixed(1)}%` : '—'}</div></div>
  </div>
  ${checksHtml ? `<h3>Key checks</h3><ul>${checksHtml}</ul>` : ''}
</div>
<div class="actions">
  <a class="btn" href="${escapeHtml(appLink)}">Open in MintLens</a>
  <a class="btn alt" href="${RELEASE_URL}">Download Android APK</a>
  <a class="btn alt" href="/track-record">Public Track Record</a>
</div>
<p class="muted">MintLens screens for risk. It cannot promise a token is safe, and nothing here is financial advice.</p>`,
    headExtra,
  )
}
