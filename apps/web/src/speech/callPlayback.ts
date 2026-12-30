import type { SpeechPlayback } from "@t3tools/client-runtime/read-aloud";
import { speechPcm16ToFloat32 } from "@t3tools/shared/speech";

export async function callPlayback(
  context: AudioContext,
  url: string,
  signal: AbortSignal,
): Promise<SpeechPlayback | undefined> {
  const response = await fetch(url, { signal, credentials: "omit" });
  if (!response.ok || !response.body) throw new Error("Could not play the generated speech.");
  const rate = Number(
    response.headers.get("content-type")?.match(/^audio\/x-pcm;\s*rate=(\d+)/iu)?.[1],
  );
  if (!rate) {
    // Older environments serve the same token as a replayable MP3.
    await response.body.cancel();
    return undefined;
  }
  const reader = response.body.getReader();
  const playing = new Set<AudioBufferSourceNode>();
  const ready = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  let ended = false;
  let stopped = false;
  let started = false;
  const pump = async () => {
    let next = 0;
    let carry = new Uint8Array();
    const preroll = Math.ceil(rate * 0.02);
    while (!stopped) {
      const { done: eof, value } = await reader.read();
      if (stopped) return;
      if (eof) break;
      const bytes = new Uint8Array(carry.length + value.length);
      bytes.set(carry);
      bytes.set(value, carry.length);
      const size = bytes.length - (bytes.length % 2);
      const samples = new Float32Array(speechPcm16ToFloat32(bytes.subarray(0, size)).buffer);
      let offset = 0;
      if (next === 0) {
        const first = samples.findIndex((sample) => Math.abs(sample) > 0.005);
        if (first < 0) {
          carry = bytes.slice(Math.max(0, size - 2 * preroll));
          continue;
        }
        offset = Math.max(0, first - preroll);
      }
      carry = bytes.slice(size);
      if (!samples.length) continue;
      const buffer = context.createBuffer(1, samples.length - offset, rate);
      buffer.copyToChannel(samples.subarray(offset), 0);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      playing.add(source);
      source.onended = () => {
        playing.delete(source);
        if (ended && !playing.size) done.resolve();
      };
      next = Math.max(context.currentTime, next);
      source.start(next);
      ready.resolve();
      next += buffer.duration;
    }
    ready.resolve();
    ended = true;
    if (!playing.size) done.resolve();
  };
  return {
    play: async () => {
      await context.resume();
      if (started || stopped) return;
      started = true;
      void pump().catch((error) => {
        ready.resolve();
        done.reject(error);
      });
      await ready.promise;
    },
    pause: () => void context.suspend(),
    stop: () => {
      stopped = true;
      ready.resolve();
      for (const source of playing) source.stop();
      void reader.cancel().catch(() => {});
      done.resolve();
    },
    finished: done.promise,
  };
}
