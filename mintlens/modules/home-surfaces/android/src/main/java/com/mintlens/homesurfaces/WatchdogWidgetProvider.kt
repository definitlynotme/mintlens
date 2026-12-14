package com.mintlens.homesurfaces

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.text.format.DateFormat
import android.text.format.DateUtils
import android.view.View
import android.widget.RemoteViews
import java.util.Calendar
import java.util.Date
import java.util.Locale
import kotlin.math.abs

/**
 * The 4x2 "Watchdogs" home-screen widget. It draws only what the app stored after its last watchdog poll: no network,
 * no JS, so it works with MintLens closed. Android's periodic update (30 min) just redraws it, which keeps the age of
 * the data on screen honest.
 */
class WatchdogWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
    WatchdogWidget.render(context, manager, ids)
  }
}

internal object WatchdogWidget {
  private const val STALE_MS = 60 * 60 * 1000L

  private val ROWS = listOf(
    RowIds(R.id.home_surfaces_row1, R.id.home_surfaces_dot1, R.id.home_surfaces_sym1, R.id.home_surfaces_score1, R.id.home_surfaces_liq1, R.id.home_surfaces_chg1),
    RowIds(R.id.home_surfaces_row2, R.id.home_surfaces_dot2, R.id.home_surfaces_sym2, R.id.home_surfaces_score2, R.id.home_surfaces_liq2, R.id.home_surfaces_chg2),
    RowIds(R.id.home_surfaces_row3, R.id.home_surfaces_dot3, R.id.home_surfaces_sym3, R.id.home_surfaces_score3, R.id.home_surfaces_liq3, R.id.home_surfaces_chg3),
  )

  private data class RowIds(val row: Int, val dot: Int, val symbol: Int, val score: Int, val liquidity: Int, val change: Int)

  private const val SAFE = 0xFF3DF5B6.toInt()
  private const val CAUTION = 0xFFFFC043.toInt()
  private const val DANGER = 0xFFFF5470.toInt()
  private const val UNKNOWN = 0xFF8C9BB5.toInt()
  private const val MUTED = 0xFF7A8AA4.toInt()
  private const val SECONDARY = 0xFFA9B6CC.toInt()

  fun ids(context: Context): IntArray {
    val manager = AppWidgetManager.getInstance(context)
    return manager.getAppWidgetIds(ComponentName(context, WatchdogWidgetProvider::class.java))
  }

  fun renderAll(context: Context): Int {
    val ids = ids(context)
    if (ids.isNotEmpty()) render(context, AppWidgetManager.getInstance(context), ids)
    return ids.size
  }

  fun render(context: Context, manager: AppWidgetManager, ids: IntArray) {
    val views = build(context, WidgetState.load(context) ?: WidgetState.EMPTY, System.currentTimeMillis())
    for (id in ids) manager.updateAppWidget(id, views)
  }

  private fun verdictColor(verdict: String): Int =
    when (verdict) {
      "SAFE" -> SAFE
      "CAUTION" -> CAUTION
      "DANGER" -> DANGER
      else -> UNKNOWN
    }

  private fun verdictWords(verdict: String): String =
    when (verdict) {
      "SAFE" -> "Low risk"
      "CAUTION" -> "Caution"
      "DANGER" -> "High risk"
      else -> "No verdict"
    }

  private fun usd(value: Double?): String {
    if (value == null) return "—"
    val v = abs(value)
    return when {
      v >= 1e9 -> String.format(Locale.US, "$%.1fB", value / 1e9)
      v >= 1e6 -> String.format(Locale.US, "$%.1fM", value / 1e6)
      v >= 1e3 -> String.format(Locale.US, "$%.0fK", value / 1e3)
      else -> String.format(Locale.US, "$%.0f", value)
    }
  }

  private fun pct(value: Double?): String =
    if (value == null) "—" else String.format(Locale.US, "%s%.1f%%", if (value > 0) "+" else if (value < 0) "−" else "", abs(value))

  private fun clock(context: Context, at: Long, now: Long): String {
    val time = DateFormat.getTimeFormat(context).format(Date(at))
    val then = Calendar.getInstance().apply { timeInMillis = at }
    val today = Calendar.getInstance().apply { timeInMillis = now }
    val sameDay = then.get(Calendar.YEAR) == today.get(Calendar.YEAR) && then.get(Calendar.DAY_OF_YEAR) == today.get(Calendar.DAY_OF_YEAR)
    return if (sameDay) time else "${DateUtils.formatDateTime(context, at, DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_MONTH or DateUtils.FORMAT_NO_YEAR)} $time"
  }

  fun build(context: Context, state: WidgetState, now: Long): RemoteViews {
    val views = RemoteViews(context.packageName, R.layout.home_surfaces_widget)

    val title = context.getString(R.string.home_widget_title)
    val recentMode = state.mode == "recent" && state.rows.isNotEmpty()
    views.setOnClickPendingIntent(
      R.id.home_surfaces_title,
      Links.pending(context, if (recentMode) Links.LENS else Links.WATCHDOGS, 1),
    )
    views.setOnClickPendingIntent(R.id.home_surfaces_empty, Links.pending(context, Links.WATCHDOGS, 1))
    views.setOnClickPendingIntent(R.id.home_surfaces_scan, Links.pending(context, Links.SCAN, 2))
    views.setOnClickPendingIntent(R.id.home_surfaces_paste, Links.pending(context, Links.PASTE, 3))
    views.setOnClickPendingIntent(R.id.home_surfaces_source, Links.externalPending(context, Links.COINGECKO_API, 4))

    views.setTextViewText(
      R.id.home_surfaces_title,
      when {
        recentMode -> "Recent X-Rays"
        state.watchCount > 0 -> "$title · ${state.watchCount}"
        else -> title
      },
    )

    val empty = when {
      state.rows.isNotEmpty() -> null
      state.updatedAt <= 0L && !state.signedIn -> context.getString(R.string.home_widget_never)
      !state.signedIn -> context.getString(R.string.home_widget_signed_out)
      else -> context.getString(R.string.home_widget_empty)
    }
    views.setViewVisibility(R.id.home_surfaces_empty, if (empty == null) View.GONE else View.VISIBLE)
    if (empty != null) views.setTextViewText(R.id.home_surfaces_empty, empty)

    val symbolCounts = state.rows.groupingBy { it.symbol.uppercase(Locale.US) }.eachCount()
    ROWS.forEachIndexed { index, ids ->
      val row = if (empty == null) state.rows.getOrNull(index) else null
      if (row == null) {
        views.setViewVisibility(ids.row, View.GONE)
        return@forEachIndexed
      }
      val shortMint = if (row.mint.length > 9) "${row.mint.take(4)}…${row.mint.takeLast(4)}" else row.mint
      val duplicateSymbol = (symbolCounts[row.symbol.uppercase(Locale.US)] ?: 0) > 1
      val displaySymbol = if (duplicateSymbol) "${row.symbol} · $shortMint" else row.symbol
      views.setViewVisibility(ids.row, View.VISIBLE)
      views.setTextColor(ids.dot, verdictColor(row.verdict))
      views.setTextViewText(ids.symbol, displaySymbol)
      views.setTextViewText(ids.score, row.score?.toString() ?: "—")
      views.setTextViewText(ids.liquidity, "liq ${usd(row.liquidityUsd)}")
      views.setTextViewText(ids.change, "24h ${pct(row.change24hPct)}")
      views.setTextColor(
        ids.change,
        when {
          row.change24hPct == null -> SECONDARY
          row.change24hPct <= -10 -> DANGER
          row.change24hPct >= 0 -> SAFE
          else -> CAUTION
        },
      )
      views.setContentDescription(
        ids.row,
        "${row.symbol} ($shortMint): ${verdictWords(row.verdict)}, score ${row.score ?: "unknown"}, liquidity ${usd(row.liquidityUsd)}, 24 hour change ${pct(row.change24hPct)}. Opens the X-Ray.",
      )
      views.setOnClickPendingIntent(ids.row, Links.pending(context, Links.token(row.mint), 10 + index))
    }

    val alert = state.lastAlert
    if (alert != null && state.signedIn) {
      views.setViewVisibility(R.id.home_surfaces_alert, View.VISIBLE)
      views.setTextViewText(R.id.home_surfaces_alert, "Last alert ${clock(context, alert.at, now)} · ${alert.title}")
      views.setTextColor(R.id.home_surfaces_alert, if (alert.test) SECONDARY else CAUTION)
    } else {
      views.setViewVisibility(R.id.home_surfaces_alert, View.GONE)
    }

    if (state.updatedAt > 0L) {
      val age = now - state.updatedAt
      val stale = age >= STALE_MS
      val ago = DateUtils.getRelativeTimeSpanString(state.updatedAt, now, DateUtils.MINUTE_IN_MILLIS, DateUtils.FORMAT_ABBREV_RELATIVE)
      views.setTextViewText(
        R.id.home_surfaces_updated,
        if (stale) "Updated ${clock(context, state.updatedAt, now)} · $ago" else "Updated ${clock(context, state.updatedAt, now)}",
      )
      views.setTextColor(R.id.home_surfaces_updated, if (stale) CAUTION else MUTED)
    } else {
      views.setTextViewText(R.id.home_surfaces_updated, context.getString(R.string.home_widget_never))
      views.setTextColor(R.id.home_surfaces_updated, MUTED)
    }
    return views
  }
}
