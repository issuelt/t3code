import {
  EnvironmentId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "vite-plus/test";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const layerOrchestratorService = OrchestratorMcpService.layer.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
  Layer.provide(SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer))),
);

const environmentId = EnvironmentId.make("environment-mcp-orchestrator-detail");
const projectId = ProjectId.make("project-mcp-orchestrator-detail");
const parentThreadId = ThreadId.make("thread-mcp-orchestrator-parent");
const activeRunId = RunId.make("run-mcp-active");
const taskId = NodeId.make("node-mcp-task-1");
const now = DateTime.makeUnsafe("2026-08-04T12:00:00.000Z");
const parentInstanceId = ProviderInstanceId.make("codex");

const makeScope = (): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session-mcp-orchestrator-detail",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session-mcp-orchestrator-detail",
    providerInstanceId: parentInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

function baseThread(input: {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
}) {
  return {
    id: input.threadId,
    projectId,
    title: input.title,
    createdBy: "user" as const,
    creationSource: "mcp" as const,
    modelSelection: {
      instanceId: input.instanceId,
      model: input.model,
    },
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    branch: null,
    worktreePath: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    archivedAt: null,
    deletedAt: null,
    providerInstanceId: input.instanceId,
    createdAt: now,
    updatedAt: now,
  };
}

function makeRun(input: {
  readonly id: RunId;
  readonly ordinal: number;
  readonly status: "running" | "waiting" | "cancelled" | "queued" | "completed" | "failed";
  readonly instanceId?: ProviderInstanceId;
}) {
  return {
    id: input.id,
    ordinal: input.ordinal,
    status: input.status,
    modelSelection: {
      instanceId: input.instanceId ?? parentInstanceId,
      model: "gpt-5.4",
    },
    providerInstanceId: input.instanceId ?? parentInstanceId,
    requestedAt: now,
    startedAt: input.status === "cancelled" || input.status === "queued" ? null : now,
    completedAt: input.status === "cancelled" || input.status === "completed" ? now : null,
  };
}

it("userDecision leaves one decision per retry key and withdraws it once", async () => {
  const requests: Array<{ id: string; kind: "user_input"; status: string; decision?: string }> = [];
  const dispatched: Array<{ readonly type: string; readonly [key: string]: unknown }> = [];
  const projection = () =>
    ({
      thread: baseThread({
        threadId: parentThreadId,
        title: "Parent",
        instanceId: parentInstanceId,
        model: "gpt-5.4",
      }),
      runs: [
        { ...makeRun({ id: activeRunId, ordinal: 1, status: "running" }), rootNodeId: taskId },
      ],
      runtimeRequests: requests,
    }) as unknown as OrchestrationV2ThreadProjection;
  const layer = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.sync(projection),
          getThreadShell: () =>
            Effect.sync(() => projection().thread as unknown as OrchestrationV2ThreadShell),
          dispatch: (command) => {
            dispatched.push(command);
            if (
              command.type === "user_decision.record" &&
              !requests.some((r) => r.id === command.requestId)
            )
              requests.push({ id: command.requestId, kind: "user_input", status: "pending" });
            const request =
              command.type === "thread.user-input.dismiss"
                ? requests.find((r) => r.id === command.requestId)
                : undefined;
            if (request !== undefined && request.id.endsWith(":answered-first")) {
              // The user's answer commits first, so the dismiss finds nothing pending.
              request.status = "resolved";
              return Effect.fail(
                new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "This question has already been answered.",
                }),
              );
            }
            if (request !== undefined)
              Object.assign(request, { status: "resolved", decision: "cancel" });
            return Effect.succeed({ sequence: dispatched.length, storedEvents: [] });
          },
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        ServerSettings.layerTest(),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-user-decision-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
        } satisfies Partial<ProviderRegistry.ProviderRegistry["Service"]>),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
        NodeCrypto.layer,
      ),
    ),
  );

  await Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const ask = {
      action: "ask",
      question: "Deploy 2.0 to production?",
      clientRequestId: "deploy",
    } as const;
    const asked = yield* service.userDecision(makeScope(), ask);
    const requestId = `runtime-request:user-decision:${parentThreadId}:deploy`;
    expect(asked).toEqual({ requestId, status: "pending" });
    expect(yield* service.userDecision(makeScope(), ask)).toEqual(asked);
    expect(dispatched[0]).toMatchObject({
      type: "user_decision.record",
      runId: activeRunId,
      nodeId: taskId,
      requestId,
      question: {
        id: "decision",
        header: "Decision",
        question: "Deploy 2.0 to production?",
        options: [],
      },
    });
    expect(dispatched[1]).toEqual(dispatched[0]);

    const withdraw = { action: "withdraw", requestId: asked.requestId } as const;
    expect(yield* service.userDecision(makeScope(), withdraw)).toEqual({
      requestId,
      status: "cancelled",
    });
    expect(yield* service.userDecision(makeScope(), withdraw)).toEqual({
      requestId,
      status: "cancelled",
    });
    expect(dispatched.map((command) => command.type)).toEqual([
      "user_decision.record",
      "user_decision.record",
      "thread.user-input.dismiss",
    ]);

    const raced = yield* service.userDecision(makeScope(), {
      action: "ask",
      question: "Rotate the staging key?",
      clientRequestId: "answered-first",
    });
    expect(
      yield* service.userDecision(makeScope(), { action: "withdraw", requestId: raced.requestId }),
    ).toEqual({ requestId: raced.requestId, status: "answered" });

    const noQuestion = yield* service
      .userDecision(makeScope(), { action: "ask" })
      .pipe(Effect.flip);
    expect(noQuestion.code).toBe("invalid_request");
    const unknown = yield* service
      .userDecision(makeScope(), {
        action: "withdraw",
        requestId: RuntimeRequestId.make("runtime-request:other"),
      })
      .pipe(Effect.flip);
    expect(unknown.code).toBe("invalid_request");
  }).pipe(Effect.provide(layer), Effect.runPromise);
});
