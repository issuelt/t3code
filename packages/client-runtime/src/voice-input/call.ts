import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { createModelSelection, getProviderOptionDescriptors } from "@t3tools/shared/model";
import { isReasoningSelect, selectableProviderOptionChoices } from "../modelTraits.ts";
import type { ReadAloudCall } from "../readAloud.ts";

export function callModel(work: ModelSelection, model: ServerProviderModel | undefined) {
  if (!model) return work;
  const selections = work.model === model.slug ? work.options : undefined;
  const effort =
    model.capabilities &&
    getProviderOptionDescriptors({ caps: model.capabilities, selections }).find(isReasoningSelect);
  const choices = effort ? selectableProviderOptionChoices(effort) : [];
  const low = ["minimal", "low", "small", "light"].find((id) =>
    choices.some((choice) => choice.id === id),
  );
  return createModelSelection(
    work.instanceId,
    model.slug,
    effort && low
      ? [
          ...(selections ?? []).filter((choice) => choice.id !== effort.id),
          { id: effort.id, value: low },
        ]
      : selections,
  );
}

// The capture worklet sends 100 ms of mono audio per frame. Keep the onset before
// the second voiced frame, and measure silence in samples even when the UI stalls.
export function callTurns(
  start: () => void,
  finish: (audio: Float32Array<ArrayBuffer>[]) => void,
  preview?: (audio: Float32Array<ArrayBuffer>[]) => void,
) {
  let frames: Float32Array<ArrayBuffer>[] = [];
  let active = false;
  let voiced = 0;
  let quiet = 0;
  let floor = 0.002;
  return (frame: Float32Array<ArrayBuffer>) => {
    let energy = 0;
    for (const sample of frame) energy += sample * sample;
    const rms = Math.sqrt(energy / frame.length);
    const speech = rms > Math.max(active ? 0.006 : 0.012, floor * 3);
    frames.push(frame);
    if (!active) {
      if (frames.length > 4) frames.shift();
      if (!speech) floor += (rms - floor) * 0.08;
      voiced = speech ? voiced + 1 : 0;
      if (voiced < 2) return;
      active = true;
      start();
    }
    quiet = speech ? 0 : quiet + 1;
    if (quiet === 3) preview?.(frames.slice());
    if (quiet < 5 && frames.length < 600) return;
    const audio = frames;
    frames = [];
    active = false;
    voiced = quiet = 0;
    finish(audio);
  };
}

export function isPlaybackEcho(transcript: string, playback: string) {
  const words = (value: string) =>
    value
      .toLowerCase()
      .match(/[a-z0-9]+/gu)
      ?.join(" ") ?? "";
  const heard = words(transcript);
  return (
    !heard || (heard.includes(" ") && (" " + words(playback) + " ").includes(" " + heard + " "))
  );
}

type TurnItem = OrchestrationV2ThreadProjection["turnItems"][number];
type CallProjection = {
  turnItems?: readonly (
    | Pick<
        Extract<TurnItem, { type: "assistant_message" }>,
        "type" | "messageId" | "runId" | "text" | "streaming" | "status"
      >
    | Pick<Exclude<TurnItem, { type: "assistant_message" }>, "type">
  )[];
  messages: readonly Pick<
    OrchestrationV2ThreadProjection["messages"][number],
    "runId" | "id" | "role" | "text" | "streaming" | "delegatedCompletion" | "context"
  >[];
  runs: readonly Pick<OrchestrationV2ThreadProjection["runs"][number], "id" | "userMessageId">[];
};

export function callReplies(
  say: (text: string, started?: () => void, range?: ReadAloudCall) => void,
) {
  const sent = new Set<MessageId>();
  const callRuns = new Set<RunId>();
  const mixedRuns = new Set<RunId>();
  const offsets = new Map<MessageId, number>();
  const interrupted = new Set<MessageId>();
  const pendingSummaries = new Set<MessageId>();
  let latest: MessageId | undefined;
  let paused = false;
  let snapshot: CallProjection | undefined;
  return {
    sent(id: MessageId) {
      latest = id;
      sent.add(id);
    },
    interrupt() {
      paused = true;
      // A summary queued behind another answer has not necessarily reached the player.
      for (const id of offsets.keys()) {
        if (pendingSummaries.delete(id)) offsets.delete(id);
        else interrupted.add(id);
      }
    },
    resume() {
      paused = false;
      if (snapshot) this.update(snapshot);
    },
    update(projection: CallProjection) {
      snapshot = projection;
      if (paused) return;
      // A steer can arrive before a provider finishes the preceding reply.
      // Only the root can grant playback. Any unrelated input revokes it for
      // the rest of the run, including any jobs it goes on to start.
      const roots = new Map(projection.runs.map((run) => [run.id, run.userMessageId]));
      for (const message of projection.messages) {
        const run = message.runId;
        if (
          run &&
          roots.get(run) === message.id &&
          sent.has(message.id) &&
          message.context?.voiceCall &&
          !mixedRuns.has(run)
        ) {
          callRuns.add(run);
        }
      }
      const results = new Map<RunId, RunId>();
      for (const message of projection.messages) {
        const run = message.runId;
        if (!run || message.role !== "user" || (sent.has(message.id) && message.context?.voiceCall))
          continue;
        const parent = message.delegatedCompletion?.parentRunId;
        if (parent && callRuns.has(parent)) {
          if (roots.get(run) === message.id) results.set(run, parent);
        } else if (callRuns.delete(run) || results.has(run)) {
          mixedRuns.add(run);
        }
      }
      const read = (run: RunId | null, id: MessageId, content: string, streaming: boolean) => {
        if (!run || interrupted.has(id) || mixedRuns.has(run)) return;
        const parent = results.get(run);
        // Keep ownership of older jobs, but never start a superseded spoken reply.
        if (parent ? !callRuns.has(parent) : !callRuns.has(run) || roots.get(run) !== latest)
          return;
        const offset = offsets.get(id) ?? 0;
        const tail = content.slice(offset);
        const end = streaming
          ? (tail.match(/^.*?(?:[.!?]["')\]]*(?=\s|$)|(?<=.{28})[,;:](?=\s))/su)?.[0].length ?? 0)
          : tail.length;
        if (end === 0) return;
        const part = tail.slice(0, end);
        const text = offset === 0 ? part : part.replace(/^[ \t]+/u, "");
        // Only split plain speech. A list marker may still grow a body, and a
        // Markdown fragment can lose the fence or indentation that hides code.
        if (
          streaming &&
          (!/^[\p{L}\p{N}][\p{L}\p{N} ,.!?;:'"’()-]*$/u.test(text) ||
            /^\d+[.)](?:\s|$)/u.test(text))
        )
          return;
        offsets.set(id, offset + end);
        if (!text.trim()) return;
        if (parent && offset === 0) pendingSummaries.add(id);
        // Keep the original Markdown context. Cutting off a prefix can turn
        // inline text into a list that absorbs a following indented code block.
        say(
          content.slice(0, offset + end),
          parent ? () => pendingSummaries.delete(id) : undefined,
          offset > 0
            ? { after: offset }
            : streaming
              ? undefined
              : { ifEmpty: "I can't read this reply aloud. Please check the chat." },
        );
      };
      for (const message of projection.messages) {
        if (message.role === "assistant") {
          read(message.runId, message.id, message.text, message.streaming);
        }
      }
      // Some adapters publish only the turn item until the message settles.
      // Both representations share the same playback offset.
      for (const item of projection.turnItems ?? []) {
        if (item.type === "assistant_message" && item.streaming && item.status === "running") {
          read(item.runId, item.messageId, item.text, true);
        }
      }
    },
    owns(run: RunId | null) {
      return run !== null && callRuns.has(run);
    },
  };
}
