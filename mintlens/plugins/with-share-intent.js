/**
 * Makes MintLens a target of the Android share sheet and of the text-selection toolbar.
 *
 *  - ACTION_SEND (text/plain): "Share → MintLens" from X, Telegram, Discord, Chrome…
 *  - ACTION_PROCESS_TEXT: select a contract address anywhere → "X-Ray with MintLens"
 *
 * Both intents are rewritten in MainActivity into a regular deep link
 * (`mintlens://share?text=…`) before React Native reads them, so the JS side only
 * ever deals with URLs and no extra native module is needed.
 */
const { withAndroidManifest, withMainActivity, AndroidConfig } = require('expo/config-plugins')

const HELPER_MARKER = '// @mintlens-share-intent'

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
  ${HELPER_MARKER}
  override fun onNewIntent(intent: Intent) {
    mintlensRewriteShareIntent(intent)
    setIntent(intent)
    super.onNewIntent(intent)
  }

  private fun mintlensRewriteShareIntent(intent: Intent?) {
    if (intent == null) return
    val shared: String? = when (intent.action) {
      Intent.ACTION_SEND -> intent.getStringExtra(Intent.EXTRA_TEXT)
      Intent.ACTION_PROCESS_TEXT -> intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT)?.toString()
      else -> null
    }
    if (shared.isNullOrBlank()) return
    intent.action = Intent.ACTION_VIEW
    intent.data = Uri.parse("mintlens://share?text=" + Uri.encode(shared.take(2000)))
  }
`

function addImport(contents, importLine) {
  if (contents.includes(importLine)) return contents
  return contents.replace(/(package [^\n]+\n)/, `$1${importLine}\n`)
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
    if (!contents.includes(HELPER_MARKER)) {
      contents = addImport(contents, 'import android.net.Uri')
      contents = addImport(contents, 'import android.content.Intent')
      // Rewrite the launch intent before React Native's Linking module reads it.
      contents = contents.replace(
        /(\n\s*)super\.onCreate\(null\)/,
        `$1mintlensRewriteShareIntent(intent)$1super.onCreate(null)`,
      )
      const lastBrace = contents.lastIndexOf('}')
      contents = `${contents.slice(0, lastBrace)}${HELPER_KOTLIN}}\n`
    }
    cfg.modResults.contents = contents
    return cfg
  })

  return config
}
