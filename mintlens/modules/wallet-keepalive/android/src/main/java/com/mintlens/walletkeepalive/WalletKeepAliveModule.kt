package com.mintlens.walletkeepalive

import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** Starts and stops [WalletKeepAliveService] around Mobile Wallet Adapter requests. See modules/wallet-keepalive/index.ts. */
class WalletKeepAliveModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("WalletKeepAlive")

    // Resolves true once the service runs in the foreground, false when Android refused it or it was too slow.
    // Called while MintLens is still on screen, right before the wallet opens: Android 12+ refuses later starts.
    AsyncFunction("start") { promise: Promise ->
      val context = appContext.reactContext?.applicationContext
      if (context == null) {
        promise.resolve(false)
      } else {
        KeepAlive.start(context) { running -> promise.resolve(running) }
      }
    }

    AsyncFunction("stop") {
      KeepAlive.stop()
    }

    // The freeze watch: begin when a wallet request opens, end when it settles. The end resolves the longest stall in
    // milliseconds (a frozen process stalls for as long as it is frozen), or -1 for an unknown token.
    AsyncFunction("beginWatch") {
      KeepAlive.beginWatch()
    }

    AsyncFunction("endWatch") { token: Int, promise: Promise ->
      KeepAlive.endWatch(token) { gap -> promise.resolve(gap.toDouble()) }
    }

    // A reload or a torn-down React instance ends the requests it had open: never leave the service behind.
    OnDestroy {
      KeepAlive.stop()
    }
  }
}
