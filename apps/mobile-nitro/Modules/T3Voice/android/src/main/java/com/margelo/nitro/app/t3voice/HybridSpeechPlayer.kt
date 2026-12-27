package com.margelo.nitro.app.t3voice

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import java.util.Locale
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine

class HybridSpeechPlayer : HybridSpeechPlayerSpec() {
  private val main = Handler(Looper.getMainLooper())
  // Kept, because the host has no context left once its activity is destroyed.
  private val context: Context by lazy { AndroidHost.context.applicationContext }

  private var onSpeech: Callback<(id: String, event: String, charIndex: Double) -> Unit>? = null
  private var onStatus: Callback<(status: SpeechPlayerStatus) -> Unit>? = null
  private var onSessionAction: Callback<(action: String) -> Unit>? = null

  private fun onMain(action: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) action() else main.post(action)
  }

  // The phone's own voices.

  private var engine: TextToSpeech? = null
  private var engineReady = false
  private val waitingForEngine = ArrayList<(TextToSpeech?) -> Unit>()
  // Counts stops, so text still waiting for the engine to start is not spoken after one.
  private var speechGeneration = 0

  private fun withEngine(action: (TextToSpeech?) -> Unit) = onMain {
    val current = engine
    if (current != null && engineReady) {
      action(current)
      return@onMain
    }
    waitingForEngine.add(action)
    if (current != null) return@onMain
    engine = TextToSpeech(context) { status -> main.post { engineStarted(status == TextToSpeech.SUCCESS) } }
  }

  private fun engineStarted(success: Boolean) {
    val started = engine
    if (success && started != null) {
      engineReady = true
      started.setAudioAttributes(SPEECH_ATTRIBUTES)
      started.setOnUtteranceProgressListener(progress)
    } else {
      // The next request starts it again.
      started?.shutdown()
      engine = null
    }
    val waiting = waitingForEngine.toList()
    waitingForEngine.clear()
    for (action in waiting) action(if (success) started else null)
    // Only listed its voices, or was stopped meanwhile, so it need not stay connected.
    if (!session.isOpen) shutDownEngine()
  }

  private val progress = object : UtteranceProgressListener() {
    override fun onStart(utteranceId: String) = Unit

    override fun onRangeStart(utteranceId: String, start: Int, end: Int, frame: Int) {
      val piece = Piece.parse(utteranceId) ?: return
      emitSpeech(piece.id, "word", piece.offset + start)
    }

    override fun onDone(utteranceId: String) {
      val piece = Piece.parse(utteranceId) ?: return
      if (piece.last) emitSpeech(piece.id, "done", 0)
    }

    @Deprecated("Replaced by onError(String, Int)")
    override fun onError(utteranceId: String) {
      val piece = Piece.parse(utteranceId) ?: return
      emitSpeech(piece.id, "error", 0)
    }

    override fun onError(utteranceId: String, errorCode: Int) {
      val piece = Piece.parse(utteranceId) ?: return
      emitSpeech(piece.id, "error", 0)
    }
  }

  private fun emitSpeech(id: String, event: String, charIndex: Int) = onMain {
    onSpeech?.callAndForget(id, event, charIndex.toDouble())
  }

  override fun systemVoices(): Promise<Array<SystemVoice>> = Promise.async {
    suspendCancellableCoroutine { continuation ->
      withEngine { engine ->
        val voices = runCatching { engine?.voices }.getOrNull().orEmpty()
          .filter { !it.isNetworkConnectionRequired && TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED !in it.features.orEmpty() }
          .sortedWith(compareBy<Voice>({ it.locale.displayName }, { it.name }))
          .map { SystemVoice(id = it.name, name = "${it.locale.displayName} · ${it.name}") }
        if (continuation.isActive) continuation.resume(voices.toTypedArray())
      }
    }
  }

  override fun speak(id: String, text: String, voice: String, language: String, rate: Double) = onMain {
    val generation = speechGeneration
    withEngine { engine ->
      if (generation != speechGeneration) return@withEngine
      if (engine == null) {
        emitSpeech(id, "error", 0)
        return@withEngine
      }
      val chosen = if (voice.isEmpty()) null else runCatching { engine.voices }.getOrNull()?.firstOrNull { it.name == voice }
      when {
        chosen != null -> engine.voice = chosen
        language != "auto" -> engine.language = Locale.forLanguageTag(language)
        else -> runCatching { engine.defaultVoice }.getOrNull()?.let { engine.voice = it }
      }
      engine.setSpeechRate(rate.toFloat())
      val limit = TextToSpeech.getMaxSpeechInputLength() - 1
      var start = 0
      do {
        var end = minOf(text.length, start + limit)
        if (end < text.length) {
          val space = text.lastIndexOf(' ', end)
          if (space > start) end = space
        }
        val piece = Piece(id, start, last = end == text.length)
        if (engine.speak(text.substring(start, end), TextToSpeech.QUEUE_ADD, null, piece.toString()) != TextToSpeech.SUCCESS) {
          emitSpeech(id, "error", 0)
          return@withEngine
        }
        start = end
      } while (start < text.length)
      session.playing(true, 0L, 1f)
    }
  }

  override fun stopSpeaking() = onMain {
    speechGeneration++
    engine?.stop()
    session.playing(false, 0L, 1f)
  }

  private fun shutDownEngine() {
    if (waitingForEngine.isNotEmpty()) return
    engine?.shutdown()
    engine = null
    engineReady = false
  }

  override fun setOnSpeech(listener: Callback<(id: String, event: String, charIndex: Double) -> Unit>?) {
    onSpeech = listener
  }

  // Speech the environment makes.

  private var player: ExoPlayer? = null
  private var finished = false
  private var error = ""

  /** Where the stream was at `at`, so a position can be read from any thread between updates. */
  private class Clock(val seconds: Double, val at: Long, val playing: Boolean, val rate: Float)

  @Volatile private var clock = Clock(0.0, 0L, false, 1f)

  private val ticker = object : Runnable {
    override fun run() {
      emitStatus()
      if (player?.isPlaying == true) main.postDelayed(this, STATUS_INTERVAL_MS)
    }
  }

  private val events = object : Player.Listener {
    override fun onIsPlayingChanged(isPlaying: Boolean) {
      main.removeCallbacks(ticker)
      if (isPlaying) main.postDelayed(ticker, STATUS_INTERVAL_MS)
      emitStatus()
    }

    override fun onPlaybackStateChanged(playbackState: Int) {
      if (playbackState != Player.STATE_ENDED) return
      finished = true
      emitStatus()
    }

    override fun onPlayerError(playbackError: PlaybackException) {
      error = playbackError.errorCodeName
      emitStatus()
    }
  }

  @OptIn(UnstableApi::class)
  private fun openPlayer(): ExoPlayer {
    player?.let { return it }
    val created = ExoPlayer.Builder(context).setWakeMode(C.WAKE_MODE_NETWORK).build()
    // The session holds the audio focus, for the phone's own voices as well.
    created.setAudioAttributes(
      androidx.media3.common.AudioAttributes.Builder()
        .setUsage(C.USAGE_MEDIA)
        .setContentType(C.AUDIO_CONTENT_TYPE_SPEECH)
        .build(),
      false,
    )
    created.addListener(events)
    player = created
    return created
  }

  private fun emitStatus() {
    val current = player
    val playing = current?.isPlaying == true
    val positionMs = current?.currentPosition ?: 0L
    val rate = current?.playbackParameters?.speed ?: 1f
    clock = Clock(positionMs / 1000.0, SystemClock.elapsedRealtime(), playing, rate)
    session.playing(playing, positionMs, rate)
    onStatus?.callAndForget(SpeechPlayerStatus(playing = playing, finished = finished, error = error))
  }

  override fun load(url: String, rate: Double) = onMain {
    val current = openPlayer()
    finished = false
    error = ""
    clock = Clock(0.0, 0L, false, rate.toFloat())
    current.playbackParameters = PlaybackParameters(rate.toFloat())
    current.setMediaItem(MediaItem.fromUri(url))
    current.prepare()
  }

  override fun play() = onMain { player?.play() }

  override fun pause() = onMain { player?.pause() }

  override fun setRate(rate: Double) = onMain {
    player?.playbackParameters = PlaybackParameters(rate.toFloat())
    emitStatus()
  }

  override fun release() = onMain {
    main.removeCallbacks(ticker)
    player?.release()
    player = null
    clock = Clock(0.0, 0L, false, 1f)
    session.playing(false, 0L, 1f)
  }

  override fun position(): Double {
    val now = clock
    if (!now.playing) return now.seconds
    return now.seconds + (SystemClock.elapsedRealtime() - now.at) / 1000.0 * now.rate
  }

  override fun setOnStatus(listener: Callback<(status: SpeechPlayerStatus) -> Unit>?) {
    onStatus = listener
  }

  // The phone's audio and the media notification.

  private val audioManager get() = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
  // JavaScript asks for the focus on its own thread; the phone takes it away on the main thread.
  @Volatile private var hasFocus = false
  private val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
    .setAudioAttributes(SPEECH_ATTRIBUTES)
    .setWillPauseWhenDucked(true)
    .setOnAudioFocusChangeListener(
      { change ->
        // Lost for a phone call as well, so Play asks for it again instead of talking over the call.
        hasFocus = change > 0
        if (!hasFocus) act("pause")
      },
      main,
    )
    .build()

  private val session: ReadAloudSession = ReadAloudSession({ action -> act(action) }, { hostGone() })

  /** Does what the user or the system asked for right here; JavaScript hears of it afterwards. */
  private fun act(action: String): Unit = onMain {
    if (action == "pause") {
      player?.pause()
      speechGeneration++
      engine?.stop()
      session.setPaused(true)
    }
    val listener = onSessionAction
    if (action == "stop") stopEverything()
    listener?.callAndForget(action)
  }

  private fun stopEverything() {
    speechGeneration++
    engine?.stop()
    release()
    endSession()
  }

  /** The app's screen or task is gone and JavaScript with it: nothing may call into it any more. */
  private fun hostGone(): Unit = onMain {
    onSessionAction = null
    onSpeech = null
    onStatus = null
    stopEverything()
  }

  override fun startSession(text: SpeechSessionText, background: Boolean): Boolean {
    if (!hasFocus) {
      hasFocus = audioManager.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
      if (!hasFocus) {
        onMain { session.refused() }
        return false
      }
    }
    onMain { session.start(context, text, background) }
    return true
  }

  override fun setSessionPaused(paused: Boolean) = onMain { session.setPaused(paused) }

  override fun endSession() {
    // At once, so a reading started right after this asks again. Also when the focus was lost: the
    // request still waits to get it back.
    audioManager.abandonAudioFocusRequest(focus)
    hasFocus = false
    onMain {
      session.end()
      shutDownEngine()
    }
  }

  override fun setOnSessionAction(listener: Callback<(action: String) -> Unit>?) {
    onSessionAction = listener
  }

  /** One `speak` to the engine, whose text can be longer than the engine takes at once. */
  private class Piece(val id: String, val offset: Int, val last: Boolean) {
    override fun toString() = "$offset:${if (last) 1 else 0}:$id"

    companion object {
      fun parse(value: String): Piece? {
        val parts = value.split(':', limit = 3)
        if (parts.size != 3) return null
        return Piece(parts[2], parts[0].toIntOrNull() ?: return null, parts[1] == "1")
      }
    }
  }

  companion object : HybridSpeechPlayerSpec.Companion {
    private const val STATUS_INTERVAL_MS = 500L
    private val SPEECH_ATTRIBUTES: AudioAttributes = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_MEDIA)
      .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
      .build()

    private var current: HybridSpeechPlayer? = null

    // JavaScript makes one for its lifetime, so a second one means it was loaded again.
    override fun constructor(): HybridSpeechPlayer {
      current?.hostGone()
      return HybridSpeechPlayer().also { current = it }
    }
  }
}
