package com.mintlens.walletkeepalive

import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import androidx.core.content.ContextCompat
import java.util.concurrent.atomic.AtomicInteger

/**
 * Whether MintLens wants the keepalive, and the service that provides it.
 *
 * Every field is read and written on the main thread only: the service's lifecycle callbacks run there, and [start]
 * and [stop] post there from whichever thread calls them, in the order they were called.
 */
internal object KeepAlive {
  const val TAG = "WalletKeepAlive"

  /** How long [start] waits for the service to reach the foreground before the wallet request goes ahead anyway. */
  private const val READY_TIMEOUT_MS = 1_500L

  private val main = Handler(Looper.getMainLooper())
  private val waiting = mutableListOf<(Boolean) -> Unit>()
  private val readyTimeout = Runnable { answer(false) }

  /** True from [start] until [stop]: a wallet request is in flight. */
  private var wanted = false

  /** The live service, from its onCreate to its onDestroy. */
  private var service: WalletKeepAliveService? = null

  /**
   * Puts the service in the foreground, or keeps it there. [onResult] hears true once it runs in the foreground, false
   * when Android refused it or it took longer than [READY_TIMEOUT_MS].
   *
   * A service that already runs is started again too: it then calls startForeground() once more, which restarts the
   * Android 14+ shortService time limit while MintLens is still on screen (and the older-Android limit with it), so a
   * chain of requests (authorize, then sign) never runs into the limit halfway.
   */
  fun start(context: Context, onResult: (Boolean) -> Unit) {
    main.post {
      wanted = true
      waiting += onResult
      try {
        // A service that is stopping is not reused: Android creates a fresh one once the old one is gone.
        ContextCompat.startForegroundService(context, Intent(context, WalletKeepAliveService::class.java))
        main.removeCallbacks(readyTimeout)
        main.postDelayed(readyTimeout, READY_TIMEOUT_MS)
      } catch (error: RuntimeException) {
        // Android 12+ refuses a foreground service started from the background (ForegroundServiceStartNotAllowedException),
        // Android 8-11 a background service (IllegalStateException). The wallet request goes ahead without the keepalive.
        Log.w(TAG, "Could not start the wallet keepalive", error)
        answer(false)
      }
    }
  }

  /** Takes the service out of the foreground and stops it. Safe to call at any time, any number of times. */
  fun stop() {
    main.post {
      wanted = false
      answer(false)
      // A service still on its way to the foreground stops as soon as it gets there: see [onStarted].
      service?.takeIf { it.inForeground }?.finish()
    }
  }

  fun attach(instance: WalletKeepAliveService) {
    service = instance
  }

  fun detach(instance: WalletKeepAliveService) {
    if (service === instance) service = null
  }

  /** The service called startForeground(): [running] says whether Android accepted it. */
  fun onStarted(instance: WalletKeepAliveService, running: Boolean) {
    answer(running)
    // The request it was started for ended first. startForeground() still had to be called: a service started with
    // startForegroundService() that stops without it crashes the app.
    if (running && !wanted) instance.finish()
  }

  private fun answer(running: Boolean) {
    main.removeCallbacks(readyTimeout)
    if (waiting.isEmpty()) return
    val callbacks = waiting.toList()
    waiting.clear()
    callbacks.forEach { it(running) }
  }

  // ── Freeze watch ──────────────────────────────────────────────────────────────────────────────────────────────
  //
  // Tells a real freeze apart from the user backing out of the wallet. A thread of its own ticks every
  // [WATCH_TICK_MS] and records the longest time between two ticks. In a running process (in the foreground or not)
  // that stays near the tick; a frozen process runs no thread at all, so the first tick after it thaws sees the whole
  // freeze. JavaScript timers cannot do this: React Native pauses them whenever another app covers MintLens.
  // Watch fields are touched on the watch thread only.

  private const val WATCH_TICK_MS = 500L

  private val watchHandler: Handler by lazy { Handler(HandlerThread("wallet-freeze-watch").apply { start() }.looper) }
  private val nextWatch = AtomicInteger(1)
  private val watches = HashMap<Int, Long>()
  private var lastTick = 0L
  private val tick = object : Runnable {
    override fun run() {
      record()
      watchHandler.postDelayed(this, WATCH_TICK_MS)
    }
  }

  private fun record() {
    val now = SystemClock.uptimeMillis()
    val gap = now - lastTick
    lastTick = now
    for (key in watches.keys) watches[key] = maxOf(watches.getValue(key), gap)
  }

  /** Starts a watch for one wallet request; [endWatch] with the returned token reads it. */
  fun beginWatch(): Int {
    val token = nextWatch.getAndIncrement()
    watchHandler.post {
      if (watches.isEmpty()) {
        lastTick = SystemClock.uptimeMillis()
        watchHandler.postDelayed(tick, WATCH_TICK_MS)
      }
      watches[token] = 0L
    }
    return token
  }

  /** The longest stall in milliseconds since [beginWatch], up to now; -1 for an unknown token. Ends the watch. */
  fun endWatch(token: Int, onResult: (Long) -> Unit) {
    watchHandler.post {
      if (watches.containsKey(token)) record()
      val gap = watches.remove(token) ?: -1L
      if (watches.isEmpty()) watchHandler.removeCallbacks(tick)
      onResult(gap)
    }
  }
}
