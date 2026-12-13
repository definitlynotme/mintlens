package com.mintlens.homesurfaces

import android.content.Context
import org.json.JSONObject

/** One watched token as the widget shows it. Every number is from the token's latest X-Ray (CoinGecko data). */
internal data class WidgetRow(
  val mint: String,
  val symbol: String,
  /** SAFE, CAUTION, DANGER or UNKNOWN. */
  val verdict: String,
  val score: Int?,
  val liquidityUsd: Double?,
  val change24hPct: Double?,
)

internal data class WidgetAlert(val title: String, val at: Long, val test: Boolean)

/**
 * What the app last stored for the widget. `updatedAt` is when the oldest row's data was fetched (0 = never), so the
 * "Updated" line can never make old data look fresh.
 */
internal data class WidgetState(
  val signedIn: Boolean,
  val mode: String,
  val watchCount: Int,
  val updatedAt: Long,
  val rows: List<WidgetRow>,
  val lastAlert: WidgetAlert?,
) {
  companion object {
    private const val PREFS = "mintlens_home_surfaces"
    private const val KEY = "widget_state_v1"

    val EMPTY = WidgetState(signedIn = false, mode = "watchdogs", watchCount = 0, updatedAt = 0L, rows = emptyList(), lastAlert = null)

    fun save(context: Context, json: String) {
      // Parsed first: malformed input never replaces a good state.
      parse(json) ?: throw IllegalArgumentException("Widget state is not valid JSON")
      context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, json).apply()
    }

    fun load(context: Context): WidgetState? =
      context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null)?.let { parse(it) }

    private fun JSONObject.optNumber(name: String): Double? =
      if (!has(name) || isNull(name)) null else optDouble(name).takeIf { !it.isNaN() && !it.isInfinite() }

    fun parse(json: String): WidgetState? =
      try {
        val root = JSONObject(json)
        val rows = root.optJSONArray("rows")
        val list = buildList {
          if (rows != null) {
            for (i in 0 until minOf(rows.length(), 3)) {
              val row = rows.optJSONObject(i) ?: continue
              val mint = row.optString("mint")
              if (mint.isBlank()) continue
              add(
                WidgetRow(
                  mint = mint,
                  symbol = row.optString("symbol").ifBlank { mint.take(4) },
                  verdict = row.optString("verdict", "UNKNOWN"),
                  score = row.optNumber("score")?.toInt(),
                  liquidityUsd = row.optNumber("liquidityUsd"),
                  change24hPct = row.optNumber("change24hPct"),
                ),
              )
            }
          }
        }
        val alert = root.optJSONObject("lastAlert")?.let {
          val title = it.optString("title")
          val at = it.optLong("at", 0L)
          if (title.isBlank() || at <= 0L) null else WidgetAlert(title, at, it.optBoolean("test", false))
        }
        WidgetState(
          signedIn = root.optBoolean("signedIn", false),
          mode = root.optString("mode", "watchdogs").ifBlank { "watchdogs" },
          watchCount = root.optInt("watchCount", list.size),
          updatedAt = root.optLong("updatedAt", 0L),
          rows = list,
          lastAlert = alert,
        )
      } catch (error: Exception) {
        null
      }
  }
}
