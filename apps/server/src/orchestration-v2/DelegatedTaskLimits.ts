import {
  CommandId,
  MessageId,
  type NodeId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type {
  OrchestrationV2TurnItem,
  OrchestrationV2ProviderLimit,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { providerLimitForRetry } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as ProjectionStore from "./ProjectionStore.ts";
import type { ThreadManagementServiceShape } from "./ThreadManagementService.ts";

type Dispatch = ThreadManagementServiceShape["dispatch"];

type Refusal = {
  readonly taskId: NodeId;
  limit: OrchestrationV2ProviderLimit;
  ready: boolean;
  reported: boolean;
};

type Batch = {
  readonly key: string;
  readonly threadId: ThreadId;
  readonly provider: ProviderInstanceId;
  readonly tasks: Map<NodeId, Refusal>;
  busy: boolean;
};

export const makeLimitReporter = Effect.fn("DelegatedTaskLimits.makeReporter")(function* (
  dispatch: Dispatch,
  projections: ProjectionStore.ProjectionStoreV2["Service"],
) {
  const scope = yield* Effect.scope;
  const batches = new Map<string, Batch>();
  const waiting = new Map<ThreadId, Set<Batch>>();
  const byTask = new Map<NodeId, Batch>();

  const deliver = Effect.fn("DelegatedTaskLimits.deliver")(function* (batch: Batch) {
    const { threadId, provider } = batch;
    const { thread, subagents, runs } = yield* projections.getThreadRecords(
      threadId,
      ["subagents", "runs"],
      {
        subagentIds: [...batch.tasks.keys()],
        subagentStatuses: ["pending", "running", "waiting"],
        runStatuses: ["running"],
      },
    );
    if (thread.archivedAt !== null || thread.deletedAt !== null) return false;
    if (thread.providerInstanceId === provider && runs.length === 0) {
      const pending = waiting.get(threadId) ?? new Set<Batch>();
      pending.add(batch);
      waiting.set(threadId, pending);
      return false;
    }
    const current: Refusal[] = [];
    for (const task of subagents) {
      const refusal = batch.tasks.get(task.id);
      if (
        !refusal ||
        task.origin !== "app_owned" ||
        task.result !== null ||
        task.cancelledRunId !== undefined ||
        task.completionDelivery?.state === "disposed"
      )
        continue;
      if (task.childThreadId !== null) {
        const child = yield* projections.getThreadShell(task.childThreadId);
        if (child?.providerLimit?.since !== refusal.limit.since) continue;
        refusal.limit = child.providerLimit;
      } else if (task.remoteChild === undefined) continue;
      current.push(refusal);
    }
    if (!current.some((refusal) => refusal.ready && !refusal.reported)) return false;
    current.sort((a, b) => a.taskId.localeCompare(b.taskId));
    const taskIds = current.map(({ taskId }) => taskId);
    const id = canonicalJsonDigest(current.map(({ taskId, limit }) => [taskId, limit.since]));
    const now = yield* Clock.currentTimeMillis;
    const tasks = current.map(({ taskId, limit }) =>
      limit.retryAt && Date.parse(limit.retryAt) > now
        ? `${taskId} (next try ${limit.retryAt})`
        : taskId,
    );
    const summary = current.length === 1 ? provider : `${provider} (×${current.length})`;
    yield* dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:delegated-task-limit:${id}`),
      threadId,
      messageId: MessageId.make(`message:delegated-task-limit:${id}`),
      text: `Provider ${provider} has been refusing requests for at least a minute. ${tasks.join(", ")} ${tasks.length === 1 ? "is" : "are"} still retrying. Completion will be reported separately.`,
      notification: {
        source: { kind: "delegated_task", taskIds, providerLimit: true },
        outcome: "updated",
        summary,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
    for (const refusal of current) refusal.reported = true;
    return true;
  });

  const removeEmpty = (batch: Batch) => {
    if (batch.busy || batch.tasks.size) return;
    const pending = waiting.get(batch.threadId);
    pending?.delete(batch);
    if (pending?.size === 0) waiting.delete(batch.threadId);
    batches.delete(batch.key);
  };

  const flush = Effect.fn("DelegatedTaskLimits.flush")(
    function* (batch: Batch) {
      if (batch.busy || waiting.get(batch.threadId)?.has(batch)) return;
      batch.busy = true;
      while (Array.from(batch.tasks.values()).some((task) => task.ready && !task.reported)) {
        const sent = yield* deliver(batch).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Reporting a delegated provider limit failed", {
              threadId: batch.threadId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
        if (!sent) break;
        // Keep the cooldown even if every worker recovers and is refused again.
        yield* Effect.sleep("15 minutes");
      }
      batch.busy = false;
      removeEmpty(batch);
    },
    Effect.forkIn(scope, { startImmediately: true }),
  );

  const resume = (threadId: ThreadId) => {
    const pending = waiting.get(threadId);
    if (!pending) return Effect.void;
    waiting.delete(threadId);
    return Effect.forEach(pending, flush, { discard: true });
  };

  const forget = (taskId: NodeId) => {
    const batch = byTask.get(taskId);
    if (!batch) return;
    byTask.delete(taskId);
    batch.tasks.delete(taskId);
    removeEmpty(batch);
  };

  const observe = Effect.fnUntraced(function* (
    threadId: ThreadId,
    provider: ProviderInstanceId,
    taskId: NodeId,
    limit: OrchestrationV2ProviderLimit,
    environment?: string,
  ) {
    const key = canonicalJsonDigest([threadId, environment ?? null, provider]);
    const batch: Batch = batches.get(key) ?? {
      key,
      threadId,
      provider,
      tasks: new Map(),
      busy: false,
    };
    if (byTask.get(taskId) !== batch) forget(taskId);
    batches.set(key, batch);
    byTask.set(taskId, batch);
    const previous = batch.tasks.get(taskId);
    if (
      previous?.limit.since === limit.since &&
      (previous.limit.repeated || !limit.repeated || previous.reported)
    ) {
      previous.limit = limit;
      return;
    }
    const refusal: Refusal = { taskId, limit, ready: false, reported: false };
    batch.tasks.set(taskId, refusal);
    // One retry may be followed by silent reasoning. A second refusal shortens the wait.
    const delay =
      Date.parse(limit.since) +
      (limit.repeated ? 60_000 : 180_000) -
      (yield* Clock.currentTimeMillis);
    yield* Effect.gen(function* () {
      yield* Effect.sleep(Math.max(0, delay) + 3_000);
      if (batch.tasks.get(taskId) !== refusal || refusal.reported) return;
      refusal.ready = true;
      yield* flush(batch);
    }).pipe(Effect.forkIn(scope));
  });
  return { observe, resume, forget };
});

export const makeLimitWatcher = Effect.fn("DelegatedTaskLimits.makeWatcher")(function* (
  dispatch: Dispatch,
  projections: ProjectionStore.ProjectionStoreV2["Service"],
) {
  const reporter = yield* makeLimitReporter(dispatch, projections);
  const watching = new Map<
    RunId,
    { parent: ThreadId; provider: ProviderInstanceId; taskId: NodeId; root: NodeId | null }
  >();

  const forget = (runId: RunId) => {
    const target = watching.get(runId);
    if (!target) return;
    watching.delete(runId);
    reporter.forget(target.taskId);
  };

  const observe = Effect.fnUntraced(
    function* (item: Extract<OrchestrationV2TurnItem, { type: "error" }>) {
      if (item.runId === null || !item.retry) return;
      const runId = item.runId;
      let target = watching.get(runId);
      if (target && target.root !== item.nodeId) return;
      const limit = providerLimitForRetry(item);
      if (!limit) return forget(runId);
      if (!target) {
        const {
          thread,
          runs: [run],
        } = yield* projections.getThreadRecords(item.threadId, ["runs"], { runIds: [runId] });
        const parent = thread.lineage.parentThreadId;
        const taskId =
          run?.delegatedTaskId ??
          (thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : undefined);
        if (
          parent === null ||
          taskId === undefined ||
          run?.status !== "running" ||
          run.rootNodeId !== item.nodeId
        )
          return;
        target = { parent, provider: run.providerInstanceId, taskId, root: run.rootNodeId };
        watching.set(runId, target);
      }
      yield* reporter.observe(target.parent, target.provider, target.taskId, limit);
    },
    (effect, item) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Checking a delegated provider limit failed", {
            runId: item.runId,
            cause,
          }),
        ),
      ),
  );
  return { observe, forget, resume: reporter.resume };
});
