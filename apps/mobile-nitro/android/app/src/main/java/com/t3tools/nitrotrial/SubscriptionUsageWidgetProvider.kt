package com.t3tools.nitrotrial

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.util.TypedValue
import android.view.View
import android.widget.RemoteViews
import android.widget.RemoteViewsService
import org.json.JSONArray
import org.json.JSONObject
import java.text.DateFormat
import java.util.Date

/** Draws each placed usage widget from its own settings, or the default ones. */
class SubscriptionUsageWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
    for (widgetId in appWidgetIds) update(context, appWidgetManager, widgetId)
  }

  companion object {
    fun update(context: Context, manager: AppWidgetManager, widgetId: Int) {
      val usage = UsageWidgetState.read(context, widgetId)
      val views = RemoteViews(context.packageName, R.layout.widget_subscription_usage)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        views.setColorStateList(R.id.widget_root, "setBackgroundTintList", ColorStateList.valueOf(usage.background))
      } else {
        views.setInt(R.id.widget_root, "setBackgroundColor", usage.background)
      }
      val padding = TypedValue.applyDimension(
        TypedValue.COMPLEX_UNIT_DIP, if (usage.compact) 10f else 14f, context.resources.displayMetrics,
      ).toInt()
      views.setViewPadding(R.id.widget_root, padding, padding, padding, padding)

      val rows = Intent(context, SubscriptionUsageRowsService::class.java)
        .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId)
      // Extras don't tell two intents apart, so without this every widget would share one list.
      rows.data = Uri.parse(rows.toUri(Intent.URI_INTENT_SCHEME))
      views.setRemoteAdapter(R.id.widget_rows, rows)
      views.setEmptyView(R.id.widget_rows, R.id.widget_empty)
      usage.emptyMessage?.let { views.setTextViewText(R.id.widget_empty, it) }
      views.setTextColor(R.id.widget_empty, usage.secondary)

      val footer = usage.footer()
      views.setViewVisibility(R.id.widget_footer, if (footer == null) View.GONE else View.VISIBLE)
      views.setTextViewText(R.id.widget_footer, footer.orEmpty())
      views.setTextColor(R.id.widget_footer, usage.secondary)

      val limits = open(context, widgetId, usage.url)
      views.setOnClickPendingIntent(R.id.widget_root, limits)
      views.setPendingIntentTemplate(R.id.widget_rows, limits)
      views.setOnClickPendingIntent(R.id.widget_empty, open(context, widgetId, settingsUrl(widgetId)))
      manager.updateAppWidget(widgetId, views)
      manager.notifyAppWidgetViewDataChanged(widgetId, R.id.widget_rows)
    }

    fun settingsUrl(widgetId: Int) = "t3nitro://settings/usage-widget?widgetId=$widgetId"

    fun openIntent(context: Context, url: String): Intent =
      Intent(Intent.ACTION_VIEW, Uri.parse(url), context, MainActivity::class.java)
        .setFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)

    private fun open(context: Context, widgetId: Int, url: String) = PendingIntent.getActivity(
      context, widgetId, openIntent(context, url), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }
}

/** One widget's part of the snapshot the app published, with the colors its theme picks. */
internal class UsageWidgetState private constructor(
  private val snapshot: JSONObject,
  private val entry: JSONObject,
  night: Boolean,
) {
  private val configuration = entry.optJSONObject("configuration") ?: JSONObject()
  private val dark = when (configuration.optString("theme")) {
    "light" -> false
    "dark" -> true
    else -> night
  }
  private val palette = snapshot.optJSONObject("theme")?.optJSONObject(if (dark) "dark" else "light")
  val background = color("background", if (dark) "#1C1C1E" else "#FFFFFF")
  val foreground = color("foreground", if (dark) "#FFFFFF" else "#111827")
  val secondary = color("secondary", if (dark) "#AEAEB2" else "#6B7280")
  val danger = color("danger", if (dark) "#FCA5A5" else "#DC2626")
  val accent = color("accent", if (dark) "#E6E6E6" else "#3C3C43")
  val compact = configuration.optString("density") == "compact"
  val url = snapshot.optString("url").ifBlank { "t3nitro://settings/usage?tab=limits" }
  val emptyMessage = entry.optString("emptyMessage").ifBlank { null }
  private val used = configuration.optString("percentage") == "used"
  private val showBars = configuration.optBoolean("showBars", true)
  private val showResetTimes = configuration.optBoolean("showResetTimes", true)

  fun footer(): String? {
    val checkedAt = entry.optLong("checkedAt")
    if (checkedAt <= 0L || !configuration.optBoolean("showUpdatedAt", true)) return null
    val time = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(checkedAt))
    return (snapshot.optJSONObject("text")?.optString("asOf")?.ifBlank { null } ?: "As of {time}")
      .replace("{time}", time)
  }

  /** `name` and `detail` head an account's first row; the rest is one quota, or none. */
  class Row(
    val name: String?,
    val detail: String?,
    val label: String?,
    val percent: Int?,
    val low: Boolean,
    val reset: String?,
  )

  fun rows(now: Long): List<Row> {
    val rows = ArrayList<Row>()
    val groups = entry.optJSONArray("groups") ?: JSONArray()
    for (index in 0 until groups.length()) {
      val group = groups.optJSONObject(index) ?: continue
      val windows = group.optJSONArray("windows") ?: JSONArray()
      val name = group.optString("name")
      val detail = group.optString("detail").ifBlank { null }
      if (windows.length() == 0) rows.add(Row(name, detail, null, null, false, null))
      for (at in 0 until windows.length()) {
        val window = windows.optJSONObject(at) ?: continue
        val first = at == 0
        rows.add(quota(window, if (first) name else null, if (first) detail else null, now))
      }
    }
    return rows
  }

  private fun quota(window: JSONObject, name: String?, detail: String?, now: Long): Row {
    val label = window.optString("label")
    // A reading that is too old, or whose quota has reset since, says so instead of a number.
    if (now >= window.optLong("expiresAt")) {
      val refresh = snapshot.optJSONObject("text")?.optString("refresh")?.ifBlank { null } ?: "Open T3 to refresh"
      return Row(name, detail, "$label · $refresh", null, false, null)
    }
    val remaining = window.optInt("remaining").coerceIn(0, 100)
    val percent = if (used) 100 - remaining else remaining
    return Row(
      name,
      detail,
      "$label · ${text(if (used) "used" else "left", "{percent}% left").replace("{percent}", "$percent")}",
      if (showBars) percent else null,
      remaining <= 10,
      if (showResetTimes) reset(window, now) else null,
    )
  }

  private fun reset(window: JSONObject, now: Long): String {
    val next = window.optString("reset")
    val resetsAt = window.optLong("resetsAt")
    val display = window.optString("resetDisplay")
    if (resetsAt <= 0L || display == "reset") return next
    val minutes = ((resetsAt - now + 59_999) / 60_000).coerceAtLeast(1)
    val days = minutes / 1440
    val hours = minutes % 1440 / 60
    val time = if (days > 0) "${days}d ${hours}h" else if (hours > 0) "${hours}h ${minutes % 60}m" else "${minutes}m"
    return if (display == "both") {
      "$next · ${text("timeLeft", "{time} left").replace("{time}", time)}"
    } else {
      text("resetIn", "Reset in {time}").replace("{time}", time)
    }
  }

  private fun text(key: String, fallback: String) =
    snapshot.optJSONObject("androidText")?.optString(key)?.ifBlank { null } ?: fallback

  private fun color(key: String, fallback: String): Int =
    runCatching { Color.parseColor(palette?.optString(key)) }.getOrElse { Color.parseColor(fallback) }

  companion object {
    fun read(context: Context, widgetId: Int): UsageWidgetState {
      val raw = context.getSharedPreferences("t3-widgets", Context.MODE_PRIVATE).getString("SubscriptionUsage", null)
      val snapshot = raw?.let { runCatching { JSONObject(it) }.getOrNull() } ?: JSONObject()
      val android = snapshot.optJSONObject("android")
      val entry = android?.optJSONObject("widgets")?.optJSONObject("$widgetId")
        ?: android?.optJSONObject("defaults") ?: JSONObject()
      val night = (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES
      return UsageWidgetState(snapshot, entry, night)
    }
  }
}

/** The widget's scrolling list of accounts and quotas. */
class SubscriptionUsageRowsService : RemoteViewsService() {
  override fun onGetViewFactory(intent: Intent): RemoteViewsFactory =
    Rows(applicationContext, intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, 0))

  private class Rows(private val context: Context, private val widgetId: Int) : RemoteViewsFactory {
    private var usage = UsageWidgetState.read(context, widgetId)
    private var rows = emptyList<UsageWidgetState.Row>()

    override fun onCreate() = Unit

    override fun onDataSetChanged() {
      usage = UsageWidgetState.read(context, widgetId)
      rows = usage.rows(System.currentTimeMillis())
    }

    override fun onDestroy() = Unit

    override fun getCount() = rows.size

    override fun getViewAt(position: Int): RemoteViews {
      val views = RemoteViews(context.packageName, R.layout.widget_subscription_usage_row)
      // The host can ask for a row that a refresh just took away.
      val row = rows.getOrNull(position) ?: return views
      fun line(id: Int, text: String?, color: Int, size: Float) {
        views.setViewVisibility(id, if (text == null) View.GONE else View.VISIBLE)
        views.setTextViewText(id, text.orEmpty())
        views.setTextColor(id, color)
        views.setTextViewTextSize(id, TypedValue.COMPLEX_UNIT_SP, size)
      }
      line(R.id.row_name, row.name, usage.foreground, if (usage.compact) 12f else 14f)
      line(R.id.row_detail, row.detail, usage.secondary, 10f)
      line(R.id.row_label, row.label, if (row.low) usage.danger else usage.foreground, if (usage.compact) 10f else 12f)
      line(R.id.row_reset, row.reset, usage.secondary, 10f)
      views.setViewVisibility(R.id.row_progress, if (row.percent == null) View.GONE else View.VISIBLE)
      views.setProgressBar(R.id.row_progress, 100, row.percent ?: 0, false)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val tint = ColorStateList.valueOf(if (row.low) usage.danger else usage.accent)
        views.setColorStateList(R.id.row_progress, "setProgressTintList", tint)
      }
      val density = context.resources.displayMetrics.density
      val above = if (row.name != null && position > 0) (if (usage.compact) 6 else 10) * density else 0f
      views.setViewPadding(R.id.row_root, 0, above.toInt(), 0, 0)
      views.setOnClickFillInIntent(R.id.row_root, Intent())
      return views
    }

    override fun getLoadingView(): RemoteViews? = null

    override fun getViewTypeCount() = 1

    override fun getItemId(position: Int) = position.toLong()

    override fun hasStableIds() = false
  }
}
