import {
  type ChatAttachment,
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

import { hasClaudeSkillMention } from "../provider/Drivers/ClaudeSkillDispatch.ts";
import { isNativeMaintenanceCommand } from "@t3tools/contracts/orchestrationV2";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { withMessageReferences } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isProviderCommand } from "./runOutput.ts";
import { withSenderNoteFor } from "@t3tools/provider-core/server/agentMessageLabel";

type PromptPart = Parameters<typeof withSenderNoteFor>[0] &
  Pick<OrchestrationV2ConversationMessage, "text" | "context" | "createdBy">;

const promptPartText = (
  part: PromptPart,
  recipientThreadId: OrchestrationV2Run["threadId"],
  previousCreatedBy: PromptPart["createdBy"] | undefined,
) => {
  const text = withSenderNoteFor(
    part,
    projectComposerContextForProvider({
      text: part.text,
      records: part.context?.records ?? [],
    }),
    recipientThreadId,
  );
  return part.createdBy === "user" && previousCreatedBy === "agent"
    ? `User message:\n${text}`
    : text;
};

type JoiningMessage = Pick<
  OrchestrationV2ConversationMessage,
  "text" | "attachments" | "context" | "notification" | "askingProviderThreadId" | "idleCompaction"
> & { readonly delegatedCompletion?: unknown } & Pick<
    OrchestrationV2Run,
    "freshContext" | "outputSchema"
  >;

const canJoinPrompt = (
  message: Pick<JoiningMessage, "text" | "attachments" | "notification" | "delegatedCompletion">,
) =>
  message.delegatedCompletion === undefined &&
  message.notification === undefined &&
  !isSlashCommand(message) &&
  !isProviderCommand(message);

/** Whether a waiting message may join another message's turn; the rest wait for one of their own. */
export const canJoinTurn = (
  message: JoiningMessage,
  /** The turn's provider. */
  driver: ProviderAdapterSessionRuntime["driver"],
): boolean =>
  canJoinPrompt(message) &&
  message.askingProviderThreadId === undefined &&
  message.idleCompaction === undefined &&
  // A call plays each answer by itself.
  message.context?.voiceCall === undefined &&
  message.freshContext !== true &&
  message.outputSchema === undefined &&
  // Claude expands one skill per message, so a steer naming one keeps its own turn.
  !(driver === "claudeAgent" && hasClaudeSkillMention(message.text));

/**
 * The queued messages `targetRunId`'s turn may take, in order. A held one waits for the person.
 * What was sent after a waiting /clear belongs to the new conversation.
 */
export const steersWaitingFor = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  targetRunId: OrchestrationV2Run["id"],
): ReadonlyArray<OrchestrationV2Run> => {
  const steers: Array<OrchestrationV2Run> = [];
  for (const run of runs
    .filter((run) => run.status === "queued" && run.queueHeld !== true)
    .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal))) {
    if (run.steerWhenReadyRunId === targetRunId) steers.push(run);
    else if (run.deliverWhenReady === true && run.freshContext === true) break;
  }
  return steers;
};

/** Whether the turn `message` starts may take other messages at all. */
export const startsJoinableTurn = (
  run: Pick<OrchestrationV2Run, "freshContext">,
  message: Pick<
    OrchestrationV2ConversationMessage,
    "text" | "attachments" | "context" | "scheduledTaskId"
  >,
): boolean =>
  !isNativeMaintenanceCommand(message) &&
  // A call plays each answer by itself.
  message.context?.voiceCall === undefined &&
  // A scheduled fresh run is a side conversation.
  !(run.freshContext === true && message.scheduledTaskId !== undefined);

/** Adds the queued steers waiting for `run` to its first prompt, in order, while they fit. */
export const joinWaitingSteers = Effect.fn("ProviderTurnStartService.joinWaitingSteers")(
  function* (input: {
    readonly run: OrchestrationV2Run;
    readonly providerMessage: OrchestrationV2ConversationMessage;
    readonly promptText: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly session: ProviderAdapterSessionRuntime;
  }) {
    const { run, session } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const steers: Array<{
      readonly queued: OrchestrationV2Run;
      readonly message: OrchestrationV2ConversationMessage;
    }> = [];
    let { promptText, attachments } = input;
    if (!canJoinPrompt(input.providerMessage)) return { steers, promptText, attachments };
    const { thread, runs } = yield* store.getThreadRecords(run.threadId, ["runs"], {
      runStatuses: ["queued"],
    });
    const waiting = steersWaitingFor(runs, run.id);
    if (waiting.length === 0) return { steers, promptText, attachments };
    const messages = yield* store.getMessagesById(
      run.threadId,
      waiting.map((queued) => queued.userMessageId),
    );
    let previous = input.providerMessage;
    for (const queued of waiting) {
      const message = messages.get(queued.userMessageId);
      if (
        message === undefined ||
        !canJoinTurn({ ...queued, ...message }, session.driver) ||
        !modelSelectionsEqual(
          (message.followsThreadSelection === true ? thread : queued).modelSelection,
          run.modelSelection,
        )
      )
        break;
      const text = promptPartText(
        withMessageReferences(message, session, false),
        run.threadId,
        previous.createdBy,
      );
      const joined = [promptText, text].filter((part) => part !== "").join("\n\n");
      const files = [...attachments, ...message.attachments];
      if (
        joined.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS ||
        getProviderAttachmentLimitError(files) !== undefined
      )
        break;
      promptText = joined;
      attachments = files;
      previous = message;
      steers.push({ queued, message });
    }
    return { steers, promptText, attachments };
  },
);

export const restartSteerPrompt = Effect.fn("ProviderTurnStartService.restartSteerPrompt")(
  function* (input: {
    readonly attempt: OrchestrationV2RunAttempt;
    readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly providerMessage: OrchestrationV2ConversationMessage;
    readonly manualResume: boolean;
    readonly session: ProviderAdapterSessionRuntime;
  }) {
    const { attempt, providerMessage } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    // Read after the interrupt settles so late receipts from the previous turn are visible.
    const carriedSteers =
      attempt.reason === "steering_restart" &&
      input.session.supportsRestartSteerReceipts?.() === true &&
      !input.manualResume &&
      !isSlashCommandMessage(providerMessage) &&
      !isProviderCommand(providerMessage) &&
      input.attempts.some(
        (previous) =>
          previous.runId === attempt.runId &&
          previous.attemptOrdinal === attempt.attemptOrdinal - 1 &&
          previous.providerInstanceId === attempt.providerInstanceId &&
          previous.providerThreadId === attempt.providerThreadId,
      )
        ? (yield* store.getThreadRecords(providerMessage.threadId, ["turnItems"], {
            turnItemTypes: ["user_message"],
            turnItemStatuses: ["pending"],
            turnItemRunIds: [attempt.runId],
          })).turnItems
            .flatMap((item) =>
              item.type === "user_message" &&
              item.providerThreadId === attempt.providerThreadId &&
              item.messageId !== providerMessage.id &&
              !item.textOmitted &&
              !isSlashCommandMessage({ role: "user", text: item.text }) &&
              (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
                ? [withMessageReferences(item, input.session, false)]
                : [],
            )
            .toSorted((a, b) => a.ordinal - b.ordinal)
        : [];
    const promptMessages = [...carriedSteers, providerMessage];
    const promptText = promptMessages
      .map((part, index) =>
        promptPartText(part, providerMessage.threadId, promptMessages[index - 1]?.createdBy),
      )
      .join("\n\n");
    const promptAttachments = promptMessages.flatMap((part) => part.attachments);
    return {
      promptText,
      promptAttachments,
      carriedSteerMessageIds: carriedSteers.map((steer) => steer.messageId),
    };
  },
);
