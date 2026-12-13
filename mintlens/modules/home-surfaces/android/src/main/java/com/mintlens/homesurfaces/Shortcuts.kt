package com.mintlens.homesurfaces

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Typeface
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import org.json.JSONArray

/**
 * Launcher shortcuts (long-press the icon): Paste, Scan and Watchdogs, plus the last two X-Rayed tokens; and pinned
 * per-token icons on the home screen.
 *
 * A token's icon shows its ticker letters on MintLens' neutral colours, never a verdict: an icon cannot update, and a
 * colour baked in today would show a stale verdict as current tomorrow. Tapping it always opens a fresh X-Ray.
 */
internal object Shortcuts {
  private const val BG = 0xFF070B14.toInt()
  private const val RING = 0xFF18233B.toInt()
  private const val INK = 0xFFF2F6FC.toInt()
  private const val ACCENT = 0xFF3DF5B6.toInt()

  data class Token(val mint: String, val symbol: String)

  private fun fixed(context: Context): List<ShortcutInfoCompat> =
    listOf(
      build(context, "paste", R.string.home_shortcut_paste, R.string.home_shortcut_paste_long, R.drawable.home_surfaces_ic_paste, Links.PASTE, 0),
      build(context, "scan", R.string.home_shortcut_scan, R.string.home_shortcut_scan_long, R.drawable.home_surfaces_ic_scan, Links.SCAN, 1),
      build(context, "watchdogs", R.string.home_shortcut_watch, R.string.home_shortcut_watch_long, R.drawable.home_surfaces_ic_watch, Links.WATCHDOGS, 4),
    )

  private fun build(context: Context, id: String, short: Int, long: Int, icon: Int, url: String, rank: Int): ShortcutInfoCompat =
    ShortcutInfoCompat.Builder(context, id)
      .setShortLabel(context.getString(short))
      .setLongLabel(context.getString(long))
      .setIcon(IconCompat.createWithResource(context, icon))
      .setIntent(Links.view(context, url))
      .setRank(rank)
      .build()

  fun tokenShortcut(context: Context, token: Token, rank: Int = 0): ShortcutInfoCompat {
    val symbol = token.symbol.trim().ifBlank { token.mint.take(4) }
    return ShortcutInfoCompat.Builder(context, "token-${token.mint}")
      .setShortLabel(symbol.take(10))
      .setLongLabel("X-Ray $symbol".take(25))
      .setIcon(IconCompat.createWithAdaptiveBitmap(tickerIcon(context, symbol)))
      .setIntent(Links.view(context, Links.token(token.mint)))
      .setRank(rank)
      .build()
  }

  /** Replaces the dynamic shortcuts: the three fixed ones and up to two recent tokens. Returns how many were set. */
  fun setDynamic(context: Context, recentJson: String): Int {
    val recent = parseTokens(recentJson).take(2)
    val list = fixed(context).toMutableList()
    recent.forEachIndexed { index, token -> list += tokenShortcut(context, token, rank = 2 + index) }
    val max = ShortcutManagerCompat.getMaxShortcutCountPerActivity(context).coerceAtLeast(1)
    val chosen = list.sortedBy { it.rank }.take(max)
    ShortcutManagerCompat.setDynamicShortcuts(context, chosen)
    return chosen.size
  }

  fun parseTokens(json: String): List<Token> =
    try {
      val array = JSONArray(json)
      buildList {
        for (i in 0 until array.length()) {
          val item = array.optJSONObject(i) ?: continue
          val mint = item.optString("mint")
          if (mint.isNotBlank()) add(Token(mint, item.optString("symbol")))
        }
      }
    } catch (error: Exception) {
      emptyList()
    }

  /** Up to three ticker letters inside the adaptive icon's safe zone (the inner 72 of 108 dp). */
  private fun tickerIcon(context: Context, symbol: String): Bitmap {
    val size = (108 * context.resources.displayMetrics.density).toInt().coerceIn(108, 512)
    val bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    canvas.drawColor(BG)
    val center = size / 2f
    val ring = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      style = Paint.Style.STROKE
      strokeWidth = size * 0.025f
      color = RING
    }
    canvas.drawCircle(center, center, size * 0.30f, ring)
    val letters = symbol.filter { it.isLetterOrDigit() }.uppercase().take(3).ifEmpty { "?" }
    val text = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = INK
      typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      textAlign = Paint.Align.CENTER
      textSize = size * (if (letters.length <= 2) 0.24f else 0.18f)
    }
    val baseline = center - (text.descent() + text.ascent()) / 2
    canvas.drawText(letters, center, baseline, text)
    // A small lens mark under the letters says "MintLens X-Ray", in the brand colour, the same for every token.
    val mark = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = ACCENT }
    canvas.drawCircle(center, center + size * 0.19f, size * 0.022f, mark)
    return bitmap
  }
}
