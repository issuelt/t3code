package com.margelo.nitro.app.t3platform

import com.margelo.nitro.core.Promise
import com.margelo.nitro.renderer.AndroidHost
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class HybridT3ForkUpdates : HybridT3ForkUpdatesSpec() {
  override fun check(): Promise<String?> {
    val context = AndroidHost.context.applicationContext
    return Promise.async { withContext(Dispatchers.IO) { ForkUpdates.check(context) } }
  }

  override fun runningVersion(): String? = ForkUpdates.runningVersion()

  override fun confirmStart() = ForkUpdates.confirmStart(AndroidHost.context.applicationContext)

  override fun restart() = ForkUpdates.restart(AndroidHost.context.applicationContext)

  companion object : HybridT3ForkUpdatesSpec.Companion {
    override fun constructor() = HybridT3ForkUpdates()
  }
}
