package com.margelo.nitro.app.t3voice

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
import android.os.IBinder
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * What the phone shows while a reply is read: a media session for the lock screen and headphones
 * and, for reading on in the background, a media notification whose service keeps the app running.
 */
internal class ReadAloudSession(private val onAction: (String) -> Unit) {
  private var context: Context? = null
  private var text: SpeechSessionText? = null
  private var media: MediaSession? = null
  private var isPlaying = false

  private val unplugged = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = onAction("pause")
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
    }
    this.text = text
    if (media == null) {
      media = MediaSession(context, "t3-read-aloud").apply {
        setCallback(object : MediaSession.Callback() {
          override fun onPlay() = onAction("play")
          override fun onPause() = onAction("pause")
          override fun onStop() = onAction("stop")
        })
        setMetadata(
          MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, text.title)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, text.text)
            .build(),
        )
        isActive = true
      }
      playing(isPlaying, 0L, 1f)
    }
    if (!background || ReadAloudService.notification != null) return
    ReadAloudService.onAction = onAction
    ReadAloudService.notification = notification(context, text)
    // Reading starts from a tap in the app, so a plain start is allowed and has no deadline.
    runCatching { context.startService(Intent(context, ReadAloudService::class.java)) }
  }

  fun playing(playing: Boolean, positionMs: Long, rate: Float) {
    val changed = playing != isPlaying
    isPlaying = playing
    val media = media ?: return
    media.setPlaybackState(
      PlaybackState.Builder()
        .setActions(
          PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or
            PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_STOP,
        )
        .setState(
          if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
          positionMs,
          if (playing) rate else 0f,
        )
        .build(),
    )
    val context = context ?: return
    val text = text ?: return
    if (!changed || ReadAloudService.notification == null) return
    val next = notification(context, text)
    ReadAloudService.notification = next
    context.getSystemService(NotificationManager::class.java)?.notify(ReadAloudService.NOTIFICATION_ID, next)
  }

  fun end() {
    val context = context ?: return
    this.context = null
    text = null
    isPlaying = false
    context.unregisterReceiver(unplugged)
    ReadAloudService.notification = null
    ReadAloudService.onAction = null
    context.stopService(Intent(context, ReadAloudService::class.java))
    // An update can land after the service took its notification away.
    context.getSystemService(NotificationManager::class.java)?.cancel(ReadAloudService.NOTIFICATION_ID)
    media?.release()
    media = null
  }

  private fun notification(context: Context, text: SpeechSessionText): Notification {
    val manager = context.getSystemService(NotificationManager::class.java)
    manager?.createNotificationChannel(
      NotificationChannel(ReadAloudService.CHANNEL_ID, text.text, NotificationManager.IMPORTANCE_LOW),
    )
    fun action(icon: Int, label: String, action: String) = Notification.Action.Builder(
      Icon.createWithResource("android", icon),
      label,
      PendingIntent.getService(
        context,
        action.hashCode(),
        Intent(context, ReadAloudService::class.java).setAction(action),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      ),
    ).build()
    val open = context.packageManager.getLaunchIntentForPackage(context.packageName)?.let {
      PendingIntent.getActivity(context, 0, it, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }
    return Notification.Builder(context, ReadAloudService.CHANNEL_ID)
      .setSmallIcon(context.applicationInfo.icon)
      .setContentTitle(text.title)
      .setContentText(text.text)
      .setContentIntent(open)
      .setOngoing(isPlaying)
      .addAction(
        if (isPlaying) action(android.R.drawable.ic_media_pause, text.pause, "pause")
        else action(android.R.drawable.ic_media_play, text.play, "play"),
      )
      .addAction(action(android.R.drawable.ic_menu_close_clear_cancel, text.stop, "stop"))
      .setStyle(Notification.MediaStyle().setMediaSession(media?.sessionToken).setShowActionsInCompactView(0, 1))
      .build()
  }
}

/** Keeps the app running, and allowed to play, while it reads a reply off screen. */
class ReadAloudService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val shown = notification
    if (shown == null) {
      stopSelf()
      return START_NOT_STICKY
    }
    runCatching {
      ServiceCompat.startForeground(
        this,
        NOTIFICATION_ID,
        shown,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
      )
    }
    intent?.action?.let { onAction?.invoke(it) }
    return START_NOT_STICKY
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    onAction?.invoke("stop")
    stopSelf()
  }

  internal companion object {
    const val CHANNEL_ID = "t3_read_aloud"
    const val NOTIFICATION_ID = 0x7EAD
    var notification: Notification? = null
    var onAction: ((String) -> Unit)? = null
  }
}
