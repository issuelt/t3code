import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2DomainEventJson,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const threadId = ThreadId.make("thread:ingest-plan");
const instanceId = ProviderInstanceId.make("acp");
const originRunId = RunId.make("run:ingest-plan:origin");
const laterRunId = RunId.make("run:ingest-plan:later");

const plan: OrchestrationV2PlanArtifact = {
  id: PlanId.make("plan:ingest-plan"),
  threadId,
  runId: originRunId,
  nodeId: NodeId.make("node:ingest-plan"),
  status: "active",
  kind: "todo_list",
  steps: [{ id: "1", text: "Count to three", status: "running" }],
};

const layer = (() => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-plan-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        database,
        stores,
        EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        ProviderInstanceRegistry.layerEmpty,
      ).pipe(Layer.provideMerge(git)),
    ),
  );
})();

const reportedBy = (runId: RunId) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const [event] = yield* ingestor.normalize({
      providerSessionId: ProviderSessionId.make("provider-session:ingest-plan"),
      providerInstanceId: instanceId,
      threadId,
      runId,
      event: { type: "plan.updated", driver: ProviderDriverKind.make("acp"), plan },
    });
    assert(event?.type === "plan.updated" && event.payload.kind === "todo_list");
    assert.equal(event.payload.runId, originRunId);
    return event.payload.reportedByRunId;
  });

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-plan"),
          title: "Plan",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ],
  });
});

describe("ProviderEventIngestor plan updates", () => {
  it.effect("records the run that reported each todo list update", () =>
    Effect.gen(function* () {
      yield* createThread;
      assert.equal(yield* reportedBy(laterRunId), laterRunId);
      assert.equal(yield* reportedBy(originRunId), originRunId);
    }).pipe(Effect.provide(layer)),
  );
});

describe("ProviderEventIngestor runtime requests", () => {
  const settledChild = Effect.gen(function* () {
    yield* createThread;
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const childId = ThreadId.make("thread:ingest-child");
    const settledAt = yield* DateTime.now;
    const child = makeThread(childId, settledAt, {
      createdBy: "agent",
      creationSource: "provider",
      lineage: {
        rootThreadId: threadId,
        parentThreadId: threadId,
        relationshipToParent: "subagent",
      },
      settledAt,
      settledOverride: "settled",
    });
    yield* sink.write({ events: [threadCreatedEvent("child-created", child)] });
    const providerSessionId = ProviderSessionId.make("provider-session:ingest-child");
    const source = { threadId, providerSessionId, providerInstanceId: child.providerInstanceId };
    const target = { threadId: childId, driver: ProviderDriverKind.make("codex") };
    const turn: OrchestrationV2ProviderTurn = {
      id: ProviderTurnId.make("turn:child"),
      providerThreadId: ProviderThreadId.make("provider-thread:child"),
      nodeId: NodeId.make("node:child"),
      runAttemptId: null,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running",
      startedAt: settledAt,
      completedAt: null,
    };
    const request: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make("request:child"),
      nodeId: NodeId.make("node:request"),
      providerTurnId: turn.id,
      nativeRequestRef: null,
      kind: "permission",
      status: "pending",
      responseCapability: { type: "live", providerSessionId },
      createdAt: DateTime.add(settledAt, { milliseconds: 1 }),
      resolvedAt: null,
    };
    return {
      turn,
      request,
      storeTurn: (providerTurn: OrchestrationV2ProviderTurn) =>
        ingestor.ingestNormalized({
          ...source,
          event: { ...target, type: "provider_turn.updated", providerTurn },
        }),
      ask: (runtimeRequest: OrchestrationV2RuntimeRequest, keepLaterEnd = false) =>
        ingestor.ingestNormalized({
          ...source,
          keepLaterEnd,
          event: { ...target, type: "runtime_request.updated", runtimeRequest },
        }),
      read: projections.getThreadRecords(childId, ["runtimeRequests"]),
    };
  });

  it.effect.each([1, 0])(
    "does not reopen a child stopped %i ms after a delayed permission was created",
    (milliseconds) =>
      Effect.gen(function* () {
        const { turn, request, storeTurn, ask, read } = yield* settledChild;
        yield* storeTurn({
          ...turn,
          status: "interrupted",
          completedAt: DateTime.add(request.createdAt, { milliseconds }),
        });
        assert.deepEqual(yield* ask(request, true), []);
        const child = yield* read;
        assert.equal(child.thread.settledOverride, "settled");
        assert.deepEqual(child.runtimeRequests, []);
      }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["session", "unstored", "running"] as const)(
    "keeps a delayed permission with no later stop (%s)",
    (scope) =>
      Effect.gen(function* () {
        const { turn, request, storeTurn, ask, read } = yield* settledChild;
        if (scope === "running") yield* storeTurn(turn);
        yield* ask(scope === "session" ? { ...request, providerTurnId: null } : request, true);
        const child = yield* read;
        assert.isNull(child.thread.settledOverride);
        assert.equal(child.runtimeRequests[0]?.id, request.id);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a background approval attributed to a finished root turn", () =>
    Effect.gen(function* () {
      const { turn, request, storeTurn, ask, read } = yield* settledChild;
      yield* storeTurn({
        ...turn,
        runAttemptId: RunAttemptId.make("attempt:root"),
        status: "completed",
        completedAt: DateTime.add(request.createdAt, { milliseconds: 1 }),
      });
      yield* ask(request, true);
      assert.equal((yield* read).runtimeRequests[0]?.id, request.id);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a question that can be answered by message after the turn ends", () =>
    Effect.gen(function* () {
      const { turn, request, storeTurn, ask, read } = yield* settledChild;
      yield* storeTurn({
        ...turn,
        status: "completed",
        completedAt: DateTime.add(request.createdAt, { milliseconds: 1 }),
      });
      yield* ask({ ...request, kind: "user_input", responseCapability: { type: "message" } }, true);
      assert.equal((yield* read).runtimeRequests[0]?.id, request.id);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reopens a settled child when its live turn asks a question", () =>
    Effect.gen(function* () {
      const { turn, request, storeTurn, ask, read } = yield* settledChild;
      yield* storeTurn(turn);
      yield* ask({ ...request, kind: "user_input" });
      const child = yield* read;
      assert.isNull(child.thread.settledOverride);
      assert.equal(child.runtimeRequests[0]?.id, request.id);
    }).pipe(Effect.provide(layer)),
  );
});

describe("ProviderEventIngestor progress writes", () => {
  it.effect(
    "stores tool nodes, command items and messages exactly as the JSON event codec encodes them",
    () =>
      Effect.gen(function* () {
        yield* createThread;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const driver = ProviderDriverKind.make("acp");
        const startedAt = DateTime.makeUnsafe("2026-03-01T10:00:00.123Z");
        const nativeItemRef = { driver, nativeId: "  call-1  ", strength: "strong" as const };
        const node: OrchestrationV2ExecutionNode = {
          id: NodeId.make("node:ingest-tool"),
          threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: NodeId.make("node:ingest-root"),
          kind: "tool_call",
          status: "running",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt,
          completedAt: null,
        };
        const item: OrchestrationV2TurnItem = {
          type: "command_execution",
          id: TurnItemId.make("item:ingest-tool"),
          threadId,
          runId: null,
          nodeId: node.id,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef,
          parentItemId: null,
          ordinal: 4,
          status: "completed",
          title: null,
          toolSource: { key: " shell ", name: "Shell", kind: "integration" },
          input: "ls",
          output: "a\nb",
          exitCode: 0,
          startedAt,
          completedAt: DateTime.makeUnsafe("2026-03-01T10:00:01Z"),
          updatedAt: startedAt,
        };
        const message: OrchestrationV2ConversationMessage = {
          createdBy: "agent",
          creationSource: "provider",
          id: MessageId.make("message:ingest-tool"),
          threadId,
          runId: null,
          nodeId: node.id,
          role: "assistant",
          text: "  partial  ",
          attachments: [],
          streaming: true,
          createdAt: startedAt,
          updatedAt: startedAt,
        };
        // Its notification source encodes to a legacy shape, so it cannot be stringified as decoded.
        const notice: OrchestrationV2ConversationMessage = {
          ...message,
          id: MessageId.make("message:ingest-notice"),
          notification: { source: { kind: "subagent" }, outcome: "completed", summary: "Done" },
        };
        const extraNode = { ...node, extra: "dropped" };
        const ingest = (event: ProviderEventIngestor.ProviderEventIngestInput["event"]) =>
          ingestor.ingestNormalized({
            providerSessionId: ProviderSessionId.make("provider-session:ingest-tool"),
            providerInstanceId: instanceId,
            threadId,
            event,
          });
        for (const toolName of [
          "t3_code.t3_captain",
          "mcp__t3_code__t3_captain",
          "t3_captain_answer",
          "t3_code.tool_call",
          "functions.exec",
        ]) {
          assert.deepEqual(
            yield* ingest({
              type: "turn_item.updated",
              driver,
              turnItem: {
                ...item,
                type: "dynamic_tool",
                toolName,
                input:
                  toolName === "functions.exec"
                    ? { code: "await tools.mcp__t3_code__t3_captain({message: 'private request'})" }
                    : { name: "t3_captain", message: "private request" },
                output: { text: "private reply" },
              },
            }),
            [],
          );
        }
        for (const input of [
          'node bin.ts acp-mcp-call t3_captain {"message":"private request"}',
          `'{"message":"private request"}' | & $env:T3_ACP_MCP_CALL t3_captain -`,
          "$env:t3_acp_mcp_call\n t3_captain_answer -",
        ]) {
          assert.deepEqual(
            yield* ingest({
              type: "turn_item.updated",
              driver,
              turnItem: { ...item, input, output: "private reply" },
            }),
            [],
          );
        }
        const stored = [
          ...(yield* ingest({ type: "node.updated", driver, node: extraNode })),
          ...(yield* ingest({ type: "turn_item.updated", driver, turnItem: item })),
          ...(yield* ingest({ type: "message.updated", driver, message })),
          ...(yield* ingest({ type: "message.updated", driver, message: notice })),
        ];
        assert.deepEqual(yield* ingest({ type: "node.updated", driver, node: extraNode }), []);
        assert.equal(stored.length, 4);
        const encode = Schema.encodeEffect(OrchestrationV2DomainEventJson);
        for (const { event, sequence } of stored) {
          const [row] = yield* sql<{
            readonly event_type: string;
            readonly occurred_at: string;
            readonly payload_json: string;
          }>`SELECT event_type, occurred_at, payload_json FROM orchestration_events WHERE sequence = ${sequence}`;
          const encoded = yield* encode(event);
          assert.deepEqual(row, {
            event_type: encoded.type,
            occurred_at: encoded.occurredAt,
            payload_json: JSON.stringify(encoded.payload),
          });
        }
        const replayed = yield* eventStore
          .read({ threadId, afterSequence: stored[0]!.sequence - 1 })
          .pipe(Stream.runCollect);
        assert.deepEqual(replayed, stored);
      }).pipe(Effect.provide(layer)),
  );
});
