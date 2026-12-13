/**
 * Makes MintLens a target of the Android share sheet and of the text-selection toolbar.
 *
 *  - ACTION_SEND (text/plain): "Share → MintLens" from X, Telegram, Discord, Chrome…
 *  - ACTION_PROCESS_TEXT: select a contract address anywhere → "X-Ray with MintLens"
 *
 * Both intents are rewritten in MainActivity into a regular deep link before React Native reads
 * them, so the JS side only ever deals with URLs and no extra native module is needed. The shared
 * text travels base64url-encoded (`mintlens://share?text64=…`, UTF-8): the router decodes a deep
 * link before it splits the query, so a plain `text=` parameter lost everything after a "&" or "#".
 */
const { withAndroidManifest, withMainActivity, AndroidConfig } = require('expo/config-plugins')

const HELPER_MARKER = '// @mintlens-share-intent'
/** Bump when the Kotlin below changes, so a project prebuilt with an older copy gets the new one. */
const HELPER_VERSION = `${HELPER_MARKER} v2`

const INTENT_FILTERS = [
  {
    $: { 'android:label': 'X-Ray with MintLens' },
    action: [{ $: { 'android:name': 'android.intent.action.SEND' } }],
    category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
    data: [{ $: { 'android:mimeType': 'text/plain' } }],
  },
  {
    $: { 'android:label': 'X-Ray with MintLens' },
    action: [{ $: { 'android:name': 'android.intent.action.PROCESS_TEXT' } }],
    category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
    data: [{ $: { 'android:mimeType': 'text/plain' } }],
  },
]

const HELPER_KOTLIN = `
  ${HELPER_VERSION}
  override fun onNewIntent(intent: Intent) {
    mintlensRewriteShareIntent(intent)
    setIntent(intent)
    super.onNewIntent(intent)
  }

  private fun mintlensRewriteShareIntent(intent: Intent?) {
    if (intent == null) return
    val shared: String? = when (intent.action) {
      Intent.ACTION_SEND -> intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
      Intent.ACTION_PROCESS_TEXT -> intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT)?.toString()
      else -> null
    }
    if (shared.isNullOrBlank()) return
    var clipped = shared.take(2000)
    // Never cut an emoji in half: a lone surrogate would not survive UTF-8 encoding.
    if (clipped.isNotEmpty() && Character.isHighSurrogate(clipped.last())) clipped = clipped.dropLast(1)
    val encoded = Base64.encodeToString(
      clipped.toByteArray(Charsets.UTF_8),
      Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP
    )
    intent.action = Intent.ACTION_VIEW
    intent.data = Uri.parse("mintlens://share?text64=" + encoded)
  }
`

function addImport(contents, importLine) {
  if (contents.includes(importLine)) return contents
  return contents.replace(/(package [^\n]+\n)/, `$1${importLine}\n`)
}

/** Removes an older copy of the helper. It always sits at the end of the class, right before the last brace. */
function removeHelper(contents) {
  const marker = contents.indexOf(HELPER_MARKER)
  if (marker === -1) return contents
  const lineStart = contents.lastIndexOf('\n', marker)
  const lastBrace = contents.lastIndexOf('}')
  if (lineStart === -1 || lastBrace < marker) return contents
  return `${contents.slice(0, lineStart)}\n${contents.slice(lastBrace)}`
}

module.exports = function withShareIntent(config) {
  config = withAndroidManifest(config, (cfg) => {
    const activity = AndroidConfig.Manifest.getMainActivityOrThrow(cfg.modResults)
    activity['intent-filter'] = activity['intent-filter'] ?? []
    const hasAction = (name) =>
      activity['intent-filter'].some((filter) => (filter.action ?? []).some((a) => a.$['android:name'] === name))
    for (const filter of INTENT_FILTERS) {
      if (!hasAction(filter.action[0].$['android:name'])) activity['intent-filter'].push(filter)
    }
    return cfg
  })

  config = withMainActivity(config, (cfg) => {
    if (cfg.modResults.language !== 'kt') {
      throw new Error('with-share-intent expects a Kotlin MainActivity')
    }
    let contents = cfg.modResults.contents
    if (!contents.includes(HELPER_VERSION)) {
      contents = removeHelper(contents)
      contents = addImport(contents, 'import android.net.Uri')
      contents = addImport(contents, 'import android.content.Intent')
      contents = addImport(contents, 'import android.util.Base64')
      // Rewrite the launch intent before React Native's Linking module reads it.
      if (!contents.includes('mintlensRewriteShareIntent(intent)')) {
        contents = contents.replace(
          /(\n\s*)super\.onCreate\(null\)/,
          `$1mintlensRewriteShareIntent(intent)$1super.onCreate(null)`,
        )
      }
      const lastBrace = contents.lastIndexOf('}')
      contents = `${contents.slice(0, lastBrace).trimEnd()}\n${HELPER_KOTLIN}}\n`
    }
    cfg.modResults.contents = contents
    return cfg
  })

  return config
}
