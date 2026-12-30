package expo.modules.t3nativecontrols

import android.content.Context
import android.os.Build
import android.view.KeyEvent
import android.view.Window
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

private const val LARGE_SCREEN_MIN_WIDTH_DP = 600
private const val THREAD_JUMP_PREFIX = "thread.jump."

class T3KeyboardCommandsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3KeyboardCommands")

    View(T3KeyboardCommandsView::class) {
      Prop("enabledCommands") { view: T3KeyboardCommandsView, commands: List<String> ->
        view.enabledCommands = commands.toSet()
      }
      Events("onCommand")
    }
  }
}

class T3KeyboardCommandsView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext) {
  private val onCommand by EventDispatcher()
  var enabledCommands = emptySet<String>()
  private val jumpModifier = JumpModifierTracker { held ->
    if (held && !enabledCommands.contains("thread.jump.1")) return@JumpModifierTracker false
    onCommand(mapOf("command" to if (held) "threadJumpHold" else "threadJumpRelease"))
    true
  }

  init {
    // Without a focused descendant, shortcuts reach only the API 28+ unhandled-key listener.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      addOnUnhandledKeyEventListener { _, event ->
        val command = enabledCommandFor(event)
        if (command != null) onCommand(mapOf("command" to command))
        command != null
      }
    }
  }

  private var keyCapture: KeyCaptureCallback? = null

  // Keys reach views only along the focus path, and often nothing is focused, so capture them
  // where the activity's window receives them.
  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    installKeyCapture()
  }

  override fun onDetachedFromWindow() {
    keyCapture?.let { capture ->
      capture.detach()
      val window = appContext.currentActivity?.window
      if (window?.callback === capture) window.callback = capture.base
    }
    keyCapture = null
    super.onDetachedFromWindow()
  }

  // The activity can still be unknown at attach, and other code may swap the window callback, so
  // this runs again whenever the window gains focus.
  private fun installKeyCapture() {
    val window = appContext.currentActivity?.window
    val current = window?.callback
    if (window == null || current == null || current === keyCapture) return
    keyCapture?.detach()
    keyCapture = KeyCaptureCallback(current, ::handleKeyEvent).also { window.callback = it }
  }

  // Only thread jumps are taken before the focused view sees them: a terminal sends no control
  // character for Ctrl with a digit. dispatchKeyEvent and the init listener carry the rest.
  private fun handleKeyEvent(event: KeyEvent): Boolean {
    jumpModifier.onKeyEvent(event)
    val command =
      enabledCommandFor(event)?.takeIf { it.startsWith(THREAD_JUMP_PREFIX) } ?: return false
    onCommand(mapOf("command" to command))
    return true
  }

  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    super.onWindowFocusChanged(hasWindowFocus)
    if (hasWindowFocus) installKeyCapture()
    // A release while another window has focus never arrives.
    if (!hasWindowFocus) jumpModifier.release()
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    val command = enabledCommandFor(event) ?: return super.dispatchKeyEvent(event)
    // Unmodified keys (palette arrows and Escape) win over the focused search field. Ctrl chords
    // go to the focused view first, so the terminal keeps the control keys it sends to the shell.
    val focusedViewHandled = !event.hasNoModifiers() && super.dispatchKeyEvent(event)
    if (!focusedViewHandled) onCommand(mapOf("command" to command))
    return true
  }

  private fun enabledCommandFor(event: KeyEvent): String? {
    if (event.action != KeyEvent.ACTION_DOWN || event.repeatCount != 0) return null
    val largeScreen = resources.configuration.smallestScreenWidthDp >= LARGE_SCREEN_MIN_WIDTH_DP
    val paletteCommand =
      if (event.hasModifiers(KeyEvent.META_CTRL_ON)) CTRL_PALETTE_COMMANDS[event.keyCode] else null
    return paletteCommand?.takeIf(enabledCommands::contains)
      ?: hardwareKeyboardCommand(event, largeScreen)?.takeIf(enabledCommands::contains)
  }
}

private val UNMODIFIED_COMMANDS = mapOf(
  KeyEvent.KEYCODE_DPAD_DOWN to "paletteNext",
  KeyEvent.KEYCODE_DPAD_UP to "palettePrevious",
  KeyEvent.KEYCODE_ESCAPE to "paletteDismiss",
)

// Inside the palette, Ctrl+N/P step through results like the arrows instead of starting a task.
private val CTRL_PALETTE_COMMANDS = mapOf(
  KeyEvent.KEYCODE_N to "paletteNext",
  KeyEvent.KEYCODE_P to "palettePrevious",
)

private val CTRL_COMMANDS = mapOf(
  KeyEvent.KEYCODE_N to "newTask",
  KeyEvent.KEYCODE_F to "focusSearch",
  KeyEvent.KEYCODE_LEFT_BRACKET to "back",
  KeyEvent.KEYCODE_BACKSLASH to "toggleSidebar",
)

private val CTRL_SHIFT_COMMANDS = mapOf(
  KeyEvent.KEYCODE_F to "files",
  KeyEvent.KEYCODE_T to "terminal",
  KeyEvent.KEYCODE_R to "review",
  KeyEvent.KEYCODE_C to "copyThreadReference",
  KeyEvent.KEYCODE_H to "cycleHost",
)

private fun hardwareKeyboardCommand(event: KeyEvent, largeScreen: Boolean): String? {
  val keyCode = event.keyCode
  return when {
    event.hasNoModifiers() -> UNMODIFIED_COMMANDS[keyCode]
    event.hasModifiers(KeyEvent.META_CTRL_ON) -> when {
      keyCode == KeyEvent.KEYCODE_K -> if (largeScreen) "commandPalette" else "focusSearch"
      keyCode in KeyEvent.KEYCODE_1..KeyEvent.KEYCODE_9 ->
        "$THREAD_JUMP_PREFIX${keyCode - KeyEvent.KEYCODE_0}"
      else -> CTRL_COMMANDS[keyCode]
    }
    event.hasModifiers(KeyEvent.META_CTRL_ON or KeyEvent.META_SHIFT_ON) ->
      CTRL_SHIFT_COMMANDS[keyCode]
    event.hasModifiers(KeyEvent.META_CTRL_ON or KeyEvent.META_ALT_ON) && keyCode == KeyEvent.KEYCODE_O -> "arrangeThreads"
    else -> null
  }
}

/**
 * Tracks Ctrl held on its own, for the thread jump hints. [report] returns whether it reported a
 * hold, so a release is only reported after one.
 */
class JumpModifierTracker(private val report: (held: Boolean) -> Boolean) {
  private var reported = false

  fun onKeyEvent(event: KeyEvent) {
    val down = event.action == KeyEvent.ACTION_DOWN
    val ctrlKey = isCtrlKey(event.keyCode)
    val ctrlAlone = isCtrlAlone(event, ctrlKey)
    when {
      down && ctrlKey && ctrlAlone -> {
        if (!reported) reported = report(true)
      }
      // A digit keeps the hints for the next jump; any other key makes this another shortcut.
      down && ctrlAlone && event.keyCode in KeyEvent.KEYCODE_1..KeyEvent.KEYCODE_9 -> {}
      down || ctrlKey -> release()
    }
  }

  private fun isCtrlKey(keyCode: Int) =
    keyCode == KeyEvent.KEYCODE_CTRL_LEFT || keyCode == KeyEvent.KEYCODE_CTRL_RIGHT

  // The Ctrl key's own press may not carry the Ctrl meta state yet.
  private fun isCtrlAlone(event: KeyEvent, ctrlKey: Boolean) =
    (event.isCtrlPressed || ctrlKey) &&
      !event.isShiftPressed &&
      !event.isAltPressed &&
      !event.isMetaPressed

  fun release() {
    if (!reported) return
    reported = false
    report(false)
  }
}

/** Hands each key to [onKey] first, then to the window callback it wraps. */
class KeyCaptureCallback(
  val base: Window.Callback,
  onKey: (KeyEvent) -> Boolean
) : Window.Callback by base {
  private var onKey: ((KeyEvent) -> Boolean)? = onKey

  // Another callback may have wrapped this one, so a detached view stops capturing in place.
  fun detach() {
    onKey = null
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean =
    onKey?.invoke(event) == true || base.dispatchKeyEvent(event)
}
