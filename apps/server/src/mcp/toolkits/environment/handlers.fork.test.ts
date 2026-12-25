import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../../resourceTelemetry/NativeTelemetryClient.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:groups");
const threadId = ThreadId.make("thread:groups");
const projectId = ProjectId.make("project:groups");
const runId = RunId.make("run:groups");

// A live full-access caller, which may change environment preferences.
const seedCaller = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* (yield* ProjectStore.ProjectStoreV2).apply({
      sequence: 1,
      eventId: EventId.make("seed:project:groups"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-12-22T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Groups",
        workspaceRoot: "/workspace/groups",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-12-22T00:00:00.000Z",
        updatedAt: "2026-12-22T00:00:00.000Z",
      },
    });
    const shell = { ...liveThreadShell(threadId), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:groups"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:groups"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:groups:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* (yield* EventSink.EventSinkV2).write({ events });
  }),
);

/** A policy that locks `threadGroupsEnabled`, refusing as the live settings service does. */
const lockedByPolicy = Layer.effect(
  Settings.ServerSettingsService,
  Effect.map(Settings.ServerSettingsService, (real) =>
    Settings.ServerSettingsService.of({
      ...real,
      updateSettings: (patch) =>
        "threadGroupsEnabled" in patch
          ? Effect.fail(
              new ServerSettingsError({
                settingsPath: "/test/settings.json",
                operation: "write-managed-setting",
                managedSetting: "threadGroupsEnabled",
                managedBy: "Example Corp",
              }),
            )
          : real.updateSettings(patch),
    }),
  ),
);

const layerEnvironment = (locked: boolean) => {
  const layerBase = seedCaller.pipe(
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "t3-mcp-environment-groups-",
        name: "mcp-environment-groups",
        environmentDescriptor: {
          environmentId,
          label: "Test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        },
      }),
    ),
  );
  const layerSettings = locked ? lockedByPolicy.pipe(Layer.provideMerge(layerBase)) : layerBase;
  const layerSignIn = Layer.merge(
    layerSettings,
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(layerSettings),
    ),
  );
  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerSignIn,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:groups",
          thread: {
            threadId,
            providerSessionId: "provider:groups",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        HostResources.layer.pipe(
          Layer.provide(NativeTelemetryClient.layerTest()),
          Layer.provide(layerSignIn),
        ),
      ),
    ),
  );
};

it.effect("t3_environment_preferences_update turns Thread groups on, and the read shows it", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const updated = yield* toolkit
      .handle("t3_environment_preferences_update", { threadGroupsEnabled: true })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(updated.at(-1)?.result).toMatchObject({ threadGroupsEnabled: true });
    const saved = yield* (yield* Settings.ServerSettingsService).getSettings;
    expect(saved.threadGroupsEnabled).toBe(true);
    // `t3_environment_read` shows this same view; its machine sample needs a live clock.
    expect(EnvironmentHandlers.preferences(saved)).toMatchObject({ threadGroupsEnabled: true });
  }).pipe(Effect.provide(layerEnvironment(false))),
);

it.effect("t3_environment_preferences_update says who locked Thread groups", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const refused = yield* toolkit
      .handle("t3_environment_preferences_update", { threadGroupsEnabled: true })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(refused.at(-1)?.result).toMatchObject({
      code: "capability_denied",
      message: "threadGroupsEnabled is managed by Example Corp and cannot be changed.",
    });
  }).pipe(Effect.provide(layerEnvironment(true))),
);
