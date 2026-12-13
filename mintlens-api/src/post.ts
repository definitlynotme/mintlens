import type { ResolvePostResponse } from './contract.ts'
import { memo, type Ctx } from './ctx.ts'
import { HttpError } from './util.ts'

/**
 * Resolves a public X (Twitter) post URL to its text so sharing a post link from Android's X app
 * (which sends only `https://x.com/<user>/status/<id>` without the tweet body) extracts the
 * contract address, pool link, or $ticker mentioned inside the post.
 *
 * Security: strict host and path validation; the Worker never fetches the caller's arbitrary URL.
 * Upstream requests always target fixed hosts (`api.fxtwitter.com` and `publish.twitter.com`)
 * constructed solely from validated handle and numeric status ID segments.
 */

const ALLOWED_HOSTS = new Set([
  'x.com',
  'www.x.com',
  'mobile.x.com',
  'twitter.com',
  'www.twitter.com',
  'mobile.twitter.com',
  'fxtwitter.com',
  'vxtwitter.com',
])

const USER_RE = /^[A-Za-z0-9_]{1,30}$/
const ID_RE = /^\d{5,22}$/
const TIMEOUT_MS = 5_000
const CACHE_MS = 5 * 60_000

export interface ParsedXPost {
  user: string
  id: string
  canonical: string
}

export function parseXPostUrl(raw: string | null | undefined): ParsedXPost | null {
  const trimmed = (raw ?? '').trim()
  if (!trimmed || trimmed.length > 512) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  if (!ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) return null
  const parts = parsed.pathname.split('/').filter(Boolean)
  // Shapes: /<user>/status/<id>, /<user>/statuses/<id>, /i/web/status/<id>, /i/status/<id>
  let user: string | null = null
  let id: string | null = null
  if (parts.length >= 4 && parts[0].toLowerCase() === 'i' && parts[1].toLowerCase() === 'web' && /^status(?:es)?$/i.test(parts[2])) {
    user = 'i'
    id = parts[3]
  } else if (parts.length >= 3 && /^status(?:es)?$/i.test(parts[1])) {
    user = parts[0]
    id = parts[2]
  }
  if (!user || !id || !USER_RE.test(user) || !ID_RE.test(id)) return null
  return { user, id, canonical: `https://x.com/${user}/status/${id}` }
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
  nbsp: ' ',
}

function decodeHtml(text: string): string {
  return text.replace(/&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z0-9]+);/g, (whole, code: string) => {
    if (code in ENTITIES) return ENTITIES[code]
    if (code.startsWith('#x') || code.startsWith('#X')) {
      const n = parseInt(code.slice(2), 16)
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole
    }
    if (code.startsWith('#')) {
      const n = parseInt(code.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole
    }
    return whole
  })
}

async function fetchJson(ctx: Ctx, url: string): Promise<{ status: number; data: Record<string, any> | null }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await ctx.fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'MintLens/1.1 (+https://github.com/definitlynotme/mintlens)' },
      signal: controller.signal,
    })
    const text = await res.text()
    try {
      const parsed = JSON.parse(text)
      return { status: res.status, data: parsed && typeof parsed === 'object' ? (parsed as Record<string, any>) : null }
    } catch {
      return { status: res.status, data: null }
    }
  } catch {
    return { status: 0, data: null }
  } finally {
    clearTimeout(timer)
  }
}

function collectFxText(tweet: Record<string, any>): string {
  const parts: string[] = []
  const add = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) parts.push(value.trim())
  }
  add(tweet.text)
  // Collect expanded URLs from raw_text facets (so t.co links pointing at pump.fun / dexscreener survive).
  const facets = tweet.raw_text?.facets
  if (Array.isArray(facets)) {
    for (const facet of facets) {
      add(facet?.replacement)
      add(facet?.original)
    }
  }
  if (tweet.quote && typeof tweet.quote === 'object') {
    add(tweet.quote.text)
    if (Array.isArray(tweet.quote.raw_text?.facets)) {
      for (const facet of tweet.quote.raw_text.facets) {
        add(facet?.replacement)
      }
    }
  }
  return parts.join('\n').slice(0, 4000)
}

function stripOembedHtml(html: string): string {
  const urls: string[] = []
  const withSpaces = html
    .replace(/<a\b[^>]*href="([^"]+)"[^>]*>/gi, (_, href: string) => {
      urls.push(decodeHtml(href))
      return ' '
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
  const body = decodeHtml(withSpaces).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  const extraUrls = urls.filter((u) => !body.includes(u) && !/^https?:\/\/t\.co\//i.test(u))
  return [body, ...extraUrls].filter(Boolean).join('\n').slice(0, 4000)
}

async function resolveFromUpstreams(ctx: Ctx, post: ParsedXPost): Promise<ResolvePostResponse | null> {
  // Primary: FxTwitter public JSON API (returns full text, quoted post text, and expanded URLs).
  const fx = await fetchJson(ctx, `https://api.fxtwitter.com/${post.user}/status/${post.id}`)
  if (fx.status === 200 && fx.data?.tweet && typeof fx.data.tweet === 'object') {
    const text = collectFxText(fx.data.tweet)
    if (text) {
      const screen = typeof fx.data.tweet.author?.screen_name === 'string' && fx.data.tweet.author.screen_name ? `@${fx.data.tweet.author.screen_name}` : null
      return { url: post.canonical, provider: 'x', author: screen, text }
    }
  }

  // Fallback: Twitter's public oEmbed endpoint.
  const oembedUrl = `https://publish.twitter.com/oembed?omit_script=true&url=${encodeURIComponent(post.canonical)}`
  const oembed = await fetchJson(ctx, oembedUrl)
  if (oembed.status === 200 && typeof oembed.data?.html === 'string') {
    const text = stripOembedHtml(oembed.data.html)
    if (text) {
      const author = typeof oembed.data.author_name === 'string' && oembed.data.author_name.trim() ? oembed.data.author_name.trim() : null
      return { url: post.canonical, provider: 'x', author, text }
    }
  }

  if (fx.status === 404 || oembed.status === 404 || fx.status === 401 || oembed.status === 403) return null
  throw new HttpError(502, 'Could not reach X to read that post. Copy the post text or contract address instead.', 'post_upstream_unavailable')
}

export async function resolvePost(ctx: Ctx, rawUrl: string | null): Promise<ResolvePostResponse> {
  const post = parseXPostUrl(rawUrl)
  if (!post) throw new HttpError(400, 'url must be a public x.com or twitter.com post link', 'bad_post_url')
  const result = await memo(`post:x:${post.id}`, CACHE_MS, () => resolveFromUpstreams(ctx, post), (v) => v !== null)
  if (!result) throw new HttpError(404, 'Could not read that post (it may be private or deleted). Copy the contract address instead.', 'post_not_found')
  return result
}
