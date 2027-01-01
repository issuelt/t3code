import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { createModelSelection, getProviderOptionDescriptors } from "@t3tools/shared/model";
import { isReasoningSelect, selectableProviderOptionChoices } from "../modelTraits.ts";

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

export function requestsBackgroundWork(text: string) {
  const request = text.replace(/^(?:(?:hey|okay|please|can you|could you|would you)[, ]+)+/iu, "");
  return (
    /^(?:start|run|launch|create|kick off|queue|send|delegate) (?:a |the |this |that )?(?:[\w-]+[ -](?:seconds?|minutes?|hours?) )?background (?:job|task)\b/iu.test(
      request,
    ) ||
    (/^(?:check|do|run|start|work|look|find|fix|build|test|put|send|review|read|research)\b/iu.test(
      request,
    ) &&
      /\b(?:in|to) the background\b/iu.test(request))
  );
}

export function callSummary(text: string, streaming = false) {
  const limit = 200;
  const lead = text.slice(0, limit);
  for (const match of lead.matchAll(/[.!?]["'”’)\]]*(?=\s|$)|\n/gu)) {
    const sentence = lead.slice(0, match.index + match[0].length).trimEnd();
    if (/\b(?:Mr|Mrs|Ms|Dr|Prof|e\.g|i\.e)\.$/u.test(sentence)) continue;
    if (sentence === lead && (text.length > lead.length || (streaming && /\d\.$/u.test(sentence))))
      break;
    return sentence;
  }
  if (!streaming) return text.length <= limit ? text : "I've put the full answer in chat.";
}

type TurnItem = OrchestrationV2ThreadProjection["turnItems"][number];
type AnswerItem = Pick<
  Extract<TurnItem, { type: "assistant_message" }>,
  | "type"
  | "nativeItemRef"
  | "messageId"
  | "runId"
  | "text"
  | "streaming"
  | "status"
  | "phase"
  | "delivery"
>;
type CallProjection = {
  turnItems?: readonly (
    | AnswerItem
    | Pick<Exclude<TurnItem, { type: "assistant_message" }>, "type">
  )[];
  messages: readonly Pick<
    OrchestrationV2ThreadProjection["messages"][number],
    "runId" | "id" | "role" | "text" | "streaming" | "delegatedCompletion" | "context"
  >[];
  runs: readonly Pick<
    OrchestrationV2ThreadProjection["runs"][number],
    "id" | "userMessageId" | "status"
  >[];
};

export function callReplies(
  say: (text: string, started?: () => void) => void,
  onSilentEnd?: () => void,
) {
  const sent = new Set<MessageId>();
  const callRuns = new Set<RunId>();
  const mixedRuns = new Set<RunId>();
  const spoken = new Set<RunId>();
  const pendingSummaries = new Set<RunId>();
  let latest: MessageId | undefined;
  let awaitingAnswer = false;
  let paused = false;
  let snapshot: CallProjection | undefined;
  return {
    sent(id: MessageId) {
      latest = id;
      awaitingAnswer = true;
      sent.add(id);
    },
    interrupt() {
      paused = true;
      // A summary queued behind another answer has not necessarily reached the player.
      for (const run of pendingSummaries) spoken.delete(run);
      pendingSummaries.clear();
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
      const eligible = (run: RunId | null): run is RunId =>
        !!run &&
        !spoken.has(run) &&
        !mixedRuns.has(run) &&
        (results.has(run) || (callRuns.has(run) && roots.get(run) === latest));
      const items = new Map<MessageId, AnswerItem>();
      const streams = new Map<RunId, string>();
      for (const item of projection.turnItems ?? []) {
        if (item.type !== "assistant_message" || !eligible(item.runId)) continue;
        items.set(item.messageId, item);
        // A streamed final answer can precede its conversation message.
        if (
          item.status === "running" &&
          item.streaming &&
          item.phase === "final_answer" &&
          !item.delivery
        )
          streams.set(item.runId, item.text);
      }
      const answers = new Map<RunId, { text: string; sentByTool: boolean }>();
      for (const message of projection.messages) {
        const run = message.runId;
        if (message.role !== "assistant" || !eligible(run) || !message.text.trim()) continue;
        const item = items.get(message.id);
        if (
          item?.delivery === "async" ||
          item?.phase === "commentary" ||
          item?.phase === "partial_answer" ||
          (item && item.status !== "completed" && item.status !== "running")
        )
          continue;
        if (message.streaming && item?.phase === "final_answer" && item.status === "running")
          streams.set(run, message.text);
        else if (!message.streaming) {
          // SendUserMessage assigns the tool result a :message ID and closes
          // with a reference. Other final_answer segments can be superseded.
          const sentByTool =
            item?.phase === "final_answer" &&
            item.nativeItemRef?.nativeId?.endsWith(":message") === true;
          if (item?.phase === "final_answer" || !answers.get(run)?.sentByTool)
            answers.set(run, { text: message.text, sentByTool });
        }
      }
      for (const { id: run, status } of projection.runs) {
        if (!eligible(run)) continue;
        const parent = results.get(run);
        if (parent && !callRuns.has(parent)) continue;
        let text: string | undefined;
        if (status === "failed") {
          text = parent
            ? "I couldn't get the task result, please check the chat."
            : "I couldn't finish that request, please check the chat.";
        } else if (status === "completed") {
          text = answers.get(run)?.text;
        } else if (status === "running") {
          const stream = streams.get(run);
          if (!stream) continue;
          text = callSummary(stream, true);
          // Leave Markdown intact until the reader can apply code and math settings.
          if (
            text &&
            (!/^[\p{L}\p{N}][\p{L}\p{N} ,.!?;:'"’()-]*$/u.test(text) ||
              /^\d+[.)](?:\s|$)/u.test(text))
          )
            continue;
        }
        if (
          !parent &&
          awaitingAnswer &&
          (text ||
            status === "completed" ||
            status === "interrupted" ||
            status === "cancelled" ||
            status === "rolled_back")
        ) {
          awaitingAnswer = false;
          if (!text) onSilentEnd?.();
        }
        if (!text) continue;
        spoken.add(run);
        if (parent) pendingSummaries.add(run);
        say(text, parent ? () => pendingSummaries.delete(run) : undefined);
      }
    },
    owns(run: RunId | null) {
      return run !== null && callRuns.has(run);
    },
  };
}
