package com.margelo.nitro.app.t3markdown

import android.os.Handler
import android.os.Looper
import android.view.View
import androidx.recyclerview.widget.RecyclerView
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import java.lang.ref.WeakReference

/** The list around the reply read aloud. Everything here runs on the main thread. */
internal object ReadAloudScroller {
  var onLine: ((top: Int, height: Int, viewTop: Int, viewHeight: Int, offset: Int) -> Unit)? = null
  var onScroll: ((offset: Int, byUser: Boolean) -> Unit)? = null

  private var watched: WeakReference<RecyclerView>? = null
  private var offset = 0

  private val scrollListener = object : RecyclerView.OnScrollListener() {
    override fun onScrolled(recyclerView: RecyclerView, dx: Int, dy: Int) {
      offset += dy
      onScroll?.invoke(offset, recyclerView.scrollState == RecyclerView.SCROLL_STATE_DRAGGING)
    }
  }

  /** The word read is in `view`, on the line at `top`. */
  fun lineRead(view: View, top: Int, height: Int) {
    val listener = onLine ?: return
    val list = generateSequence(view.parent) { it.parent }.firstNotNullOfOrNull { it as? RecyclerView } ?: return
    watch(list)
    val place = IntArray(2)
    view.getLocationInWindow(place)
    val lineTop = place[1] + top
    list.getLocationInWindow(place)
    listener(
      lineTop,
      height,
      place[1] + list.paddingTop,
      list.height - list.paddingTop - list.paddingBottom,
      offset,
    )
  }

  fun scrollBy(delta: Int) {
    watched?.get()?.smoothScrollBy(0, delta)
  }

  fun stop() {
    watched?.get()?.removeOnScrollListener(scrollListener)
    watched = null
  }

  private fun watch(list: RecyclerView) {
    if (watched?.get() === list) return
    stop()
    watched = WeakReference(list)
    list.addOnScrollListener(scrollListener)
  }
}

class HybridReadAloudFeed : HybridReadAloudFeedSpec() {
  private val main = Handler(Looper.getMainLooper())
  private val density = android.content.res.Resources.getSystem().displayMetrics.density

  private fun onMain(action: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) action() else main.post(action)
  }

  private fun dp(px: Int): Double = (px / density).toDouble()

  override fun setOnLine(
    listener: Callback<(top: Double, height: Double, viewTop: Double, viewHeight: Double, offset: Double) -> Unit>?,
  ) = onMain {
    ReadAloudScroller.onLine = listener?.let { callback ->
      { top, height, viewTop, viewHeight, offset ->
        callback.callAndForget(dp(top), dp(height), dp(viewTop), dp(viewHeight), dp(offset))
      }
    }
    if (listener == null) ReadAloudScroller.stop()
  }

  override fun setOnScroll(listener: Callback<(offset: Double, byUser: Boolean) -> Unit>?) = onMain {
    ReadAloudScroller.onScroll = listener?.let { callback ->
      { offset, byUser -> callback.callAndForget(dp(offset), byUser) }
    }
  }

  override fun scrollBy(delta: Double) = onMain { ReadAloudScroller.scrollBy((delta * density).toInt()) }

  companion object : HybridReadAloudFeedSpec.Companion {
    override fun constructor() = HybridReadAloudFeed()
  }
}
