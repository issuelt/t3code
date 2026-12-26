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
import * as Effect from "effect/Effect";
import type * as ProjectionStore from "./ProjectionStore.ts";
import type { ThreadManagementServiceShape } from "./ThreadManagementService.ts";

export const LIMIT_NOTICE_DELAY_MS = 60_000;

type Dispatch = ThreadManagementServiceShape["dispatch"];

type Refusal = {
  readonly taskId: NodeId;
  readonly limit: OrchestrationV2ProviderLimit;
};

export const makeLimitReporter = Effect.fn("DelegatedTaskLimits.makeReporter")(function* (
  dispatch: Dispatch,
  projections: ProjectionStore.ProjectionStoreV2["Service"],
) {
  const scope = yield* Effect.scope;
  const batches = new Map<string, Map<NodeId, Refusal>>();

  const deliver = Effect.fn("DelegatedTaskLimits.deliver")(function* (
    key: string,
    threadId: ThreadId,
    provider: ProviderInstanceId,
    batch: Map<NodeId, Refusal>,
  ) {
    batches.delete(key);
    const { thread, subagents } = yield* projections.getThreadRecords(threadId, ["subagents"], {
      subagentIds: [...batch.keys()],
      subagentStatuses: ["pending", "running", "waiting"],
    });
    if (thread.archivedAt !== null || thread.deletedAt !== null) return;
    const current: Refusal[] = [];
    for (const task of subagents) {
      const refusal = batch.get(task.id);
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
        current.push({ taskId: task.id, limit: child.providerLimit });
      } else if (task.remoteChild !== undefined) {
        current.push(refusal);
      }
    }
    if (!current.length) return;
    current.sort((a, b) => a.taskId.localeCompare(b.taskId));
    const taskIds = current.map(({ taskId }) => taskId);
    const id = canonicalJsonDigest(current.map(({ taskId, limit }) => [taskId, limit.since]));
    const tasks = current.map(({ taskId, limit }) =>
      limit.retryAt ? `${taskId} (next try ${limit.retryAt})` : taskId,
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
      dispatchMode: { type: "start_immediately" },
      deliveryIntent: "steer",
      createdBy: "agent",
      creationSource: "server",
    });
  });

  return Effect.fn("DelegatedTaskLimits.report")(function* (
    threadId: ThreadId,
    provider: ProviderInstanceId,
    refusal: Refusal,
    environment?: string,
  ) {
    const key = canonicalJsonDigest([threadId, environment ?? null, provider]);
    const pending = batches.get(key);
    if (pending) {
      pending.set(refusal.taskId, refusal);
      return;
    }
    const batch = new Map([[refusal.taskId, refusal]]);
    batches.set(key, batch);
    yield* deliver(key, threadId, provider, batch).pipe(
      Effect.delay("3 seconds"),
      Effect.catchCause((cause) =>
        Effect.logWarning("Reporting a delegated provider limit failed", { threadId, cause }),
      ),
      Effect.forkIn(scope),
    );
  });
});

export const makeLimitWatcher = Effect.fn("DelegatedTaskLimits.makeWatcher")(function* (
  dispatch: Dispatch,
  projections: ProjectionStore.ProjectionStoreV2["Service"],
) {
  const scope = yield* Effect.scope;
  const report = yield* makeLimitReporter(dispatch, projections);
  const watching = new Map<RunId, string>();

  const check = Effect.fn("DelegatedTaskLimits.check")(function* (
    threadId: ThreadId,
    runId: RunId,
    limit: OrchestrationV2ProviderLimit,
  ) {
    if (watching.get(runId) !== limit.since) return;
    const {
      thread,
      runs: [run],
    } = yield* projections.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
    const parent = thread.lineage.parentThreadId;
    const taskId =
      run?.delegatedTaskId ??
      (thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : undefined);
    if (parent === null || taskId === undefined || run?.status !== "running") return;
    yield* report(parent, run.providerInstanceId, { taskId, limit });
  });

  const observe = Effect.fnUntraced(function* (
    item: Extract<OrchestrationV2TurnItem, { type: "error" }>,
  ) {
    if (item.runId === null || !item.retry) return;
    const runId = item.runId;
    const limit = providerLimitForRetry(item);
    if (!limit) {
      watching.delete(runId);
      return;
    }
    // Attempts update the same row. A later refusal after recovery can reuse its id.
    if (watching.get(runId) === limit.since) return;
    watching.set(runId, limit.since);
    yield* check(item.threadId, runId, limit).pipe(
      Effect.delay(LIMIT_NOTICE_DELAY_MS),
      Effect.catchCause((cause) =>
        Effect.logWarning("Checking a delegated provider limit failed", { runId, cause }),
      ),
      Effect.forkIn(scope),
    );
  });
  return { observe, forget: (runId: RunId) => watching.delete(runId) };
});
