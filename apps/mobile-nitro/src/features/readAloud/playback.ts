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
import { capturesAudio, globalVoiceSession } from "../voice/voiceSession.ts";

/** Speech plays through an Android module; iOS has none yet. */
export const readAloudSupported = Platform.OS === "android";

let native: SpeechPlayer | undefined;
const speechPlayer = () => (native ??= new SpeechPlayer());

export const systemVoices = () => speechPlayer().systemVoices();

const recording = () => capturesAudio(globalVoiceSession.getSnapshot().state.phase);

/** Holds the phone's audio for one playback, and pauses it for what must not play over it. */
function audioSession(settings: ReadAloudSettings) {
  const hidden = () => !settings.backgroundPlayback && currentAppState() === "background";
  const stopWatching = [
    onAppStateChange(() => {
      if (hidden()) readAloudController.pause();
    }),
    globalVoiceSession.subscribe(() => {
      if (recording()) readAloudController.pause();
    }),
  ];
  const player = speechPlayer();
  player.setOnSessionAction((action) => {
    if (action === "play") void readAloudController.resume();
    else if (action === "pause") readAloudController.pause();
    else readAloudController.stop();
  });
  return {
    /** False when the app is off screen and may not read there; it is paused then. */
    begin: () => {
      if (recording()) throw new Error(m(msg("Finish recording before reading aloud.")));
      if (hidden()) {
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
      if (!granted) throw new Error(m(msg("Another app is using the audio. Try again.")));
      return true;
    },
    end: () => {
      for (const stop of stopWatching) stop();
      player.setOnSessionAction(undefined);
      player.endSession();
    },
  };
}

// The native player is shared, so a playback that was replaced must not stop its successor.
let playing: symbol | null = null;

function takePlayer(settings: ReadAloudSettings, stopPlayer: (player: SpeechPlayer) => void) {
  const owner = Symbol();
  playing = owner;
  const session = audioSession(settings);
  return {
    begin: session.begin,
    stop: () => {
      if (playing !== owner) return;
      playing = null;
      stopPlayer(speechPlayer());
      session.end();
    },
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
  const audio = takePlayer(settings, () => {
    silence();
    player.setOnSpeech(undefined);
  });
  return {
    play: async () => {
      if (audio.begin()) speech.speak();
    },
    pause: silence,
    stop: () => {
      audio.stop();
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
  const audio = takePlayer(settings, () => {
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
      if (audio.begin()) player.play();
    },
    pause: () => player.pause(),
    stop: () => {
      timed?.stop();
      audio.stop();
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
  // Replies always draw their formulas here, so they are read as formulas when they can be.
  (markdown) => {
    const { environmentId } = readPreferences().readAloud;
    return prepareEnvironmentMath({
      markdown,
      prepared: environmentId ? connection(environmentId) : null,
      locale: currentLocale(),
      run: (effect, signal) => runSpeech(effect, signal),
    });
  },
);
