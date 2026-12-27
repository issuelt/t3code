package com.margelo.nitro.app.t3voice

import android.app.Activity
import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.margelo.nitroui.runtime.NitroActivity

/**
 * What the phone shows while a reply is read: a media session for the lock screen and headphones
 * and, for reading on in the background, a media notification whose service keeps the app running.
 * It covers a whole reply, whose parts are played one after another. Main thread only.
 */
internal class ReadAloudSession(
  private val onAction: (String) -> Unit,
  private val onHostGone: () -> Unit,
) {
  private val main = Handler(Looper.getMainLooper())
  private var context: Context? = null
  private var text: SpeechSessionText? = null
  private var media: MediaSession? = null
  private var background = false
  private var isPaused = false
  private var isPlaying = false
  private var positionMs = 0L
  private var rate = 1f
  private var wakeLock: PowerManager.WakeLock? = null
  private val stopAfterPause = Runnable { onAction("stop") }

  val isOpen get() = context != null

  private val unplugged = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = onAction("pause")
  }

  // JavaScript ends with an activity that is not just being recreated.
  private val activities = object : Application.ActivityLifecycleCallbacks {
    override fun onActivityDestroyed(activity: Activity) {
      if (activity is NitroActivity && !activity.isChangingConfigurations) onHostGone()
    }
    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
    override fun onActivityStarted(activity: Activity) = Unit
    override fun onActivityResumed(activity: Activity) = Unit
    override fun onActivityPaused(activity: Activity) = Unit
    override fun onActivityStopped(activity: Activity) = Unit
    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
  }

  fun start(context: Context, text: SpeechSessionText, background: Boolean) {
    if (this.context == null) {
      this.context = context
      ContextCompat.registerReceiver(
        context,
        unplugged,
        IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
        ContextCompat.RECEIVER_NOT_EXPORTED,
      )
      (context as? Application)?.registerActivityLifecycleCallbacks(activities)
      isPaused = false
    }
    this.text = text
    this.background = background
    if (media == null) {
      media = MediaSession(context, "t3-read-aloud").apply {
        setCallback(object : MediaSession.Callback() {
          override fun onPlay() = play()
          override fun onPause() = onAction("pause")
          override fun onStop() = onAction("stop")
          override fun onCustomAction(action: String, extras: Bundle?) = onAction(action)
        })
        setMetadata(
          MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, text.title)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, text.text)
            .build(),
        )
        isActive = true
      }
      showState()
    }
    if (!isPaused && ReadAloudService.running == null) enterForeground()
  }

  /** Reading from a tap in the app or on its notification, which both allow the service to start. */
  private fun enterForeground() {
    val context = context ?: return
    val text = text ?: return
    if (!background) return
    ReadAloudService.onAction = onAction
    ReadAloudService.onHostGone = onHostGone
    ReadAloudService.notification = notification(context, text)
    ReadAloudService.isPaused = isPaused
    runCatching { context.startService(Intent(context, ReadAloudService::class.java)) }
  }

  /** Android 15 refuses the audio to an app off screen, so the service comes to the foreground first. */
  private fun play() {
    val context = context ?: return
    val service = Intent(context, ReadAloudService::class.java).setAction("play")
    val asked = ReadAloudService.notification != null && runCatching { context.startService(service) }.getOrNull() != null
    if (!asked) onAction("play")
  }

  /** The audio was refused, so a reading that stays paused gives the foreground back. */
  fun refused() {
    if (isPaused) ReadAloudService.running?.leaveForeground()
  }

  fun setPaused(paused: Boolean) {
    val context = context ?: return
    val text = text ?: return
    if (paused == isPaused) return
    isPaused = paused
    ReadAloudService.isPaused = paused
    showState()
    main.removeCallbacks(stopAfterPause)
    if (!paused) {
      enterForeground()
      return
    }
    // A forgotten reading must not hold the phone's audio and the app for good.
    main.postDelayed(stopAfterPause, PAUSE_LIMIT_MS)
    if (ReadAloudService.notification == null) return
    val next = notification(context, text)
    ReadAloudService.notification = next
    // Android lets the user swipe a media notification away only once no service holds it.
    ReadAloudService.running?.leaveForeground()
    context.getSystemService(NotificationManager::class.java)?.notify(ReadAloudService.NOTIFICATION_ID, next)
  }

  fun playing(playing: Boolean, positionMs: Long, rate: Float) {
    isPlaying = playing
    this.positionMs = positionMs
    this.rate = rate
    showState()
  }

  private fun showState() {
    stayAwake(context != null && !isPlaying && !isPaused)
    media?.setPlaybackState(
      PlaybackState.Builder()
        .setActions(
          PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or
            PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_STOP,
        )
        .setState(
          when {
            isPlaying -> PlaybackState.STATE_PLAYING
            isPaused -> PlaybackState.STATE_PAUSED
            else -> PlaybackState.STATE_BUFFERING
          },
          positionMs,
          if (isPlaying) rate else 0f,
        )
        // Since Android 13 the media controls take their buttons from here, not the notification.
        .apply { text?.let { addCustomAction("stop", it.stop, android.R.drawable.ic_menu_close_clear_cancel) } }
        .build(),
    )
  }

  /** Playing audio keeps the phone awake; waiting for the next part with the screen off does not. */
  private fun stayAwake(awake: Boolean) {
    val lock = wakeLock ?: context?.getSystemService(PowerManager::class.java)
      ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "t3:read-aloud")
      ?.apply { setReferenceCounted(false) }
      ?.also { wakeLock = it }
    if (awake) lock?.acquire(WAIT_LIMIT_MS) else if (lock?.isHeld == true) lock.release()
  }

  fun end() {
    val context = context ?: return
    main.removeCallbacks(stopAfterPause)
    stayAwake(false)
    this.context = null
    text = null
    isPlaying = false
    isPaused = false
    context.unregisterReceiver(unplugged)
    (context as? Application)?.unregisterActivityLifecycleCallbacks(activities)
    ReadAloudService.notification = null
    ReadAloudService.onAction = null
    ReadAloudService.onHostGone = null
    context.stopService(Intent(context, ReadAloudService::class.java))
    // A paused reading's notification no longer belongs to the service.
    context.getSystemService(NotificationManager::class.java)?.cancel(ReadAloudService.NOTIFICATION_ID)
    media?.release()
    media = null
  }

  private fun notification(context: Context, text: SpeechSessionText): Notification {
    val manager = context.getSystemService(NotificationManager::class.java)
    manager?.createNotificationChannel(
      NotificationChannel(ReadAloudService.CHANNEL_ID, text.text, NotificationManager.IMPORTANCE_LOW),
    )
    fun request(action: String) = PendingIntent.getService(
      context,
      action.hashCode(),
      Intent(context, ReadAloudService::class.java).setAction(action),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    fun button(icon: Int, label: String, action: String) =
      Notification.Action.Builder(Icon.createWithResource("android", icon), label, request(action)).build()
    val open = context.packageManager.getLaunchIntentForPackage(context.packageName)?.let {
      PendingIntent.getActivity(context, 0, it, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }
    return Notification.Builder(context, ReadAloudService.CHANNEL_ID)
      .setSmallIcon(context.applicationInfo.icon)
      .setContentTitle(text.title)
      .setContentText(text.text)
      .setContentIntent(open)
      .setDeleteIntent(request("stop"))
      .setOngoing(!isPaused)
      .addAction(
        if (isPaused) button(android.R.drawable.ic_media_play, text.play, "play")
        else button(android.R.drawable.ic_media_pause, text.pause, "pause"),
      )
      .addAction(button(android.R.drawable.ic_menu_close_clear_cancel, text.stop, "stop"))
      .setStyle(Notification.MediaStyle().setMediaSession(media?.sessionToken).setShowActionsInCompactView(0, 1))
      .build()
  }

  private companion object {
    const val PAUSE_LIMIT_MS = 10 * 60_000L
    const val WAIT_LIMIT_MS = 60_000L
  }
}

/** Keeps the app running, and allowed to play, while it reads a reply off screen. */
class ReadAloudService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    running = this
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val shown = notification
    if (shown == null) {
      // A button of a notification that outlived its reading, such as after the app was killed.
      getSystemService(NotificationManager::class.java)?.cancel(NOTIFICATION_ID)
      stopSelf()
      return START_NOT_STICKY
    }
    val action = intent?.action
    if (action == "play" || (action == null && !isPaused)) {
      runCatching {
        ServiceCompat.startForeground(
          this,
          NOTIFICATION_ID,
          shown,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
        )
      }
    }
    if (action != null) onAction?.invoke(action)
    return START_NOT_STICKY
  }

  fun leaveForeground() = ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH)

  override fun onTaskRemoved(rootIntent: Intent?) {
    onHostGone?.invoke()
    stopSelf()
  }

  override fun onDestroy() {
    if (running === this) running = null
    super.onDestroy()
  }

  internal companion object {
    const val CHANNEL_ID = "t3_read_aloud"
    const val NOTIFICATION_ID = 0x7EAD
    var running: ReadAloudService? = null
    var notification: Notification? = null
    var isPaused = false
    var onAction: ((String) -> Unit)? = null
    var onHostGone: (() -> Unit)? = null
  }
}
