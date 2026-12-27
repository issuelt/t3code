package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.view.View
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridLevelMeterView
private constructor(
  private val meter: LevelMeterCanvasView,
  override val nativeState: ViewState,
) : HybridLevelMeterViewSpec(), NativeView, ViewOperations by nativeState {
  override var color: String = ""
    set(value) {
      field = value
      meter.setBarColor(parseCssColor(value) ?: Color.GRAY)
    }

  override fun push(level: Double) = meter.push(level.toFloat())

  override fun clear() = meter.clear()

  init {
    nativeState.bind(this)
  }

  companion object : HybridLevelMeterViewSpec.Companion {
    override fun constructor(): HybridLevelMeterView {
      val meter = LevelMeterCanvasView(AndroidHost.context)
      return HybridLevelMeterView(meter, ViewState(meter))
    }
  }
}

private class LevelMeterCanvasView(context: Context) : View(context) {
  private val density = resources.displayMetrics.density
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val levels = FloatArray(BARS)
  private var barColor = Color.GRAY

  init {
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
  }

  fun setBarColor(color: Int) {
    if (barColor == color) return
    barColor = color
    invalidate()
  }

  fun push(level: Float) {
    levels.copyInto(levels, 0, 1)
    levels[BARS - 1] = level.coerceIn(0f, 1f)
    invalidate()
  }

  fun clear() {
    levels.fill(0f)
    invalidate()
  }

  override fun onDraw(canvas: Canvas) {
    val bar = BAR_WIDTH_DP * density
    for ((index, level) in levels.withIndex()) {
      val left = index * (BAR_WIDTH_DP + BAR_GAP_DP) * density
      val half = maxOf(REST_HEIGHT_DP, level * BAR_HEIGHT_DP) * density / 2
      paint.color = barColor
      paint.alpha = (Color.alpha(barColor) * (0.3f + level * 0.55f)).toInt()
      canvas.drawRoundRect(left, height / 2f - half, left + bar, height / 2f + half, bar / 2, bar / 2, paint)
    }
  }

  private companion object {
    const val BARS = 24
    const val BAR_WIDTH_DP = 2f
    const val BAR_GAP_DP = 2f
    const val BAR_HEIGHT_DP = 16f
    const val REST_HEIGHT_DP = 3f
  }
}
