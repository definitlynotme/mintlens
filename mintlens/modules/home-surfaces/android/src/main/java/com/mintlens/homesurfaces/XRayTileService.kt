package com.mintlens.homesurfaces

import android.annotation.SuppressLint
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.util.Log

/**
 * Quick Settings tile "X-Ray copied". A tap collapses the shade and opens `mintlens://paste?auto=1`; MintLens then reads
 * the clipboard itself, in the foreground (Android 10+ lets only the focused app read it), and opens the verdict. The
 * tile never reads the clipboard and holds no state.
 */
class XRayTileService : TileService() {
  override fun onStartListening() {
    super.onStartListening()
    qsTile?.apply {
      state = Tile.STATE_INACTIVE
      label = getString(R.string.home_tile_label)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) subtitle = getString(R.string.home_tile_subtitle)
      updateTile()
    }
  }

  override fun onClick() {
    super.onClick()
    // On the lock screen the phone is unlocked first: what is on the clipboard is not shown to whoever holds it.
    if (isLocked) unlockAndRun { open() } else open()
  }

  @SuppressLint("StartActivityAndCollapseDeprecated")
  private fun open() {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        // Android 14+ refuses the Intent overload for apps targeting 34+.
        startActivityAndCollapse(Links.pending(this, Links.PASTE, 3))
      } else {
        @Suppress("DEPRECATION")
        startActivityAndCollapse(Links.view(this, Links.PASTE))
      }
    } catch (error: RuntimeException) {
      Log.w("MintLensTile", "Could not open MintLens from the tile", error)
    }
  }
}
