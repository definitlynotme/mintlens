package com.mintlens.homesurfaces

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri

/** Deep links into the app. Every home surface only ever opens a screen: none of them reads or sends anything. */
internal object Links {
  const val LENS = "mintlens://"
  const val SCAN = "mintlens://scan"
  const val PASTE = "mintlens://paste?auto=1"
  const val WATCHDOGS = "mintlens://alerts"
  const val COINGECKO_API = "https://www.coingecko.com/en/api"

  fun token(mint: String): String = "mintlens://token/${Uri.encode(mint)}"

  /** Opens an external web URL (such as the CoinGecko attribution link) in the user's browser. */
  fun externalPending(context: Context, url: String, requestCode: Int): PendingIntent {
    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    return PendingIntent.getActivity(
      context,
      requestCode,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  /**
   * An explicit VIEW intent for MintLens' own launcher activity: the deep link cannot be picked up by another app,
   * and a launcher that refuses implicit shortcut intents still accepts it.
   */
  fun view(context: Context, url: String): Intent {
    val launcher = context.packageManager.getLaunchIntentForPackage(context.packageName)
    return Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
      setPackage(context.packageName)
      launcher?.component?.let { component = it }
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }
  }

  fun pending(context: Context, url: String, requestCode: Int): PendingIntent =
    PendingIntent.getActivity(
      context,
      requestCode,
      view(context, url),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
}
