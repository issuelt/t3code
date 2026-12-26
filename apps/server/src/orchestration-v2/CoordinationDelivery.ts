import {
  type EnvironmentId,
  type ThreadId,
  type MessageId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import { isHomeThreadId } from "@t3tools/contracts/home";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as Schema from "effect/Schema";

export class CoordinationResultDeferred extends Schema.TaggedError<CoordinationResultDeferred>()(
  "CoordinationResultDeferred",
  { sourceRunId: RunId },
) {}

/**
 * A restart cuts a run and continues it as a new run. The cut run's inputs belong to
 * the chain; the continuation prompts the server wrote do not.
 */
export function restartChain(
  runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "userMessageId" | "restartContinuationOfRunId">
  >,
  runId: RunId,
) {
  const runIds: Array<RunId> = [runId];
  const continuationMessageIds = new Set<MessageId>();
  let current = runs.find((run) => run.id === runId);
  while (current?.restartContinuationOfRunId !== undefined) {
    const previousRunId: RunId = current.restartContinuationOfRunId;
    if (runIds.includes(previousRunId)) break;
    continuationMessageIds.add(current.userMessageId);
    runIds.push(previousRunId);
    current = runs.find((run) => run.id === previousRunId);
  }
  return { runIds, continuationMessageIds };
}

type Message = Pick<OrchestrationV2ConversationMessage, "id" | "coordination">;
/** Turn item types that record tool work; a completed one after a send makes the send mid-job. */
export const coordinationToolItemTypes = [
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "subagent",
  "web_search",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

type ToolItem = Pick<OrchestrationV2TurnItem, "type" | "status" | "ordinal"> & {
  readonly toolName?: string | null;
  readonly input?: unknown;
};

/**
 * The requester the run chain's final tool work messaged with a completed `t3_thread_send`, as
 * `{ threadId, environmentId? }`. A send followed by any other completed tool item was a mid-job
 * message, so it answers nobody. Items are ordered by their projection ordinal.
 */
function finalSendTarget(toolItems: ReadonlyArray<ToolItem>) {
  const last = toolItems
    .filter(({ status }) => status === "completed")
    .reduce<ToolItem | undefined>(
      (latest, item) => (latest === undefined || item.ordinal >= latest.ordinal ? item : latest),
      undefined,
    );
  if (last?.type !== "dynamic_tool" || resolveT3McpToolId(last.toolName) !== "t3_thread_send") {
    return undefined;
  }
  if (typeof last.input !== "object" || last.input === null) return undefined;
  return last.input as {
    readonly threadId?: unknown;
    readonly environmentId?: unknown;
    readonly replyToMessageId?: unknown;
  };
}

/**
 * Whether the run chain's final tool work was a completed `t3_thread_send` to `requester`, which
 * then has its answer. A send that names no environment acts in the run's own; its thread id
 * stands for the requester there.
 */
function answeredBySend(
  toolItems: ReadonlyArray<ToolItem>,
  requester: { readonly environmentId: string; readonly threadId: string },
  requestMessageId: MessageId,
) {
  const target = finalSendTarget(toolItems);
  return (
    target !== undefined &&
    target.threadId === requester.threadId &&
    (target.replyToMessageId === undefined || target.replyToMessageId === requestMessageId) &&
    (target.environmentId === undefined || target.environmentId === requester.environmentId)
  );
}

/**
 * Home groups requests from its turn. Other steered requests get individual replies. A
 * requester whose `t3_thread_send` was the run chain's last completed tool work has its answer and
 * gets none. Home always gets the run's own answer: it can ask or report more than the send did.
 */
export function requestResults(input: {
  readonly messages: ReadonlyArray<Message>;
  readonly steered?: ReadonlySet<MessageId>;
  readonly sourceRunId: RunId;
  readonly failed?: boolean;
  readonly text: string;
  /** The run chain's tool items; the last completed one decides whether a send was the answer. */
  readonly toolItems: ReadonlyArray<ToolItem>;
}) {
  const byRequester = new Map<
    string,
    {
      readonly requester: NonNullable<
        Extract<Message["coordination"], { kind: "request" }>
      >["requester"];
      readonly ids: Array<MessageId>;
    }
  >();
  for (const message of input.messages) {
    if (message.coordination?.kind !== "request") continue;
    const { requester } = message.coordination;
    // A steer shares somebody else's turn. Its answer is addressed by message id.
    const separate = input.steered?.has(message.id) && !isHomeThreadId(requester.threadId);
    const key = JSON.stringify([
      requester.environmentId,
      requester.threadId,
      separate ? message.id : null,
    ]);
    const group = byRequester.get(key);
    if (group) group.ids.push(message.id);
    else byRequester.set(key, { requester, ids: [message.id] });
  }
  return [...byRequester.values()].flatMap(({ requester, ids }) => {
    const requestMessageId = ids.at(-1)!;
    const home = isHomeThreadId(requester.threadId);
    if (!home && answeredBySend(input.toolItems, requester, requestMessageId)) return [];
    return [
      {
        requester,
        requestMessageId,
        ...(home && ids.length > 1 ? { requestMessageIds: ids } : {}),
        sourceRunId: input.sourceRunId,
        text: input.text,
      },
    ];
  });
}

export function requestOutcome(input: {
  readonly title: string;
  readonly status: string;
  readonly request: string;
  readonly cancelledInQueue: boolean;
  readonly separateReply: boolean;
  readonly text: string;
}) {
  const excerpt = (value: string) => {
    const line = value.replace(/\s+/gu, " ").trim();
    return JSON.stringify(line.length > 80 ? line.slice(0, 79) + "…" : line);
  };
  if (input.cancelledInQueue) {
    return `Thread ${excerpt(input.title)} cancelled your queued request ${excerpt(input.request)}. It was never read.`;
  }
  // A direct reply uses the same durable command id and wins over this fallback. Do not
  // forward the answer to another thread's task as if it were the answer to this request.
  if (input.separateReply) {
    return `Thread ${excerpt(input.title)} ended (${input.status}) without a separate reply to ${excerpt(input.request)}.`;
  }
  return input.text;
}

export function isCoordinationRun(
  messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "role" | "coordination">>,
) {
  const inputs = messages.filter((message) => message.role === "user");
  return (
    inputs.length > 0 &&
    inputs.every(
      (message) =>
        message.coordination?.kind === "request" ||
        (message.coordination?.kind === "response" &&
          message.coordination.owner === "coordination"),
    )
  );
}

// A worker can finish an assistant message and then fail. Its last text is not the outcome.
export function homeFailure(source: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  return `Worker failed. See ${formatThreadLink(source, "source thread")} for details.`;
}

/**
 * Whether a reply asks anything: a question mark outside code, comments and links. Agents are told
 * to signal a question to Home, but one that forgets would otherwise wait unheard. It errs toward
 * waking Home, so a question the reply answers itself counts too.
 */
export function asksQuestion(text: string) {
  const prose = text
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[`~]*[ \t]*$/gm, " ")
    .replace(/(`+)[^`\n]+\1/g, " ")
    .replace(/<!--[\s\S]*?--!?>/g, " ")
    // A question mark that ends a link belongs to the sentence.
    .replace(/[a-z][\w+.-]*:\/\/\S+/gi, (url) => (/[?\uFF1F]\W*$/u.test(url) ? "?" : " "));
  return /[?\uFF1F]/u.test(prose);
}

/** A run stopped midway can end on "Starting the migration.", which reads like progress. */
export const cutShort = (status: string, text: string) =>
  `The run was cut short (${status}).${text === status ? "" : `\n\n${text}`}`;
