import {
  callReplies,
  callTurns,
  isPlaybackEcho,
  prepareCallTranscription,
  requestsBackgroundWork,
} from "@t3tools/client-runtime/voice-input";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts/speech";
import { getClientSettings } from "~/hooks/useSettings";
import { newMessageId } from "~/lib/utils";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import {
  createAppleSpeechVoiceInputPlatform,
  createBrowserVoiceInputPlatform,
} from "./browserVoiceInput";
import {
  CALL_WAIT_MESSAGE,
  deviceCallVoice,
  keepCallOnDevice,
  missingCallVoice,
  openCallAudio,
  primeAudio,
  readAloudController,
} from "./readAloud";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import type { useVoiceTranscriptionDestination } from "./useEnvironmentSpeechInput";
import { bindAudioGrant } from "./voiceConsent";

type Destination = ReturnType<typeof useVoiceTranscriptionDestination>;
export type CallDownload = {
  kind: "transcription" | "voice";
  prepared: NonNullable<Destination["prepared"]>;
  modelId: string;
  name: string;
  size: number;
};
export type CallPhase =
  | "starting"
  | "listening"
  | "recording"
  | "transcribing"
  | "thinking"
  | "speaking";

export function createVoiceCall(
  destination: Destination & { grantId: string },
  send: (id: MessageId, text: string, signal: AbortSignal) => Promise<void>,
  phase: (value: CallPhase) => void,
  failed: (reason: unknown, download?: CallDownload) => void,
  prepareThread?: (signal: AbortSignal) => Promise<void>,
  /** Read aloud is off and no voice on this device works, so replies only appear in the chat. */
  onTextOnly?: () => void,
) {
  const abort = new AbortController();
  const { signal } = abort;
  const { prepared, grantId, cloudModel, cloudProvider } = destination;
  const settings = getClientSettings();
  const readAloudOff = settings.readAloud.provider === "off";
  // Null while there is no voice to read with.
  let voice: ReadAloudSettings | null = readAloudOff ? null : settings.readAloud;
  const hasAudioConsent = bindAudioGrant(grantId);
  const playbackId = newMessageId();
  let playback = Promise.resolve();
  let generation = 0;
  let echo = "";
  let download: CallDownload | undefined;
  let first = true;
  let waiting = false;
  let reminder: number | undefined;
  let preparing: Promise<void> | undefined;
  const fail = (error: unknown) => {
    if (signal.aborted) return;
    stop();
    failed(error, download);
  };
  const readAsText = () => {
    voice = null;
    onTextOnly?.();
  };
  const findDeviceVoice = async () => {
    const id = await deviceCallVoice();
    if (signal.aborted) return;
    if (id === undefined) return readAsText();
    keepCallOnDevice(playbackId, signal);
    voice = {
      ...settings.readAloud,
      provider: "system",
      environmentId: null,
      model: "",
      voice: id,
      language: "auto",
    };
  };
  const atCurrentSpeed = (settings: ReadAloudSettings) => ({
    ...settings,
    speed: getClientSettings().readAloud.speed,
  });
  const silence = () => {
    generation++;
    window.clearTimeout(reminder);
    waiting = false;
    readAloudController.stopMessage(playbackId);
  };
  // A wait message is interruptible feedback. It never occupies the answer queue.
  const acknowledge = (text: string, current: number) => {
    if (!voice || current !== generation || signal.aborted || !hasAudioConsent()) return;
    waiting = true;
    phase("speaking");
    void readAloudController
      .start(playbackId, text, atCurrentSpeed(voice), "call")
      .catch(() => {})
      .then(() => {
        if (current !== generation || !waiting) return;
        waiting = false;
        phase("thinking");
      });
  };
  const stopReminder = () => {
    window.clearTimeout(reminder);
    if (waiting) {
      waiting = false;
      readAloudController.stopMessage(playbackId);
    }
  };
  const say: Parameters<typeof callReplies>[0] = (text, started) => {
    const current = generation;
    stopReminder();
    playback = playback
      .then(async () => {
        if (signal.aborted || current !== generation) return;
        if (!voice) {
          started?.();
          phase("listening");
          return;
        }
        phase("speaking");
        const unsubscribe =
          started &&
          readAloudController.subscribe(() => {
            const state = readAloudController.getSnapshot();
            if (state.id === playbackId && state.status === "playing") started();
          });
        try {
          await readAloudController.start(playbackId, text, atCurrentSpeed(voice), "call");
        } finally {
          unsubscribe?.();
        }
        if (signal.aborted || current !== generation) return;
        const result = readAloudController.getSnapshot();
        if (result.id === playbackId && result.status === "error") {
          if (!readAloudOff) throw new Error(result.error);
          readAsText();
          started?.();
        }
        phase("listening");
      })
      .catch(fail);
  };
  const replies = callReplies(say, () => {
    if (signal.aborted) return;
    stopReminder();
    if (!readAloudController.isReading(playbackId)) phase("listening");
  });

  type Audio = Float32Array<ArrayBuffer>[];
  const transcribe = async (frames: Audio) => {
    const uri = URL.createObjectURL(new Blob(frames));
    try {
      const transcriber = await ready;
      signal.throwIfAborted();
      return (await transcriber.transcribe(uri, { signal })).trim();
    } finally {
      URL.revokeObjectURL(uri);
    }
  };
  const utterance = async (transcript: Promise<string>, playbackText: string, current: number) => {
    let acknowledged = false;
    if (first && current === generation && voice?.provider === "local") {
      reminder = window.setTimeout(() => {
        acknowledged = true;
        acknowledge(CALL_WAIT_MESSAGE, current);
      }, 750);
    }
    try {
      const text = await transcript;
      if (current === generation) window.clearTimeout(reminder);
      if (signal.aborted || !hasAudioConsent()) return;
      if (isPlaybackEcho(text, playbackText)) {
        if (current === generation) {
          stopReminder();
          phase("listening");
        }
        return;
      }
      const id = newMessageId();
      replies.sent(id);
      if (current === generation && !waiting) phase("thinking");
      const initial = first;
      first = false;
      const job = requestsBackgroundWork(text);
      if (!job && !acknowledged && current === generation) {
        reminder = window.setTimeout(
          () =>
            acknowledge(
              initial || voice?.provider === "local" ? CALL_WAIT_MESSAGE : "I'm still waiting.",
              current,
            ),
          initial ? 400 : 4_000,
        );
      }
      await preparing;
      if (signal.aborted || !hasAudioConsent()) return;
      await send(id, text, signal);
      if (job && current === generation) {
        say("Yep, I'll get on that.");
      }
    } finally {
      if (!signal.aborted && current === generation) replies.resume();
    }
  };
  let pending = Promise.resolve();
  let preview: { last: Float32Array | undefined; text: Promise<string> } | undefined;
  const onPcm = callTurns(
    () => {
      echo = readAloudController.getReadingText(playbackId) ?? "";
      replies.interrupt();
      silence();
      phase("recording");
    },
    (frames) => {
      phase("transcribing");
      const current = generation;
      const reference = echo;
      const prediction = preview;
      preview = undefined;
      pending = pending
        .then(() =>
          utterance(
            prediction && prediction.last === frames.at(-3) ? prediction.text : transcribe(frames),
            reference,
            current,
          ),
        )
        .catch(fail);
    },
    // Overlap local decoding with the final 200 ms of silence. Never send partial
    // audio to a cloud provider or reuse a prediction if speech resumed.
    prepared && !cloudProvider
      ? (frames) => {
          const text = transcribe(frames);
          void text.catch(() => {});
          preview = { last: frames.at(-1), text };
        }
      : undefined,
  );
  const input = {
    hasAudioConsent,
    getMicrophoneId: chooseRecordingMicrophone,
    getTranscriptionOptions: () => ({
      ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      speechLanguage: "en",
      speechCustomWords: settings.speechCustomWords,
    }),
    onPcm,
    onLevel: () => {},
    onError: fail,
  };
  const platform = prepared
    ? createBrowserVoiceInputPlatform({
        ...input,
        prepared,
        cloudModel,
        cloudProvider,
        getStreamingEnabled: () => false,
        getStatusListener: () => (status) => {
          if (!status.supported || signal.aborted) return;
          if (status.state === "missing-model") {
            download = {
              kind: "transcription",
              prepared,
              modelId: status.modelId,
              name: status.model,
              size: status.size,
            };
            return;
          }
          if (!status.supportsConcurrentPreparation || status.modelUnloadTimeout === "immediately")
            return;
          const warm = () => {
            if (!signal.aborted && hasAudioConsent())
              void runEnvironmentSpeech(prepareCallTranscription(prepared, hasAudioConsent), {
                signal,
              }).catch(() => {});
          };
          warm();
          const timer = window.setInterval(warm, 60_000);
          signal.addEventListener("abort", () => window.clearInterval(timer), { once: true });
        },
        onText: () => {},
      })
    : createAppleSpeechVoiceInputPlatform(input);
  function stop() {
    if (signal.aborted) return;
    abort.abort();
    platform.cancelRecording();
    silence();
  }
  let ready: ReturnType<typeof platform.transcriber.prepare>;
  function start() {
    if (signal.aborted || !hasAudioConsent()) return;
    readAloudController.stop();
    const unsubscribe = readAloudController.subscribe(() => {
      const state = readAloudController.getSnapshot();
      if (state.id !== playbackId) return;
      if (state.status === "paused") phase("listening");
      if (state.status === "playing") phase("speaking");
    });
    signal.addEventListener("abort", unsubscribe, { once: true });
    if (voice && voice.provider !== "system") primeAudio();
    ready = platform.transcriber.prepare({ signal });
    const voiceReady = voice ? missingCallVoice(voice, signal) : findDeviceVoice();
    void Promise.all([ready, voiceReady])
      .then(async ([, missing]) => {
        if (signal.aborted || !hasAudioConsent()) return;
        if (missing) {
          download = missing;
          fail(missing.name);
          return;
        }
        await platform.recorder.prepareToRecordAsync(signal);
        if (signal.aborted || !hasAudioConsent()) return;
        // Capture needs a context. Playback can fall back to the primed audio element.
        if (voice) openCallAudio(playbackId, voice, signal);
        preparing = prepareThread?.(signal);
        void preparing?.catch(fail);
        platform.recorder.record();
        phase("listening");
      })
      .catch(fail);
  }
  return { start, stop, replies, grantId };
}
