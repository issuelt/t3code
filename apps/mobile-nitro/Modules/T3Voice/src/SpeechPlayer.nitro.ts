import { Android, type HybridObject } from "nitro-core";

export * from "#nitro/SpeechPlayer";

/** A voice of the phone's own text-to-speech engine. */
export interface SystemVoice {
  readonly id: string;
  readonly name: string;
}

export interface SpeechPlayerStatus {
  readonly playing: boolean;
  readonly finished: boolean;
  readonly error: string;
}

/** What the media notification says; the labels name its buttons. */
export interface SpeechSessionText {
  readonly title: string;
  readonly text: string;
  readonly play: string;
  readonly pause: string;
  readonly stop: string;
}

/**
 * Plays replies read aloud on Android, one speech at a time: the environment's speech as a stream
 * (ExoPlayer, which reads MP3 of unknown length as it is made) or the phone's own voices.
 */
@Android({ language: "kotlin", implementation: { className: "HybridSpeechPlayer" } })
export declare class SpeechPlayer extends HybridObject {
  public constructor();

  systemVoices(): Promise<SystemVoice[]>;
  /** Queues `text` on the phone's engine; `id` names it in `setOnSpeech`. */
  speak(id: string, text: string, voice: string, language: string, rate: number): void;
  stopSpeaking(): void;
  /** `word` with where in the text it starts, then `done`, or `error`. */
  setOnSpeech(listener?: (id: string, event: string, charIndex: number) => void): void;

  /** Opens a stream; it plays on if the last one was playing. */
  load(url: string, rate: number): void;
  play(): void;
  pause(): void;
  setRate(rate: number): void;
  release(): void;
  /** Seconds into the open stream. */
  position(): number;
  setOnStatus(listener?: (status: SpeechPlayerStatus) => void): void;

  /**
   * Takes the phone's audio for speech; false when another app keeps it, such as a phone call. With
   * `background`, a media notification keeps the app reading while it is not on screen. Android ends
   * the session itself when the app is swiped away or its screen is destroyed, because nothing in
   * JavaScript runs after that, and when a reading stays paused.
   */
  startSession(text: SpeechSessionText, background: boolean): boolean;
  /** Paused, the notification can be swiped away, which stops; loading the next part is no pause. */
  setSessionPaused(paused: boolean): void;
  endSession(): void;
  /**
   * `play`, `pause` or `stop`, from the notification, headphones or another app taking the audio.
   * Android has already paused or stopped when this is called.
   */
  setOnSessionAction(listener?: (action: string) => void): void;
}
