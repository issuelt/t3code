/**
 * What Home hears about the threads it watches, worked out from one look at an environment's
 * threads: this server's own shells, or a linked environment's thread list.
 */
import {
  EnvironmentId,
  RunId,
  type RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { isHomeThreadId } from "@t3tools/contracts/home";
import type { HomeSettings } from "@t3tools/contracts/homeSettings";
import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadListRow } from "@t3tools/contracts/orchestratorMcp";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

const HomeWatchEventKind = Schema.Literals([
  "completed",
  "failed",
  "question",
  "approval",
  // The thread was settled or archived; its watch ends without waking Home.
  "ended",
]);
/** One change in a watched thread, batched into a report that wakes Home. */
export const HomeWatchEvent = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  threadId: ThreadId,
  title: Schema.String.check(Schema.isMaxLength(300)),
  captain: Schema.optional(Schema.Boolean),
  kind: HomeWatchEventKind,
  runId: Schema.optional(RunId),
  attentionKeys: Schema.optional(Schema.Array(Schema.String)),
  /**
   * When the completed run started, not when it was queued. Home skips the completion if the
   * thread messaged Home since then, because a send made while the run waited in the queue
   * belongs to the run before it.
   */
  runStartedAt: Schema.optional(Schema.String),
});
export type HomeWatchEvent = typeof HomeWatchEvent.Type;

/** A listed thread as one look at its environment shows it. */
export interface WatchedThreadView {
  readonly threadId: ThreadId;
  readonly title: string;
  /** What needs Home now, each request or failed run by a key that stays the same across looks. */
  readonly attention: {
    readonly kind: "approval" | "question" | "failed";
    readonly keys: ReadonlyArray<string>;
  } | null;
  /** Approvals take priority, but do not resolve an earlier question on a side chat. */
  readonly waitingQuestions?: readonly string[];
  /** The latest run, once it completed with nothing left running for it. */
  readonly completed: {
    readonly runId: RunId;
    readonly startedAt?: string;
    readonly userParticipated: boolean;
  } | null;
  readonly ended: boolean;
}

export interface WatchedThreadState {
  readonly threadId: ThreadId;
  readonly title: string;
  /** The requests or failure already reported, as `kind:key`. */
  readonly attention: ReadonlyArray<string> | null;
  readonly completion: RunId | null;
  readonly ended: boolean;
  /** Set once a launch watch added after start-up has been compared with an empty state. */
  readonly launchSeen: boolean;
}

export const homeWatchKey = (environmentId: string, threadId: string) =>
  `${environmentId}\u0000${threadId}`;

const UNSEEN = { attention: null, completion: null, ended: false };

const attentionKeys = ({ kind, keys }: NonNullable<WatchedThreadView["attention"]>) =>
  keys.map((key) => `${kind}:${key}`);

/** A thread's place in its tree and its own pending requests, from a shell or a list item. */
interface RequestingThread {
  readonly threadId: ThreadId;
  readonly parentThreadId: ThreadId | null;
  readonly sideChat: boolean;
  /** A listed thread keeps its requests; a subagent's or side chat's go to its parent. */
  readonly listed: boolean;
  readonly approvals: ReadonlyArray<string>;
  readonly questions: ReadonlyArray<string>;
}

/**
 * Requests children roll up to a listed thread: approvals up the subagent and side chat chain,
 * a side chat's question to its parent. Each is keyed `child@request`, so it stays the same
 * across the parent's runs.
 */
function childRequests(threads: ReadonlyArray<RequestingThread>) {
  const byId = new Map(threads.map((thread) => [thread.threadId, thread]));
  const children = new Map<ThreadId, { approval: Array<string>; question: Array<string> }>();
  const add = (threadId: ThreadId, kind: "approval" | "question", key: string) => {
    let entry = children.get(threadId);
    if (entry === undefined) children.set(threadId, (entry = { approval: [], question: [] }));
    entry[kind].push(key);
  };
  for (const child of threads) {
    if (child.listed) continue;
    const keyOf = (id: string) => `${child.threadId}@${id}`;
    if (child.sideChat && child.parentThreadId !== null) {
      for (const id of child.questions) add(child.parentThreadId, "question", keyOf(id));
    }
    let current: RequestingThread | undefined = child;
    const seen = new Set<ThreadId>([child.threadId]);
    while (child.approvals.length > 0 && current !== undefined && !current.listed) {
      const nextId: ThreadId | null = current.parentThreadId;
      if (nextId === null || seen.has(nextId)) break;
      seen.add(nextId);
      for (const id of child.approvals) add(nextId, "approval", keyOf(id));
      current = byId.get(nextId);
    }
  }
  return children;
}

const viewFor = (input: {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly approvals: ReadonlyArray<string>;
  readonly questions: ReadonlyArray<string>;
  readonly failedRunId: RunId | null;
  readonly completed: WatchedThreadView["completed"];
  readonly ended: boolean;
}): WatchedThreadView => ({
  threadId: input.threadId,
  title: input.title,
  attention:
    input.approvals.length > 0
      ? { kind: "approval", keys: input.approvals }
      : input.questions.length > 0
        ? { kind: "question", keys: input.questions }
        : input.failedRunId !== null
          ? { kind: "failed", keys: [input.failedRunId] }
          : null,
  ...(input.approvals.length && input.questions.length
    ? { waitingQuestions: input.questions }
    : {}),
  completed: input.completed,
  ended: input.ended,
});

type PendingRequest = NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>;

/** A shell's own pending request, as the approval or question Home hears it as. */
const ownRequests = (request: PendingRequest | null) =>
  request === null || request.kind === "auth_refresh"
    ? { approvals: [], questions: [] }
    : request.kind === "user_input"
      ? { approvals: [], questions: [request.id] }
      : { approvals: [request.id], questions: [] };

export const userParticipated = (shell: OrchestrationV2ThreadShell) =>
  shell.latestRunStartedByUser === true ||
  (shell.latestRunStartedAt != null &&
    shell.latestUserAuthoredMessageAt != null &&
    DateTime.toEpochMillis(shell.latestUserAuthoredMessageAt) >=
      DateTime.toEpochMillis(shell.latestRunStartedAt));

/** Views of this server's listed threads from its shells, subagents and side chats rolled up. */
export function shellViews(shells: ReadonlyArray<OrchestrationV2ThreadShell>) {
  const threads = shells.map((shell) => ({
    shell,
    threadId: shell.id,
    parentThreadId: shell.lineage.parentThreadId,
    sideChat: shell.lineage.sideChat === true,
    listed: isListedThreadLineage(shell.lineage),
    ...ownRequests(shell.pendingRuntimeRequest),
  }));
  const children = childRequests(threads);
  return threads.flatMap(({ shell, listed, approvals, questions }) => {
    if (!listed || isHomeThreadId(shell.id)) return [];
    const rolled = children.get(shell.id);
    const idle = shell.activityRunStatus == null;
    const completed =
      idle &&
      shell.status === "completed" &&
      shell.latestRunId !== null &&
      shell.latestRunStopRequested !== true &&
      !backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []);
    return [
      viewFor({
        threadId: shell.id,
        title: shell.title,
        approvals: [...approvals, ...(rolled?.approval ?? [])],
        questions: [...questions, ...(rolled?.question ?? [])],
        failedRunId: idle && shell.status === "failed" ? shell.latestRunId : null,
        completed:
          completed && shell.latestRunId !== null
            ? {
                runId: shell.latestRunId,
                ...(shell.latestRunStartedAt == null
                  ? {}
                  : { startedAt: DateTime.formatIso(shell.latestRunStartedAt) }),
                userParticipated: userParticipated(shell),
              }
            : null,
        ended: shell.archivedAt !== null || shell.settledOverride === "settled",
      }),
    ];
  });
}

/** A thread's pending requests in a linked environment, as `t3_pending_request` lists them. */
export interface ListedRequests {
  readonly questions: ReadonlyArray<RuntimeRequestId>;
  readonly approvals: ReadonlyArray<RuntimeRequestId>;
}

/**
 * `isListedThreadLineage` for a list item. A linked environment that predates `sideChat` lists
 * its side chats as forks.
 */
const isListedItem = (item: OrchestratorMcpThreadListRow) =>
  item.relationshipToParent !== "subagent" && item.sideChat !== true;

/**
 * Views of a linked environment's listed threads from its thread list. A thread there that
 * waits names its requests only when asked, so `requests` holds what each waiting one listed.
 */
export function listViews(
  items: ReadonlyArray<OrchestratorMcpThreadListRow>,
  requests: ReadonlyMap<ThreadId, ListedRequests>,
) {
  const threads = items.map((item) => ({
    item,
    threadId: item.threadId,
    parentThreadId: item.parentThreadId ?? null,
    sideChat: item.sideChat === true,
    listed: isListedItem(item),
    approvals: requests.get(item.threadId)?.approvals ?? [],
    questions: requests.get(item.threadId)?.questions ?? [],
  }));
  const children = childRequests(threads);
  return threads.flatMap(({ item, listed, approvals, questions }) => {
    if (!listed || isHomeThreadId(item.threadId)) return [];
    const rolled = children.get(item.threadId);
    return [
      viewFor({
        threadId: item.threadId,
        title: item.title,
        approvals: [...approvals, ...(rolled?.approval ?? [])],
        questions: [...questions, ...(rolled?.question ?? [])],
        failedRunId: item.status === "failed" ? (item.latestRunId ?? null) : null,
        completed:
          item.status === "completed" && item.latestRunId != null
            ? {
                runId: item.latestRunId,
                ...(item.latestRunStartedAt == null ? {} : { startedAt: item.latestRunStartedAt }),
                userParticipated:
                  item.latestRunStartedByUser === true || item.latestRunUserParticipated === true,
              }
            : null,
        ended: item.settled ?? item.settledAt != null,
      }),
    ];
  });
}

/**
 * Compares one environment's live list of listed threads with what was seen before. A new manual watch
 * ignores history but still reports pending approvals. A watched thread missing from a
 * `complete` list was settled, archived or deleted, and its watch ends.
 */
export function diffWatchedThreads(input: {
  readonly environmentId: EnvironmentId;
  readonly label: string | undefined;
  readonly previous: ReadonlyMap<ThreadId, WatchedThreadState>;
  readonly views: ReadonlyArray<WatchedThreadView>;
  readonly home: HomeSettings;
  readonly knownWatchKeys: ReadonlySet<string>;
  /** False when the list stopped short, so a thread missing from it proves nothing. */
  readonly complete?: boolean;
}): { readonly next: Map<ThreadId, WatchedThreadState>; readonly events: Array<HomeWatchEvent> } {
  const watches = new Map(
    input.home.watches
      .filter((watch) => watch.environmentId === input.environmentId)
      .map((watch) => [watch.threadId, watch]),
  );
  const present = new Set<ThreadId>();
  const next = new Map<ThreadId, WatchedThreadState>();
  const events: Array<HomeWatchEvent> = [];
  const eventBase = (state: WatchedThreadState) => ({
    environmentId: input.environmentId,
    threadId: state.threadId,
    title: state.title.slice(0, 300),
    ...(input.label === undefined ? {} : { environmentLabel: input.label.slice(0, 200) }),
  });
  for (const view of input.views) {
    present.add(view.threadId);
    const watch = watches.get(view.threadId);
    if (!input.home.watchAll && watch === undefined) continue;
    const key = homeWatchKey(input.environmentId, view.threadId);
    const fresh = watch?.reason === "launched" && !input.knownWatchKeys.has(key);
    const seen = input.previous.get(view.threadId);
    const pendingApproval =
      watch?.reason === "requested" && view.attention?.kind === "approval" && !view.ended;
    const prior =
      (fresh && seen?.launchSeen !== true) || (pendingApproval && !seen)
        ? UNSEEN
        : (seen ??
          (watch !== undefined &&
          input.knownWatchKeys.has(key) &&
          (watch.reason === "requested" || view.attention !== null)
            ? UNSEEN
            : undefined));
    const attention = view.attention === null ? null : attentionKeys(view.attention);
    const state: WatchedThreadState = {
      threadId: view.threadId,
      title: view.title,
      attention:
        view.waitingQuestions && attention
          ? [
              ...attention,
              ...view.waitingQuestions
                .map((id) => `question:${id}`)
                .filter((key) => seen?.attention?.includes(key)),
            ]
          : attention,
      completion: view.completed?.runId ?? prior?.completion ?? null,
      ended: view.ended,
      launchSeen: fresh,
    };
    next.set(view.threadId, state);
    if (prior === undefined) {
      // A start-up watch whose thread was settled while this server was down.
      if (view.ended && watch !== undefined && input.knownWatchKeys.has(key)) {
        events.push({ ...eventBase(state), kind: "ended" });
      }
      continue;
    }
    if (view.ended) {
      if (!prior.ended && watch !== undefined) events.push({ ...eventBase(state), kind: "ended" });
      continue;
    }
    if (
      view.attention !== null &&
      attention !== null &&
      attention.some((request) => !prior.attention?.includes(request))
    ) {
      events.push({
        ...eventBase(state),
        kind: view.attention.kind,
        ...(view.attention.kind === "failed" ? { runId: RunId.make(view.attention.keys[0]!) } : {}),
        attentionKeys: attention.filter((key) => !prior.attention?.includes(key)).toSorted(),
      });
    } else if (
      view.completed !== null &&
      view.completed.runId !== prior.completion &&
      !view.completed.userParticipated
    ) {
      events.push({
        ...eventBase(state),
        kind: "completed",
        runId: view.completed.runId,
        ...(view.completed.startedAt === undefined
          ? {}
          : { runStartedAt: view.completed.startedAt }),
      });
    }
  }
  // Watched threads missing from the list, and tracked ones while watching everything.
  for (const threadId of new Set([...watches.keys(), ...input.previous.keys()])) {
    if (present.has(threadId)) continue;
    const watch = watches.get(threadId);
    const seen = input.previous.get(threadId);
    const key = homeWatchKey(input.environmentId, threadId);
    if (input.complete === false) {
      if (seen !== undefined) next.set(threadId, seen);
      continue;
    }
    // A watch added after start-up may name a thread the list does not show yet.
    if (watch === undefined || (seen === undefined && !input.knownWatchKeys.has(key))) continue;
    const state = seen ?? { threadId, title: "", ...UNSEEN, launchSeen: false };
    // Keep the ended state until the watch is gone, so it is reported once.
    next.set(threadId, { ...state, ended: true });
    if (!state.ended) events.push({ ...eventBase(state), kind: "ended" });
  }
  return { next, events };
}
