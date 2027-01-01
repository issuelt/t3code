import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-delegated-completion-",
});

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(layerServerConfig),
  Layer.provide(layerPlatformTest),
);

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(layerVcsDriverRegistryTest),
);

const driver = ProviderDriverKind.make("codex");
const childSessionCapabilities = {
  ...CodexProviderCapabilities,
  sessions: {
    ...CodexProviderCapabilities.sessions,
    supportsMultipleProviderThreadsPerSession: false,
  },
};
// Like a Claude process running a native subagent it resumed: no roster lists that work.
const sessionsRunningNativeSubagents = new Set<ProviderSessionId>();
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (input) =>
    Effect.map(
      DateTime.now,
      (now) =>
        ({
          instanceId: modelSelection.instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            status: "ready",
            cwd: "/repo",
            model: modelSelection.model,
            capabilities: childSessionCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.never,
          backgroundTasksEndWithProcess: true,
          hasPendingBackgroundWork: Effect.sync(() =>
            sessionsRunningNativeSubagents.has(input.providerSessionId),
          ),
        }) as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
    ),
} as ProviderAdapter.ProviderAdapter["Service"];
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test",
  },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const layerTestProviderInstanceRegistry = Layer.merge(
  ModelManifest.layerTest,
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
    listInstances: Effect.succeed([providerInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  }),
);

const layerTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  EffectOutbox.layer,
  ThreadCommandExecutor.layer,
  EffectOutbox.layer,
).pipe(
  Layer.provideMerge(Layer.merge(RuntimeLayer.layerProjectService, WorktreeSetupTracker.layer)),
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(ProviderTurnStartServiceTestkit.layer),
  Layer.provide(
    Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
      peek: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      request: () => Effect.void,
      readRepositoryIdentity: () => Effect.succeed(null),
      verifyRepositoryIdentity: () => Effect.succeed(null),
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      invalidate: () => Effect.void,
      refreshRepositoryIdentity: () => Effect.void,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerPlatformTest),
);

// ProviderContinuationService consumes the orchestrator's continuation queue, as in production.
const seedParentWithTerminalTask = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly taskId: NodeId;
  readonly deliveryState: "pending" | "delivered" | "claimed" | "acknowledged" | "disposed";
  readonly completionWake?: "always" | "settled_only";
  readonly deliveryTaskIds?: ReadonlyArray<NodeId>;
  readonly parentRunStatus?: "running" | "completed" | "rolled_back";
  readonly siblingTasks?: ReadonlyArray<{
    readonly id: NodeId;
    readonly deliveryState: "delivered" | "claimed";
  }>;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const providerThreadId = ProviderThreadId.make(
      `provider-thread:${String(input.threadId).replace("thread:", "")}`,
    );

    yield* projects.create({
      commandId: CommandId.make(`command:seed-project:${input.threadId}`),
      projectId: input.projectId,
      title: "Delegated completion delivery",
      workspaceRoot: `/workspace/${input.projectId}`,
    });

    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:seed-create:${input.threadId}`),
      threadId: input.threadId,
      projectId: input.projectId,
      title: "Delegated completion delivery",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });

    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-projection:${input.threadId}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${input.threadId}`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: input.threadId,
            ownerNodeId: input.rootNodeId,
            nativeThreadRef: {
              driver,
              nativeId: `native:${input.threadId}`,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: input.now,
            updatedAt: input.now,
          },
        },
        {
          id: EventId.make(`event:seed-run:${input.threadId}`),
          type: "run.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: 1,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${input.threadId}`),
            rootNodeId: input.rootNodeId,
            activeAttemptId: null,
            status: input.parentRunStatus ?? "running",
            requestedAt: input.now,
            startedAt: input.now,
            completedAt: (input.parentRunStatus ?? "running") === "running" ? null : input.now,
            checkpointId: null,
            contextHandoffId: null,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery:
                input.deliveryTaskIds === undefined
                  ? null
                  : {
                      generation: 1,
                      messageId: MessageId.make(`message:delegated-delivery:${input.threadId}`),
                      taskIds: input.deliveryTaskIds,
                    },
            },
          },
        },
        ...[
          { id: input.taskId, deliveryState: input.deliveryState },
          ...(input.siblingTasks ?? []),
        ].map((task) => ({
          id: EventId.make(`event:seed-task:${input.threadId}:${task.id}`),
          type: "subagent.updated" as const,
          threadId: input.threadId,
          runId: input.runId,
          nodeId: task.id,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: task.id,
            threadId: input.threadId,
            runId: input.runId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned" as const,
            createdBy: "agent" as const,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Inspect the delivered ownership edge.",
            title: null,
            model: null,
            completionWake: input.completionWake ?? "settled_only",
            completionDelivery: {
              state: task.deliveryState,
              observedByRunId: task.deliveryState === "acknowledged" ? input.runId : null,
            },
            status: "completed" as const,
            result: "child finished",
            startedAt: input.now,
            completedAt: input.now,
            updatedAt: input.now,
          },
        })),
      ],
    });
  });

it.layer(layerTest)("delegated completion delivery repairs", (it) => {
  it.effect("registers a requester return through the normal stop command", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const source = ThreadId.make("stop-source");
      const projectId = ProjectId.make("stop-project");
      yield* (yield* ProjectService.ProjectService).create({
        commandId: CommandId.make("stop-project-create"),
        projectId,
        title: "Stop",
        workspaceRoot: "/workspace/stop",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("stop-source-create"),
        threadId: source,
        projectId,
        title: "Stop source",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const request = yield* threads.sendToThread({
        projectId,
        threadId: source,
        commandId: CommandId.make("stop-request"),
        messageId: MessageId.make("stop-request"),
        text: "Check the pin",
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "mcp",
        coordination: {
          kind: "request",
          requester: {
            environmentId: EnvironmentId.make("requester-env"),
            threadId: ThreadId.make("requester"),
          },
        },
      });
      if (request.delivery === "recorded") return yield* Effect.die("Expected a run.");
      yield* orchestrator.resumeQueuedRuns;
      const commandId = CommandId.make("stop-coordination");
      yield* threads.interruptThread({ projectId, threadId: source, commandId });
      const stopped = yield* orchestrator.getThreadProjection(source);
      assert.equal(stopped.runs.find((run) => run.id === request.run.id)?.status, "interrupted");
      const effects = yield* outbox.listByCommandId(commandId);
      assert.equal(
        effects.filter((effect) => effect.request.type === "coordination.result").length,
        1,
      );
    }),
  );

  it.effect("defers a cancelled run's coordination results while its continuation is pending", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const parentThreadId = ThreadId.make("restart-request-parent");
      const projectId = ProjectId.make("restart-request-project");
      const parentRunId = RunId.make("restart-request-run");
      const rootNodeId = NodeId.make("restart-request-root");
      const now = yield* DateTime.now;
      yield* seedParentWithTerminalTask({
        threadId: parentThreadId,
        projectId,
        runId: parentRunId,
        rootNodeId,
        taskId: NodeId.make("restart-request-task"),
        deliveryState: "acknowledged",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId,
        projectId,
        parentRunId,
        rootNodeId,
        now,
        name: "restart-request-child",
        completionWake: "always",
        continuationPending: true,
      });
      assert.equal(
        yield* threads.restartContinuationState(child.childThreadId, child.childRunId),
        "pending",
      );
    }),
  );

  it.effect("returns a restarted request's answer from its continuation", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const source = ThreadId.make("restart-source");
      const projectId = ProjectId.make("restart-project");
      yield* (yield* ProjectService.ProjectService).create({
        commandId: CommandId.make("restart-project-create"),
        projectId,
        title: "Restart",
        workspaceRoot: "/workspace/restart",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("restart-source-create"),
        threadId: source,
        projectId,
        title: "Restart source",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const request = yield* threads.sendToThread({
        projectId,
        threadId: source,
        commandId: CommandId.make("restart-request"),
        messageId: MessageId.make("restart-request"),
        text: "Check the pin",
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "mcp",
        coordination: {
          kind: "request",
          requester: {
            environmentId: EnvironmentId.make("requester-env"),
            threadId: ThreadId.make("home:requester"),
          },
        },
      });
      if (request.delivery === "recorded") return yield* Effect.die("Expected a run.");
      yield* orchestrator.resumeQueuedRuns;
      yield* threads.interruptThread({
        projectId,
        threadId: source,
        commandId: CommandId.make("restart-cut"),
      });
      const now = yield* DateTime.now;
      const continuationId = RunId.make("run:restart-source:continuation");
      const commandId = CommandId.make("restart-continuation-completed");
      const continuation = runEvent({
        threadId: source,
        runId: continuationId,
        ordinal: 2,
        status: "completed",
        now,
      });
      yield* eventSink.writeWithEffects({
        commandId,
        events: [
          ...["Which one should I take?", "<!-- quiet -->", " \n"].map((text, index) => {
            const id = MessageId.make(`restart-answer:${index}`);
            return {
              id: EventId.make(id),
              type: "message.updated" as const,
              threadId: source,
              occurredAt: now,
              payload: {
                createdBy: "agent" as const,
                creationSource: "provider" as const,
                id,
                threadId: source,
                runId: continuationId,
                nodeId: null,
                role: "assistant" as const,
                text,
                attachments: [],
                streaming: false,
                createdAt: DateTime.add(now, { seconds: index }),
                updatedAt: DateTime.add(now, { seconds: index }),
              },
            };
          }),
          {
            ...continuation,
            payload: { ...continuation.payload, restartContinuationOfRunId: request.run.id },
          },
        ],
        effects: [],
      });

      assert.equal(yield* threads.restartContinuationState(source, request.run.id), "continued");
      assert.isTrue(yield* threads.isCoordinationRun(source, continuationId));
      const results = (yield* outbox.listByCommandId(commandId)).flatMap((effect) =>
        effect.request.type === "coordination.result" ? [effect.request] : [],
      );
      assert.deepEqual(
        results.map((result) => [
          result.requestMessageId,
          result.sourceRunId,
          result.routine,
          result.text,
        ]),
        [[MessageId.make("restart-request"), continuationId, true, "Which one should I take?"]],
      );
      // Only a completed run's reply may stay silent in Home.
      const cut = (yield* outbox.listByCommandId(CommandId.make("restart-cut"))).flatMap((effect) =>
        effect.request.type === "coordination.result" ? [effect.request] : [],
      );
      assert.deepEqual(
        cut.map((result) => [result.sourceRunId, result.routine, result.text]),
        [[request.run.id, undefined, "The run was cut short (interrupted)."]],
      );
    }),
  );

  it.effect(
    "persists requester results with terminal events and delivers a retried response once",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const now = yield* DateTime.now;
        const source = ThreadId.make("coordination-source");
        const requester = ThreadId.make("coordination-requester");
        const projectId = ProjectId.make("coordination-project");
        const sourceRunId = RunId.make("coordination-run");
        const requestMessageId = MessageId.make("coordination-request");
        const environmentId = EnvironmentId.make("coordination-environment");
        yield* seedParentWithTerminalTask({
          threadId: source,
          projectId,
          runId: sourceRunId,
          rootNodeId: NodeId.make("coordination-root"),
          taskId: NodeId.make("coordination-task"),
          deliveryState: "acknowledged",
          now,
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-coordination-requester"),
          threadId: requester,
          projectId,
          title: "Requester",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const job = yield* (yield* ThreadManagement.ThreadManagementService).sendToThread({
          projectId,
          threadId: requester,
          commandId: CommandId.make("requester-job"),
          messageId: MessageId.make("requester-job"),
          text: "Update the dependency",
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        if (job.delivery === "recorded") return yield* Effect.die("Expected a run.");
        yield* (yield* ThreadManagement.ThreadManagementService).registerCoordinationRequest({
          requesterThreadId: requester,
          responder: { environmentId, threadId: source },
          requestMessageId,
        });
        const projection = yield* orchestrator.getThreadProjection(source);
        const run = projection.runs.find((run) => run.id === sourceRunId)!;
        const terminal = (id: string) => ({
          id: EventId.make(id),
          type: "run.updated" as const,
          threadId: source,
          runId: sourceRunId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: { ...run, status: "completed" as const, completedAt: now },
        });
        const unrelatedRunId = RunId.make("coordination-unrelated-run");
        const unrelatedRequestId = MessageId.make("coordination-unrelated-request");
        const remoteRequester = {
          environmentId: EnvironmentId.make("remote-requester"),
          threadId: ThreadId.make("another-requester"),
        };
        yield* sink.write({
          events: [
            {
              id: EventId.make("coordination-unrelated-run-event"),
              type: "run.updated",
              threadId: source,
              runId: unrelatedRunId,
              occurredAt: now,
              payload: {
                ...run,
                id: unrelatedRunId,
                ordinal: 2,
                userMessageId: unrelatedRequestId,
                status: "queued",
                queueHeld: true,
                startedAt: null,
                rootNodeId: null,
              },
            },
            {
              id: EventId.make("coordination-unrelated-input"),
              type: "message.updated",
              threadId: source,
              occurredAt: now,
              payload: {
                createdBy: "agent",
                creationSource: "mcp",
                id: unrelatedRequestId,
                threadId: source,
                runId: unrelatedRunId,
                nodeId: null,
                role: "user",
                text: "A concurrent question",
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
                coordination: { kind: "request", requester: remoteRequester },
              },
            },
          ],
        });
        const commandId = CommandId.make("coordination-complete");
        yield* sink.write({
          commandId,
          events: [
            {
              id: EventId.make("coordination-input-event"),
              type: "message.updated",
              threadId: source,
              occurredAt: now,
              payload: {
                createdBy: "agent",
                creationSource: "mcp",
                id: requestMessageId,
                threadId: source,
                runId: sourceRunId,
                nodeId: null,
                role: "user",
                text: "Which dependency is pinned?",
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
                senderThreadId: requester,
                coordination: {
                  kind: "request",
                  requester: { environmentId, threadId: requester },
                },
              },
            },
            {
              id: EventId.make("coordination-output-event"),
              type: "message.updated",
              threadId: source,
              occurredAt: now,
              payload: {
                createdBy: "agent",
                creationSource: "mcp",
                id: MessageId.make("coordination-output"),
                threadId: source,
                runId: sourceRunId,
                nodeId: null,
                role: "assistant",
                text: "The dependency is pinned to version 3.",
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
              },
            },
            terminal("coordination-terminal"),
          ],
        });
        const results = yield* outbox.listByCommandId(commandId);
        assert.equal(results.length, 1);
        const result = results[0]!.request;
        assert.equal(result.type, "coordination.result");
        if (result.type !== "coordination.result") return;
        assert.deepEqual(result.requester, { environmentId, threadId: requester });
        assert.equal(result.text, "The dependency is pinned to version 3.");
        const input = { threadId: requester, requestMessageId, sourceRunId, text: result.text };
        const actor = { environmentId, threadId: source };
        for (const candidate of [
          { input, actor: { ...actor, threadId: ThreadId.make("unrelated-actor") } },
          { input, actor: { ...actor, environmentId: EnvironmentId.make("foreign-environment") } },
          { input: { ...input, threadId: source }, actor },
          { input: { ...input, requestMessageId: MessageId.make("unregistered-request") }, actor },
        ]) {
          const rejected = yield* (yield* ThreadManagement.ThreadManagementService)
            .deliverCoordinationResult(candidate.input, candidate.actor)
            .pipe(Effect.exit);
          assert.equal(rejected._tag, "Failure");
        }
        assert.equal((yield* orchestrator.getThreadProjection(requester)).messages.length, 1);
        yield* (yield* ThreadManagement.ThreadManagementService).deliverCoordinationResult(
          { threadId: requester, requestMessageId, text: "Manual answer" },
          actor,
        );
        yield* (yield* ThreadManagement.ThreadManagementService).deliverCoordinationResult(
          input,
          actor,
        );
        const delivered = yield* orchestrator.getThreadProjection(requester);
        const responses = delivered.messages.filter(
          (message) => message.coordination?.kind === "response",
        );
        assert.equal(responses.length, 1);
        assert.equal(responses[0]?.text, "Manual answer");
        assert.equal(responses[0]?.coordination?.kind, "response");
        if (responses[0]?.coordination?.kind === "response") {
          assert.equal(responses[0].coordination.owner, "job");
          assert.equal(responses[0].coordination.originRunId, job.run.id);
        }
        const responseRun = delivered.runs.find((run) => run.id === responses[0]?.runId)!;
        const replyCommand = CommandId.make("coordination-response-complete");
        yield* sink.write({
          commandId: replyCommand,
          events: [
            {
              id: EventId.make("coordination-response-terminal"),
              type: "run.updated",
              threadId: requester,
              runId: responseRun.id,
              occurredAt: now,
              payload: { ...responseRun, status: "completed", completedAt: now },
            },
          ],
        });
        assert.equal((yield* outbox.listByCommandId(replyCommand)).length, 0);
        yield* sink.write({
          commandId: CommandId.make("coordination-replay"),
          events: [terminal("coordination-terminal-replay")],
        });
        assert.equal((yield* outbox.listByCommandId(commandId)).length, 1);
        assert.equal(
          (yield* outbox.listByCommandId(CommandId.make("coordination-replay"))).length,
          0,
        );
        const concurrentCommand = CommandId.make("coordination-concurrent-complete");
        yield* sink.write({
          commandId: concurrentCommand,
          events: [
            {
              id: EventId.make("coordination-unrelated-terminal"),
              type: "run.updated",
              threadId: source,
              runId: unrelatedRunId,
              occurredAt: now,
              payload: {
                ...run,
                id: unrelatedRunId,
                ordinal: 2,
                userMessageId: unrelatedRequestId,
                status: "failed",
                completedAt: now,
              },
            },
          ],
        });
        // Releasing the held queue may already have ended this run; either way, one result.
        const concurrent = yield* outbox.get(
          `coordination-result:${[source, unrelatedRequestId, unrelatedRunId].map(encodeURIComponent).join(":")}`,
        );
        assert.isTrue(Option.isSome(concurrent));
        assert.deepEqual(Option.getOrUndefined(concurrent)?.request, {
          type: "coordination.result",
          requester: remoteRequester,
          requestMessageId: unrelatedRequestId,
          sourceRunId: unrelatedRunId,
          text: "failed",
        });
        yield* outbox.reconcileAfterProcessLoss;
        assert.equal((yield* outbox.listByCommandId(commandId))[0]?.status, "pending");
      }),
  );
});

const reconcileCommandId = (name: string) => CommandId.make(`command:runtime-reconcile:${name}`);

const runEvent = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly now: DateTime.Utc;
  readonly providerThreadId?: ProviderThreadId;
  readonly userMessageId?: MessageId;
  readonly delegatedCompletion?: OrchestrationV2Run["delegatedCompletion"];
}) => ({
  id: EventId.make(`event:${input.runId}:${input.status}`),
  type: "run.updated" as const,
  threadId: input.threadId,
  runId: input.runId,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: input.now,
  payload: {
    id: input.runId,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: input.providerThreadId ?? null,
    userMessageId: input.userMessageId ?? MessageId.make(`message:${input.runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: input.status,
    requestedAt: input.now,
    startedAt: input.now,
    completedAt: input.status === "running" ? null : input.now,
    checkpointId: null,
    contextHandoffId: null,
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
  },
});

const seedRestartCancelledChild = (input: {
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly parentRunId: RunId;
  readonly rootNodeId: NodeId;
  readonly name: string;
  readonly completionWake: "always" | "settled_only";
  readonly continuationPending: boolean;
  readonly runStatus?: "cancelled" | "completed" | "interrupted";
  readonly lostWork?: OrchestrationV2Run["restartCancelledBackgroundWork"];
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const taskId = NodeId.make(`node:${input.name}`);
    const childThreadId = ThreadId.make(`thread:${input.name}`);
    const childRunId = RunId.make(`run:${input.name}:1`);
    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-child:${input.name}`),
      events: [
        {
          id: EventId.make(`event:${input.name}:thread`),
          type: "thread.created",
          threadId: childThreadId,
          occurredAt: input.now,
          payload: {
            createdBy: "agent",
            creationSource: "server",
            id: childThreadId,
            projectId: input.projectId,
            title: input.name,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: input.parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: input.parentThreadId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
            createdAt: input.now,
            updatedAt: input.now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        {
          id: EventId.make(`event:${input.name}:task`),
          type: "subagent.updated",
          threadId: input.parentThreadId,
          runId: input.parentRunId,
          nodeId: taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: taskId,
            threadId: input.parentThreadId,
            runId: input.parentRunId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId,
            nativeTaskRef: null,
            prompt: `Run ${input.name}.`,
            title: null,
            model: null,
            completionWake: input.completionWake,
            status: "running",
            result: null,
            startedAt: input.now,
            completedAt: null,
            updatedAt: input.now,
          },
        },
      ],
    });
    const childRun = runEvent({
      threadId: childThreadId,
      runId: childRunId,
      ordinal: 1,
      status: input.runStatus ?? "cancelled",
      now: input.now,
    });
    yield* eventSink.writeWithEffects({
      commandId: reconcileCommandId(input.name),
      events: [
        input.lostWork === undefined
          ? childRun
          : {
              ...childRun,
              payload: { ...childRun.payload, restartCancelledBackgroundWork: input.lostWork },
            },
      ],
      effects: input.continuationPending
        ? [
            {
              id: `effect:restart-continuation:${childRunId}`,
              commandId: reconcileCommandId(input.name),
              threadId: childThreadId,
              request: { type: "provider-runtime.continue", sourceRunId: childRunId },
            },
          ]
        : [],
    });
    return { taskId, childThreadId, childRunId };
  });

it.layer(Layer.merge(layerTest, ProviderContinuationRequests.layer))(
  "subagent follow-ups",
  (it) => {
    it.effect("settles both follow-ups whose subagents' results share one wake", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:followup-shared-wake-parent");
        const projectId = ProjectId.make("project:followup-shared-wake");
        const parentRunId = RunId.make("run:followup-shared-wake-parent");
        const rootNodeId = NodeId.make("node:followup-shared-wake-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:followup-shared-wake-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-shared-wake-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;

        const grandchildOf = (name: string, runId: RunId) => ({
          id: NodeId.make(`node:followup-shared-wake-grandchild-${name}`),
          threadId: child.childThreadId,
          runId,
          parentNodeId: NodeId.make("node:followup-shared-wake-child-root"),
          origin: "app_owned" as const,
          createdBy: "agent" as const,
          driver,
          providerInstanceId: modelSelection.instanceId,
          providerThreadId: null,
          childThreadId: ThreadId.make(`thread:followup-shared-wake-grandchild-${name}`),
          nativeTaskRef: null,
          prompt: `Do step ${name}.`,
          title: null,
          model: null,
          completionWake: "always" as const,
          status: "running" as const,
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        });
        // Each follow-up starts a grandchild and ends its turn waiting on it.
        const sendFollowup = (name: string) =>
          Effect.gen(function* () {
            const messageId = MessageId.make(`message:followup-shared-wake-send-${name}`);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make(`command:followup-shared-wake-send-${name}`),
              threadId: child.childThreadId,
              senderThreadId: parentThreadId,
              messageId,
              text: `Delegate step ${name}.`,
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
            });
            const run = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
              (candidate) => candidate.userMessageId === messageId,
            )!;
            const grandchild = grandchildOf(name, run.id);
            yield* eventSink.write({
              commandId: reconcileCommandId(`followup-shared-wake-${name}-ended`),
              events: [
                {
                  id: EventId.make(`event:followup-shared-wake-${name}-grandchild`),
                  type: "subagent.updated",
                  threadId: child.childThreadId,
                  runId: run.id,
                  nodeId: grandchild.id,
                  driver,
                  providerInstanceId: modelSelection.instanceId,
                  occurredAt: now,
                  payload: grandchild,
                },
                {
                  id: EventId.make(`event:followup-shared-wake-${name}-completed`),
                  type: "run.updated",
                  threadId: child.childThreadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: { ...run, status: "completed", startedAt: now, completedAt: now },
                },
              ],
            });
            yield* orchestrator.recoverDelegatedTasks;
            return { run, grandchild };
          });
        const a = yield* sendFollowup("a");
        const b = yield* sendFollowup("b");
        assert.notEqual(a.run.delegatedTaskId, b.run.delegatedTaskId);

        // B's grandchild opens an untagged wake; A's grandchild result is steered into it.
        const wakeRunId = RunId.make("run:followup-shared-wake-wake");
        const wakeRun = (status: "running" | "completed") =>
          runEvent({
            threadId: child.childThreadId,
            runId: wakeRunId,
            ordinal: b.run.ordinal + 1,
            status,
            now,
          });
        const settledGrandchild = (followup: typeof a, name: string) => [
          {
            id: EventId.make(`event:followup-shared-wake-${name}-grandchild-completed`),
            type: "subagent.updated" as const,
            threadId: child.childThreadId,
            runId: followup.run.id,
            nodeId: followup.grandchild.id,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              ...followup.grandchild,
              status: "completed" as const,
              result: `grandchild ${name} finished`,
              completionDelivery: { state: "acknowledged" as const, observedByRunId: wakeRunId },
              completedAt: now,
            },
          },
          {
            id: EventId.make(`event:followup-shared-wake-${name}-notice`),
            type: "message.updated" as const,
            threadId: child.childThreadId,
            runId: wakeRunId,
            occurredAt: now,
            payload: {
              id: MessageId.make(`message:followup-shared-wake-${name}-notice`),
              threadId: child.childThreadId,
              runId: wakeRunId,
              nodeId: null,
              role: "user" as const,
              text: "Delegated task finished.",
              attachments: [],
              streaming: false,
              createdBy: "agent" as const,
              creationSource: "server" as const,
              delegatedCompletion: {
                parentRunId: followup.run.id,
                generation: 1,
                taskIds: [followup.grandchild.id],
              },
              createdAt: now,
              updatedAt: now,
            },
          },
        ];
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-shared-wake-b-wake"),
          events: [...settledGrandchild(b, "b"), wakeRun("running")],
        });
        yield* orchestrator.recoverDelegatedTasks;
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-shared-wake-a-steered"),
          events: [...settledGrandchild(a, "a")],
        });
        yield* orchestrator.recoverDelegatedTasks;
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-shared-wake-finished"),
          events: [
            {
              id: EventId.make("event:followup-shared-wake-result"),
              type: "message.updated",
              threadId: child.childThreadId,
              runId: wakeRunId,
              occurredAt: now,
              payload: {
                id: MessageId.make("message:followup-shared-wake-result"),
                threadId: child.childThreadId,
                runId: wakeRunId,
                nodeId: null,
                role: "assistant",
                text: "Both grandchildren finished.",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
                updatedAt: now,
              },
            },
            wakeRun("completed"),
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;

        const tasks = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
        for (const followup of [a, b]) {
          const task = tasks.find((candidate) => candidate.id === followup.run.delegatedTaskId);
          assert.equal(task?.status, "completed", `follow-up ${followup.run.id} never settled`);
          assert.equal(task?.result, "Both grandchildren finished.");
        }
      }),
    );
  },
);
