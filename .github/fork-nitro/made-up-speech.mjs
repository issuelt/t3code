// Preloaded into the fixture server: answers xAI's speech API with a made-up tone, so the emulator
// test reads a reply aloud without a paid key. The server's own part (splitting, MP3, word timing,
// loudness and the stream the phone plays) runs as it does for a real provider.
const RATE = 24_000;
// Slow, so the 157 words of the fixture reply outlast every check that hears them (126 s), while the
// word read still changes more than once a second, as with real speech.
const SECONDS_PER_WORD = 0.8;
const realFetch = globalThis.fetch;

function tone(words) {
  const samples = new Int16Array(Math.ceil(words * SECONDS_PER_WORD * RATE));
  for (let index = 0; index < samples.length; index += 1) {
    // Each word rises and falls, so the waveform has something to show.
    const inWord = ((index / RATE) % SECONDS_PER_WORD) / SECONDS_PER_WORD;
    const loudness = Math.sin(Math.PI * inWord) * 9_000;
    samples[index] = Math.sin((2 * Math.PI * 220 * index) / RATE) * loudness;
  }
  return new Uint8Array(samples.buffer);
}

globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url === "https://api.x.ai/v1/tts/voices") {
    return Response.json({ voices: [{ voice_id: "eve" }, { voice_id: "fixture" }] });
  }
  if (url !== "https://api.x.ai/v1/tts") return realFetch(input, init);
  const body = await new Response(input instanceof Request ? input.body : init?.body).text();
  const { text } = JSON.parse(body);
  const audio = tone(text.trim().split(/\s+/).length);
  console.log(`made-up-speech: ${audio.byteLength} bytes for "${text.slice(0, 60)}"`);
  return new Response(audio, { headers: { "content-type": "audio/pcm" } });
};
