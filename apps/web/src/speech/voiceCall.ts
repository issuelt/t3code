import {
  callReplies,
  callTurns,
  isPlaybackEcho,
  prewarmEnvironmentSpeech,
} from "@t3tools/client-runtime/voice-input";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts/speech";
import { getClientSettings } from "~/hooks/useSettings";
import { newMessageId } from "~/lib/utils";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import {
  createAppleSpeechVoiceInputPlatform,
  createBrowserVoiceInputPlatform,
} from "./browserVoiceInput";
import { openCallAudio, primeAudio, readAloudController, warmReadAloud } from "./readAloud";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import type { useVoiceTranscriptionDestination } from "./useEnvironmentSpeechInput";
import { bindAudioGrant } from "./voiceConsent";

type Destination = ReturnType<typeof useVoiceTranscriptionDestination>;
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
  failed: (reason: string) => void,
) {
  const abort = new AbortController();
  const { signal } = abort;
  const { prepared, grantId, cloudModel, cloudProvider } = destination;
  const settings = getClientSettings();
  const voice = settings.readAloud;
  const hasAudioConsent = bindAudioGrant(grantId);
  const playbackId = newMessageId();
  let playback = Promise.resolve();
  let generation = 0;
  let lastSpoken = "";
  let echo = "";
  const fail = (error: unknown) => {
    if (signal.aborted) return;
    stop();
    failed(error instanceof Error ? error.message : String(error));
  };
  const silence = () => {
    generation++;
    readAloudController.stopMessage(playbackId);
  };
  const say = (text: string, started?: () => void) => {
    const current = generation;

    playback = playback
      .then(async () => {
        if (signal.aborted || current !== generation) return;
        phase("speaking");
        lastSpoken = text;
        const unsubscribe =
          started &&
          readAloudController.subscribe(() => {
            const state = readAloudController.getSnapshot();
            if (state.id === playbackId && state.status === "playing") started();
          });
        try {
          await readAloudController.start(playbackId, text, voice);
        } finally {
          unsubscribe?.();
        }
        if (signal.aborted || current !== generation) return;
        const result = readAloudController.getSnapshot();
        if (result.id === playbackId && result.status === "error") throw new Error(result.error);
        phase("listening");
      })
      .catch(fail);
  };
  const replies = callReplies(say);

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
    try {
      const text = await transcript;
      if (signal.aborted || !hasAudioConsent()) return;
      if (isPlaybackEcho(text, playbackText)) {
        if (current === generation) phase("listening");
        return;
      }
      const id = newMessageId();
      replies.sent(id);
      if (current === generation) phase("thinking");
      await send(id, text, signal);
      if (
        current === generation &&
        /^(?:please )?(?:start|run|launch|create) (?:a |the )?background (?:job|task)\b/iu.test(
          text,
        )
      ) {
        say("Request sent.");
      }
    } finally {
      if (!signal.aborted && current === generation) replies.resume();
    }
  };
  let pending = Promise.resolve();
  let preview: { last: Float32Array | undefined; text: Promise<string> } | undefined;
  const onPcm = callTurns(
    () => {
      echo = readAloudController.getSnapshot().id === playbackId ? lastSpoken : "";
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
    onError: (error: { message: string }) => fail(error.message),
  };
  const platform = prepared
    ? createBrowserVoiceInputPlatform({
        ...input,
        prepared,
        cloudModel,
        cloudProvider,
        getStreamingEnabled: () => false,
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
    if (prepared && !cloudProvider)
      prewarmEnvironmentSpeech(prepared, runEnvironmentSpeech, hasAudioConsent);
    readAloudController.stop();
    if (voice.provider !== "system") primeAudio();
    warmReadAloud(voice);
    openCallAudio(playbackId, voice, signal);
    ready = platform.transcriber.prepare({ signal });
    void Promise.all([ready, platform.recorder.prepareToRecordAsync(signal)])
      .then(() => {
        if (signal.aborted) return;
        platform.recorder.record();
        phase("listening");
      })
      .catch(fail);
  }
  return { start, stop, replies, grantId };
}
