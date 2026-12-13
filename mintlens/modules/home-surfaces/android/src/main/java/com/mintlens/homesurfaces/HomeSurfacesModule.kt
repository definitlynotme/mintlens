package com.mintlens.homesurfaces

import android.app.StatusBarManager
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.graphics.drawable.Icon
import android.os.Build
import android.util.Log
import androidx.core.content.pm.ShortcutManagerCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** The home-screen widget, the Quick Settings tile and the launcher shortcuts. See src/lib/home-surfaces.ts. */
class HomeSurfacesModule : Module() {
  private val context: Context?
    get() = appContext.reactContext?.applicationContext

  override fun definition() = ModuleDefinition {
    Name("HomeSurfaces")

    // Stores the widget state (JSON, see WidgetState) and redraws every placed widget. Returns how many are placed.
    Function("setWidgetState") { json: String ->
      val ctx = context ?: return@Function 0
      WidgetState.save(ctx, json)
      WatchdogWidget.renderAll(ctx)
    }

    // Redraws the placed widgets from the stored state (for example so "x min ago" is current).
    Function("updateWidgets") {
      val ctx = context ?: return@Function 0
      WatchdogWidget.renderAll(ctx)
    }

    Function("widgetCount") {
      val ctx = context ?: return@Function 0
      WatchdogWidget.ids(ctx).size
    }

    Function("canPinWidget") {
      val ctx = context ?: return@Function false
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && AppWidgetManager.getInstance(ctx).isRequestPinAppWidgetSupported
    }

    // Asks the launcher to show its "Add widget" dialog. False when the launcher does not support it (add it by hand).
    Function("requestPinAppWidget") {
      val ctx = context ?: return@Function false
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return@Function false
      val manager = AppWidgetManager.getInstance(ctx)
      if (!manager.isRequestPinAppWidgetSupported) return@Function false
      try {
        manager.requestPinAppWidget(ComponentName(ctx, WatchdogWidgetProvider::class.java), null, null)
      } catch (error: RuntimeException) {
        Log.w(TAG, "requestPinAppWidget failed", error)
        false
      }
    }

    Function("canAddTile") {
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
    }

    // Android 13+: the system dialog that adds the tile to Quick Settings. Resolves "added", "already_added",
    // "not_added", "unsupported" or "error:<code>". Must be called while MintLens is on screen.
    AsyncFunction("requestAddTileService") { promise: Promise ->
      val ctx = appContext.currentActivity ?: context
      if (ctx == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
        promise.resolve("unsupported")
        return@AsyncFunction
      }
      try {
        val bar = ctx.getSystemService(StatusBarManager::class.java)
        if (bar == null) {
          promise.resolve("unsupported")
          return@AsyncFunction
        }
        bar.requestAddTileService(
          ComponentName(ctx, XRayTileService::class.java),
          ctx.getString(R.string.home_tile_label),
          Icon.createWithResource(ctx, R.drawable.home_surfaces_ic_tile),
          ctx.mainExecutor,
        ) { result ->
          promise.resolve(
            when (result) {
              StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_ADDED -> "added"
              StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_ALREADY_ADDED -> "already_added"
              StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_NOT_ADDED -> "not_added"
              else -> "error:$result"
            },
          )
        }
      } catch (error: RuntimeException) {
        Log.w(TAG, "requestAddTileService failed", error)
        promise.resolve("error:exception")
      }
    }

    // Dynamic launcher shortcuts: Paste, Scan, Watchdogs and the last two X-Rayed tokens ([{mint, symbol}] JSON).
    Function("setRecentTokens") { json: String ->
      val ctx = context ?: return@Function 0
      try {
        Shortcuts.setDynamic(ctx, json)
      } catch (error: RuntimeException) {
        // The launcher rate-limits shortcut updates; the next X-Ray tries again.
        Log.w(TAG, "setDynamicShortcuts failed", error)
        0
      }
    }

    Function("canPinShortcut") {
      val ctx = context ?: return@Function false
      ShortcutManagerCompat.isRequestPinShortcutSupported(ctx)
    }

    // Asks the launcher to pin a home-screen icon for one token (ticker letters only, no verdict).
    Function("requestPinShortcut") { mint: String, symbol: String ->
      val ctx = context ?: return@Function false
      if (!ShortcutManagerCompat.isRequestPinShortcutSupported(ctx)) return@Function false
      try {
        ShortcutManagerCompat.requestPinShortcut(ctx, Shortcuts.tokenShortcut(ctx, Shortcuts.Token(mint, symbol)), null)
      } catch (error: RuntimeException) {
        Log.w(TAG, "requestPinShortcut failed", error)
        false
      }
    }
  }

  private companion object {
    const val TAG = "HomeSurfaces"
  }
}
