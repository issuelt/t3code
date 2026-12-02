/**
 * What Home hears about the threads it watches, worked out from one look at an environment's
 * threads: this server's own shells, or a linked environment's thread list.
 */
import {
  EnvironmentId,
  type HomeSettings,
  isHomeThreadId,
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
  type OrchestratorMcpThreadListItem,
  RunId,
  type RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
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
  kind: HomeWatchEventKind,
  runId: Schema.optional(RunId),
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
  /** The latest run, once it completed with nothing left running for it. */
  readonly completed: {
    readonly runId: RunId;
    readonly startedAt?: string;
    readonly startedByUser: boolean;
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

/** Requests a child rolls up to a listed thread: approvals up its chain, a side chat's question to its parent. */
type ChildRequests = Map<ThreadId, { approval: Array<string>; question: Array<string> }>;

const addChildRequest = (
  requests: ChildRequests,
  threadId: ThreadId,
  kind: "approval" | "question",
  key: string,
) => {
  let entry = requests.get(threadId);
  if (entry === undefined) requests.set(threadId, (entry = { approval: [], question: [] }));
  entry[kind].push(key);
};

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
  completed: input.completed,
  ended: input.ended,
});

type PendingRequest = NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>;

const requestKind = (request: PendingRequest | null) =>
  request === null || request.kind === "auth_refresh"
    ? null
    : request.kind === "user_input"
      ? ("question" as const)
      : ("approval" as const);

/** Views of this server's listed threads from its shells, subagents and side chats rolled up. */
export function shellViews(shells: ReadonlyArray<OrchestrationV2ThreadShell>) {
  const byId = new Map(shells.map((shell) => [shell.id, shell]));
  const children: ChildRequests = new Map();
  for (const child of shells) {
    const request = child.pendingRuntimeRequest;
    const kind = requestKind(request);
    if (request === null || kind === null) continue;
    const key = `${child.id}@${request.id}`;
    const parentId = child.lineage.parentThreadId;
    if (kind === "question") {
      if (child.lineage.sideChat === true && parentId !== null) {
        addChildRequest(children, parentId, "question", key);
      }
      continue;
    }
    let current: OrchestrationV2ThreadShell | undefined = child;
    const seen = new Set<ThreadId>([child.id]);
    while (current !== undefined && !isListedThreadLineage(current.lineage)) {
      const nextId: ThreadId | null = current.lineage.parentThreadId;
      if (nextId === null || seen.has(nextId)) break;
      seen.add(nextId);
      addChildRequest(children, nextId, "approval", key);
      current = byId.get(nextId);
    }
  }
  return shells.flatMap((shell): ReadonlyArray<WatchedThreadView> => {
    if (!isListedThreadLineage(shell.lineage) || isHomeThreadId(shell.id)) return [];
    const kind = requestKind(shell.pendingRuntimeRequest);
    const own = shell.pendingRuntimeRequest?.id;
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
        approvals: [
          ...(kind === "approval" && own !== undefined ? [own] : []),
          ...(rolled?.approval ?? []),
        ],
        questions: [
          ...(kind === "question" && own !== undefined ? [own] : []),
          ...(rolled?.question ?? []),
        ],
        failedRunId: idle && shell.status === "failed" ? shell.latestRunId : null,
        completed:
          completed && shell.latestRunId !== null
            ? {
                runId: shell.latestRunId,
                ...(shell.latestRunStartedAt == null
                  ? {}
                  : { startedAt: DateTime.formatIso(shell.latestRunStartedAt) }),
                startedByUser: shell.latestRunStartedByUser === true,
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
 * Views of a linked environment's listed threads from its thread list. A thread there that
 * waits names its requests only when asked, so `requests` holds what each waiting one listed.
 */
export function listViews(
  items: ReadonlyArray<OrchestratorMcpThreadListItem>,
  requests: ReadonlyMap<ThreadId, ListedRequests>,
) {
  const byId = new Map(items.map((item) => [item.threadId, item]));
  const children: ChildRequests = new Map();
  for (const child of items) {
    if (child.relationshipToParent !== "subagent") continue;
    const approvals = requests.get(child.threadId)?.approvals ?? [];
    let current: OrchestratorMcpThreadListItem | undefined = child;
    const seen = new Set<ThreadId>([child.threadId]);
    while (approvals.length > 0 && current?.relationshipToParent === "subagent") {
      const nextId: ThreadId | null = current.parentThreadId;
      if (nextId === null || seen.has(nextId)) break;
      seen.add(nextId);
      for (const id of approvals)
        addChildRequest(children, nextId, "approval", `${child.threadId}@${id}`);
      current = byId.get(nextId);
    }
  }
  return items.flatMap((item): ReadonlyArray<WatchedThreadView> => {
    if (item.relationshipToParent === "subagent" || isHomeThreadId(item.threadId)) return [];
    const own = requests.get(item.threadId);
    const rolled = children.get(item.threadId);
    return [
      viewFor({
        threadId: item.threadId,
        title: item.title,
        approvals: [...(own?.approvals ?? []), ...(rolled?.approval ?? [])],
        questions: own?.questions ?? [],
        failedRunId: item.status === "failed" ? item.latestRunId : null,
        completed:
          item.status === "completed" && item.latestRunId !== null
            ? {
                runId: item.latestRunId,
                ...(item.latestRunStartedAt == null ? {} : { startedAt: item.latestRunStartedAt }),
                startedByUser: item.latestRunStartedByUser === true,
              }
            : null,
        ended: item.settled,
      }),
    ];
  });
}

/**
 * Compares one environment's live list of listed threads with what was seen before. First
 * sight only sets a baseline, except a launch watch added after start (not in
 * `knownWatchKeys`), which compares with an empty state. A watched thread missing from a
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
    const prior = fresh && seen?.launchSeen !== true ? UNSEEN : seen;
    const attention = view.attention === null ? null : attentionKeys(view.attention);
    const state: WatchedThreadState = {
      threadId: view.threadId,
      title: view.title,
      attention,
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
      events.push({ ...eventBase(state), kind: view.attention.kind });
    } else if (
      view.completed !== null &&
      view.completed.runId !== prior.completion &&
      // The user already watched a run they started; a run they only steered is still news to Home.
      !view.completed.startedByUser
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
