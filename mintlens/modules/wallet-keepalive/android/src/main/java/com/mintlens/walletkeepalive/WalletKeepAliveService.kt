package com.mintlens.walletkeepalive

import android.app.Notification
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.NotificationChannelCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * A foreground service that runs only while a Mobile Wallet Adapter request is open in the wallet.
 *
 * Some Android skins (HyperOS among them) freeze an app a few seconds after it leaves the screen. A frozen MintLens
 * cannot read the wallet's answer, so a request the user approved never completes. A foreground service keeps the
 * process out of the cached state those freezers act on, for exactly as long as the request is in flight.
 *
 * On Android 14+ it is a `shortService`: no special permission, and a 3-minute limit that a wallet request never
 * needs. Below that it is a plain foreground service, with the same limit applied by [MAX_LIFETIME_MS].
 */
class WalletKeepAliveService : Service() {
  /** True between a successful startForeground() and [finish]. */
  internal var inForeground = false
    private set

  private val main = Handler(Looper.getMainLooper())
  private val expire = Runnable { finish() }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    KeepAlive.attach(this)
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    // Each start came from startForegroundService(), which obliges the service to call startForeground(), even when it
    // is about to stop: stopping without it crashes the app. A service already in the foreground calls it again, which
    // restarts its time limit (MintLens is on screen whenever it asks: see KeepAlive.start).
    val entered =
      try {
        enterForeground(buildNotification())
        true
      } catch (error: RuntimeException) {
        Log.w(KeepAlive.TAG, "The wallet keepalive could not enter the foreground", error)
        // The usual cause is the notification (a bad icon or colour in the app's meta-data): try a bare one once.
        runCatching { enterForeground(bareNotification()) }
          .onFailure { Log.w(KeepAlive.TAG, "The wallet keepalive could not enter the foreground with a bare notification", it) }
          .isSuccess
      }
    if (!entered && !inForeground) {
      KeepAlive.onStarted(this, false)
      stopSelf()
      return START_NOT_STICKY
    }
    // Restarted on every successful startForeground(); a refused restart keeps the running service and its old limit.
    if (entered) {
      main.removeCallbacks(expire)
      main.postDelayed(expire, MAX_LIFETIME_MS)
    }
    inForeground = true
    KeepAlive.onStarted(this, true)
    return START_NOT_STICKY
  }

  /**
   * Android 14: the shortService reached its time limit, and Android expects it to stop within seconds. The wallet
   * request carries on without the keepalive: if the phone then freezes MintLens, the freeze watch reports it as a
   * missed answer rather than a cancel. The next request starts a new service.
   */
  override fun onTimeout(startId: Int) {
    Log.i(KeepAlive.TAG, "The wallet keepalive reached its time limit")
    finish()
  }

  /** Android 15+: the same callback for time-limited service types. */
  override fun onTimeout(startId: Int, fgsType: Int) = onTimeout(startId)

  /** Leaves the foreground, removes the notification and stops. A later request starts a new service. */
  internal fun finish() {
    main.removeCallbacks(expire)
    if (inForeground) {
      inForeground = false
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    }
    stopSelf()
  }

  override fun onDestroy() {
    main.removeCallbacks(expire)
    inForeground = false
    KeepAlive.detach(this)
    super.onDestroy()
  }

  private fun enterForeground(notification: Notification) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE)
    } else {
      startForeground(NOTIFICATION_ID, notification)
    }
  }

  /**
   * Quiet on purpose: a low-importance channel, no sound, and deferred, so Android 12+ shows it only when the wallet
   * takes longer than about ten seconds. Without the notification permission (Android 13+) it is not shown at all, and
   * the service runs just the same.
   */
  private fun buildNotification(): Notification {
    NotificationManagerCompat.from(this).createNotificationChannel(
      NotificationChannelCompat.Builder(CHANNEL_ID, NotificationManagerCompat.IMPORTANCE_LOW)
        .setName(getString(R.string.wallet_keepalive_channel_name))
        .setDescription(getString(R.string.wallet_keepalive_channel_description))
        .setShowBadge(false)
        .build(),
    )
    val meta = appMetaData()
    val builder = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(meta?.getInt(ICON_META_DATA)?.takeIf { it != 0 } ?: android.R.drawable.stat_notify_sync)
      .setContentTitle(getString(R.string.wallet_keepalive_title))
      .setContentText(getString(R.string.wallet_keepalive_text))
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setOngoing(true)
      .setSilent(true)
      .setShowWhen(false)
      .setLocalOnly(true)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_DEFERRED)
    meta?.getInt(COLOR_META_DATA)?.takeIf { it != 0 }?.let { color ->
      runCatching { ContextCompat.getColor(this, color) }.onSuccess { builder.setColor(it) }
    }
    return builder.build()
  }

  /** The fallback: a system icon, no colour, and no channel set-up beyond what [buildNotification] may have done. */
  private fun bareNotification(): Notification {
    runCatching {
      NotificationManagerCompat.from(this).createNotificationChannel(
        NotificationChannelCompat.Builder(CHANNEL_ID, NotificationManagerCompat.IMPORTANCE_LOW).setName("Wallet requests").build(),
      )
    }
    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.stat_notify_sync)
      .setContentTitle("Waiting for your wallet…")
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setOngoing(true)
      .setSilent(true)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_DEFERRED)
      .build()
  }

  /** The manifest meta-data, where expo-notifications names the app's notification icon and colour. */
  private fun appMetaData(): Bundle? =
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        packageManager
          .getApplicationInfo(packageName, PackageManager.ApplicationInfoFlags.of(PackageManager.GET_META_DATA.toLong()))
          .metaData
      } else {
        @Suppress("DEPRECATION")
        packageManager.getApplicationInfo(packageName, PackageManager.GET_META_DATA).metaData
      }
    } catch (error: PackageManager.NameNotFoundException) {
      null
    }

  private companion object {
    const val CHANNEL_ID = "wallet-requests"
    const val NOTIFICATION_ID = 0x4D4C
    const val ICON_META_DATA = "expo.modules.notifications.default_notification_icon"
    const val COLOR_META_DATA = "expo.modules.notifications.default_notification_color"

    /** A wallet request ends well within this; Android 14+ ends a shortService at 3 minutes. */
    const val MAX_LIFETIME_MS = 170_000L
  }
}
