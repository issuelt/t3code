import {
  createEnvironmentReadAloud,
  createReadAloudController,
  createSystemSpeech,
  prepareEnvironmentMath,
  type SpeechPlayback,
} from "@t3tools/client-runtime/read-aloud";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { SpeechPlayer } from "app-t3voice";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { currentLocale, m } from "../../i18n/messages.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { readPreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession } from "../../state/server.ts";
import { runSpeech } from "../../state/voice.ts";
import { showAlert } from "../../ui/uikit.ts";
import { capturesAudio, globalVoiceSession } from "../voice/voiceSession.ts";

/** Speech plays through an Android module; iOS has none yet. */
export const readAloudSupported = Platform.OS === "android";

let native: SpeechPlayer | undefined;
const speechPlayer = () => (native ??= new SpeechPlayer());

export const systemVoices = () => speechPlayer().systemVoices();

const recording = () => capturesAudio(globalVoiceSession.getSnapshot().state.phase);

/** The phone's audio while a reply is read; one session covers all parts of a long reply. */
let session: { settings: ReadAloudSettings; end: () => void } | null = null;

/** Keeps the phone's audio until the reading ends, and pauses it for what must not play over it. */
function openSession(player: SpeechPlayer, settings: ReadAloudSettings) {
  player.setOnSessionAction((action) => {
    if (action === "play") void readAloudController.resume();
    else if (action === "pause") readAloudController.pause();
    else readAloudController.stop();
  });
  const stopWatching = [
    onAppStateChange(() => {
      if (session && hidden(session.settings)) readAloudController.pause();
    }),
    globalVoiceSession.subscribe(() => {
      if (recording()) readAloudController.pause();
    }),
    readAloudController.subscribe(() => {
      if (readingEnded()) {
        // A jump or a new speed ends one reading and starts the next in the same turn.
        queueMicrotask(() => {
          if (readingEnded()) session?.end();
        });
      } else player.setSessionPaused(readAloudController.getSnapshot().status === "paused");
    }),
  ];
  session = {
    settings,
    end: () => {
      session = null;
      for (const stop of stopWatching) stop();
      player.setOnSessionAction(undefined);
      player.endSession();
    },
  };
}

function readingEnded() {
  const { status } = readAloudController.getSnapshot();
  return status === "idle" || status === "error";
}

const hidden = (settings: ReadAloudSettings) =>
  !settings.backgroundPlayback && currentAppState() === "background";

/** Whether speech may play now. False leaves the reading paused, to be resumed later. */
function takeAudio(player: SpeechPlayer, settings: ReadAloudSettings): boolean {
  if (recording()) throw new Error(m(msg("Finish recording before reading aloud.")));
  if (hidden(settings)) {
    readAloudController.pause();
    return false;
  }
  const granted = player.startSession(
    {
      title: "T3 Code",
      text: m(msg("Read aloud")),
      play: m(msg("Resume reading")),
      pause: m(msg("Pause reading")),
      stop: m(msg("Stop reading")),
    },
    settings.backgroundPlayback,
  );
  if (granted) {
    if (session === null) openSession(player, settings);
    else session.settings = settings;
    return true;
  }
  const refused = m(msg("Another app is using the audio. Try again."));
  if (session === null) throw new Error(refused);
  // Such as during a phone call: the place in the reply is kept.
  readAloudController.pause();
  void showAlert(m(msg("Could not read aloud")), refused);
  return false;
}

// The native player is shared, so a playback that was replaced must not stop its successor.
let playing: symbol | null = null;

function takePlayer(stopPlayer: () => void): () => void {
  const owner = Symbol();
  playing = owner;
  return () => {
    if (playing !== owner) return;
    playing = null;
    stopPlayer();
  };
}

function systemPlayback(text: string, settings: ReadAloudSettings): SpeechPlayback {
  const player = speechPlayer();
  type Events = Parameters<Parameters<typeof createSystemSpeech>[0]["speakPiece"]>[1];
  const pieces = new Map<string, Events>();
  let count = 0;
  const speech = createSystemSpeech({
    text,
    voice: JSON.stringify([settings.voice, settings.language]),
    speakPiece: (piece, events) => {
      const id = String(++count);
      pieces.set(id, events);
      player.speak(id, piece, settings.voice, settings.language, settings.speed);
    },
  });
  player.setOnSpeech((id, event, charIndex) => {
    const events = pieces.get(id);
    if (events === undefined) return;
    if (event === "word") return events.onWord(charIndex);
    pieces.delete(id);
    if (event === "done") events.onDone();
    else events.onError(new Error(m(msg("Could not play the generated speech."))));
  });
  const silence = () => {
    speech.interrupt();
    pieces.clear();
    player.stopSpeaking();
  };
  const stopPlayer = takePlayer(() => {
    silence();
    player.setOnSpeech(undefined);
  });
  return {
    play: async () => {
      if (takeAudio(player, settings)) speech.speak();
    },
    pause: silence,
    stop: () => {
      stopPlayer();
      speech.finish();
    },
    finished: speech.finished,
    position: speech.position,
    words: speech.words,
  };
}

const connection = (environmentId: EnvironmentId) =>
  Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
const environmentReadAloud = createEnvironmentReadAloud({
  connection,
  run: (effect, signal) => runSpeech(effect, signal),
});

export const warmReadAloud = environmentReadAloud.warm;

async function environmentPlayback(
  text: string,
  settings: ReadAloudSettings,
  signal: AbortSignal,
  from: number | undefined,
): Promise<SpeechPlayback> {
  const speech = await environmentReadAloud.start(text, settings, signal, from);
  signal.throwIfAborted();
  const player = speechPlayer();
  let rate = speech.rate(settings.speed);
  let isPlaying = false;
  // Where in the speech the stream starts: ExoPlayer opens it again to seek.
  let opensAt = 0;
  let timed: ReturnType<typeof speech.timedWords> | null = null;
  // The environment measures the loudness: Android samples it only with the microphone permission.
  const timedWords = () =>
    (timed ??= speech.timedWords(
      () => ({ seconds: opensAt + player.position(), rate, playing: isPlaying }),
      true,
    ));
  const finished = Promise.withResolvers<void>();
  const stopPlayer = takePlayer(() => {
    player.setOnStatus(undefined);
    player.release();
  });
  player.setOnStatus((status) => {
    isPlaying = status.playing;
    timed?.refresh();
    if (status.finished) finished.resolve();
    else if (status.error)
      finished.reject(new Error(m(msg("Could not play the generated speech."))));
  });
  player.load(speech.url, rate);
  return {
    play: async () => {
      if (takeAudio(player, settings)) player.play();
    },
    pause: () => player.pause(),
    stop: () => {
      timed?.stop();
      stopPlayer();
      finished.resolve();
    },
    finished: finished.promise,
    words: (listener) => timedWords().subscribe(listener),
    seek: (at) => {
      const seconds = timed?.secondsAt(at);
      if (seconds === undefined) return false;
      // ExoPlayer cannot seek a stream of unknown length; the environment opens it there.
      opensAt = seconds;
      player.load(speech.urlAt(seconds), rate);
      timed?.refresh();
      return true;
    },
    setSpeed: (speed) => {
      rate = speech.rate(speed);
      player.setRate(rate);
      timed?.refresh();
    },
    levels: (listener) => timedWords().followLevels(listener),
  };
}

export const readAloudController = createReadAloudController(
  async (text, settings, signal, from) =>
    settings.provider === "system"
      ? systemPlayback(text, settings)
      : environmentPlayback(text, settings, signal, from),
  async () => m,
  // Formulas are read as formulas while replies draw them. With Render math off, the TeX is read.
  (markdown) => {
    const preferences = readPreferences();
    if (!preferences.mathRenderingEnabled) return undefined;
    const { environmentId } = preferences.readAloud;
    return prepareEnvironmentMath({
      markdown,
      prepared: environmentId ? connection(environmentId) : null,
      locale: currentLocale(),
      run: (effect, signal) => runSpeech(effect, signal),
    });
  },
);
