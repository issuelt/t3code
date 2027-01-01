# Voice input

Press the microphone or `mod+shift+d` on web or desktop. **Stop** lets you review the draft. **Send** finishes and submits immediately. Escape discards. Browser recording needs HTTPS or localhost. Use desktop for remote HTTP hosts.

## Choose where audio goes

Open **Settings → Voice → Transcribe with** (**Transcribe on** on mobile).

- **On device**. Mobile defaults to local recognition on iOS 26+ or Android 12+ with compatible Google speech services. Keep Android open. macOS 26+ desktop also offers Apple Speech.
- **Connected environment**. Select the machine and download a model there. The host discards audio after transcription and won't silently switch hosts. M4A needs FFmpeg on the host's `PATH`.
- **Cloud**. Configure a key or [secret](./secrets.md) on the environment. It forwards audio to OpenAI, Grok, OpenRouter or ElevenLabs.

**Clean up transcripts** sends the transcript and surrounding draft to a [text generation model](./text-generation.md), even after local dictation. Leave it off to avoid that extra request.

## Send a recording

Enable **Raw audio** for compatible models. Recordings can upload as soon as attached, skip transcription and remain in sent messages. Other models still dictate. Codex needs a CLI connection for audio. [Antigravity](./providers-antigravity.md#skills-and-attachments) allows 20 MiB per audio file. Audio-capable ACP agents receive up to 10 MiB of WAV per message.

## Troubleshooting

Under **Settings → Voice → Advanced**, use **Test microphone** for local playback, check microphone priority and choose **Models → Use model** after downloading. Add unusual terms to your dictionary. To hide the microphone turn off both transcription and raw audio, or disable **Enable dictation** on mobile.

## Make a voice call

On web or desktop, a call sends your words as messages automatically. Other people near the microphone can send messages too. Use headphones if the microphone picks up replies.

You don't need to set anything up first. Until you choose **Transcribe with**, a call transcribes on this computer and keeps that choice. While **Speech provider** is **Off**, it reads replies with a system voice that runs on your device and leaves the setting alone. If the device has no such voice, replies appear only as text. For better local English calls, download Parakeet Unified English and Kokoro in **Settings → Voice**.

1. Open a new chat in a project or use an existing chat. Select the model you want to do the work. In a new chat, leave the composer empty.
2. Click **Voice call** beside the microphone. To use a faster model for conversation, choose one from the same provider.
3. Click **Start call**. If a local model is missing, download it from the call menu and click **Start call** again.
4. Speak English and pause for half a second to send. A minute of continuous speech also starts a new message.

Starting a call in a new project chat creates a thread even if you hang up without speaking. If the chat needs a new worktree or a workspace choice, your first message starts the thread instead. The call prepares local speech models while you speak. You may hear a short wait message before the first answer.

The call asks the model to put a short summary in the first sentence. You hear that sentence while the full reply stays in chat. Use **Read aloud** on the reply to hear the details. Speak over a reply to stop playback. If you ask another question before a reply arrives, the earlier reply stays in chat without playing aloud.

With a provider that supports T3 delegation, try saying "Start a background task to check the build log." "Yep, I'll get on that" means T3 received your request. Listen for the model to confirm that the task started or explain what went wrong. You can ask another question while the task runs and still hear the result when it arrives. Open **Tasks** to check progress.

Click **End call** or leave the thread to stop the microphone and playback. A request for approval, input or a secret also ends the call. Enter secrets only in the secure prompt. Background tasks keep running. You can stop them in the thread.
