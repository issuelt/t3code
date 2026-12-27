package com.t3tools.nitrotrial

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.Intent
import android.os.Bundle

/** The launcher's widget settings: opens the app's Usage widget page on this widget. */
class UsageWidgetConfigureActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val widgetId = intent.getIntExtra(
      AppWidgetManager.EXTRA_APPWIDGET_ID,
      AppWidgetManager.INVALID_APPWIDGET_ID,
    )
    if (widgetId != AppWidgetManager.INVALID_APPWIDGET_ID) {
      // Before Android 12 the host skips the first onUpdate for a configured widget.
      SubscriptionUsageWidgetProvider.update(this, AppWidgetManager.getInstance(this), widgetId)
      setResult(RESULT_OK, Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId))
      startActivity(
        SubscriptionUsageWidgetProvider.openIntent(this, SubscriptionUsageWidgetProvider.settingsUrl(widgetId))
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
      )
    }
    finish()
  }
}
