import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ThreadHandlers from "./handlers.ts";
import { ThreadToolkit } from "./tools.ts";

const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:stranded");
const threadId = ThreadId.make("thread:stranded");
const callerId = ThreadId.make("thread:stranded-caller");

const layer = McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "t3-mcp-thread-stranded-",
        name: "mcp-thread-stranded",
        // Runs never execute here: the test reports each run's end itself.
        adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
            needsOwnTurn: ({ text }) => Effect.succeed(text.startsWith("$review")),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
            openSession: () => Effect.die("No provider turn runs in this test."),
          },
        ]),
      }),
      // A live full-access agent in the same project, which may organize its project's threads.
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("env-local"),
        requestNamespace: "provider:stranded-caller",
        thread: {
          threadId: callerId,
          providerSessionId: "provider:stranded-caller",
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
    ),
  ),
);

const create = (id: ThreadId) =>
  Effect.gen(function* () {
    yield* (yield* Orchestrator.OrchestratorV2).dispatch({
      type: "thread.create",
      commandId: CommandId.make(`stranded:create:${id}`),
      threadId: id,
      projectId,
      title: id,
      modelSelection: { instanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

const send = (
  id: ThreadId,
  key: string,
  from: { readonly createdBy: "user" | "agent"; readonly creationSource: "web" | "mcp" },
  dispatchMode: "start_immediately" | "queue_after_active",
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (commands) =>
    commands.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`stranded:${key}`),
      threadId: id,
      messageId: MessageId.make(`stranded:${key}`),
      text: key,
      attachments: [],
      dispatchMode: { type: dispatchMode },
      ...from,
    }),
  );

const runs = (id: ThreadId) =>
  Effect.flatMap(ThreadManagement.ThreadManagementService, (threads) =>
    threads.getThreadRecords(id, ["runs"]),
  ).pipe(Effect.map(({ runs }) => runs));

/** The provider reports the run's end; no provider runs in this test. */
const providerCompletes = (run: OrchestrationV2Run) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make(`stranded:end:${run.id}`),
          type: "run.updated",
          threadId: run.threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, status: "completed", startedAt: now, completedAt: now },
        },
      ],
    });
  });

const call = (name: "t3_thread_organize" | "t3_queue", params: Record<string, unknown>) =>
  Effect.flatMap(ThreadToolkit, (toolkit) =>
    toolkit.handle(name as never, params as never).pipe(Stream.unwrap, Stream.runCollect),
  ).pipe(Effect.map((results) => results.at(-1)?.result as unknown));

it.effect(
  "a message the queue was held for stays queued past a later run, and t3_queue clears it for settle",
  () =>
    Effect.gen(function* () {
      const user = { createdBy: "user", creationSource: "web" } as const;
      const agent = { createdBy: "agent", creationSource: "mcp" } as const;
      yield* create(callerId);
      yield* send(callerId, "caller", user, "start_immediately");
      yield* create(threadId);
      yield* send(threadId, "first", user, "start_immediately");
      yield* send(threadId, "queued", user, "queue_after_active");
      // A Stop, or Home's own stop, holds the queue so nothing queued starts on its own.
      yield* (yield* Orchestrator.OrchestratorV2).dispatch({
        type: "queue.hold",
        commandId: CommandId.make("stranded:hold"),
        threadId,
      });
      const [first, queued] = yield* runs(threadId);
      yield* providerCompletes(first!);
      // Only a person's message from a client releases a held queue; an agent's starts past it.
      yield* send(threadId, "later", agent, "start_immediately");
      const later = (yield* runs(threadId)).find((run) => run.ordinal === 3)!;
      yield* providerCompletes(later);
      expect(
        (yield* runs(threadId)).map((run) => [run.ordinal, run.status, run.queueHeld === true]),
      ).toEqual([
        [1, "completed", false],
        [2, "queued", true],
        [3, "completed", false],
      ]);

      const refused = yield* call("t3_thread_organize", { threadId, action: "settle" });
      expect(refused).toMatchObject({
        code: "orchestration_error",
        message:
          "This thread has a queued message. Send it or remove it from the queue before settling. t3_queue with this threadId lists it; cancel removes it.",
      });
      expect(yield* call("t3_queue", { threadId, action: "list" })).toEqual({
        items: [{ queuedRunId: queued!.id, text: "queued", truncated: false }],
        nextCursor: null,
      });
      expect(
        yield* call("t3_queue", { threadId, action: "cancel", queuedRunId: queued!.id }),
      ).toHaveProperty("sequence");
      expect(yield* call("t3_thread_organize", { threadId, action: "settle" })).toHaveProperty(
        "sequence",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("t3_queue cannot park an agent promotion for a turn that cannot steer yet", () =>
  Effect.gen(function* () {
    const user = { createdBy: "user", creationSource: "web" } as const;
    yield* create(callerId);
    yield* send(callerId, "caller", user, "start_immediately");
    yield* create(threadId);
    yield* send(threadId, "first", user, "start_immediately");
    yield* send(threadId, "queued", user, "queue_after_active");
    const [first, queued] = yield* runs(threadId);
    const refused = yield* call("t3_queue", {
      threadId,
      action: "promote_to_steer",
      queuedRunId: queued!.id,
      targetRunId: first!.id,
    });
    expect(refused).toMatchObject({
      code: "orchestration_error",
      message: expect.stringContaining("stays queued"),
    });
    expect((yield* runs(threadId))[1]?.steerWhenReadyRunId).toBeUndefined();
  }).pipe(Effect.provide(layer)),
);

it.effect("t3_queue interrupts for a queued skill only with the current attempt's consent", () =>
  Effect.gen(function* () {
    const user = { createdBy: "user", creationSource: "web" } as const;
    yield* create(callerId);
    yield* send(callerId, "caller", user, "start_immediately");
    yield* create(threadId);
    yield* send(threadId, "first", user, "start_immediately");
    yield* send(threadId, "$review changes", user, "queue_after_active");
    const [first, queued] = yield* runs(threadId);
    const promote = {
      threadId,
      action: "promote_to_steer",
      queuedRunId: queued!.id,
      targetRunId: first!.id,
    };
    expect(yield* call("t3_queue", promote)).toMatchObject({
      message: expect.stringContaining("stays queued"),
    });
    expect(
      yield* call("t3_queue", { ...promote, restartForSkillAttemptId: first!.activeAttemptId }),
    ).toHaveProperty("sequence");
    expect((yield* runs(threadId))[0]?.status).toBe("interrupted");
  }).pipe(Effect.provide(layer)),
);
