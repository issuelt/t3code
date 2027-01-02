import { expect, it } from "@effect/vitest";
import { HomeUnavailableError } from "@t3tools/contracts/home";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as ProjectService from "../project/ProjectService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as SqlClient from "effect/sql/SqlClient";
import * as DateTime from "effect/DateTime";
import * as CaptainRouting from "../home/CaptainRouting.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as CaptainService from "../home/CaptainService.ts";
import * as FleetService from "../home/FleetService.ts";
import * as HomeWorkspace from "../home/HomeWorkspace.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { HomeToolkit } from "./toolkits/home/tools.ts";
import * as HomeHandlers from "./toolkits/home/handlers.ts";
import * as HomeFailover from "../home/HomeFailover.ts";
import * as HomeService from "../home/HomeService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";

const supervisedThreadId = ThreadId.make("thread:supervised");
const planThreadId = ThreadId.make("thread:plan");
const fullAccessThreadId = ThreadId.make("thread:full-access");
const endedThreadId = ThreadId.make("thread:ended");
const backgroundThreadId = ThreadId.make("thread:background");
const oldProviderThreadId = ThreadId.make("thread:old-provider-background");
const archivedThreadId = ThreadId.make("thread:archived-background");
const unknownOwnerThreadId = ThreadId.make("thread:unknown-background-owner");

const backgroundShell = (threadId: ThreadId, providerInstanceId: ProviderInstanceId) => ({
  ...liveThreadShell(threadId, { activeRunId: null }),
  pendingBackgroundTasks: [
    { taskId: "task:background", kind: "subagent" as const, providerInstanceId },
  ],
});

const shells = new Map([
  [supervisedThreadId, liveThreadShell(supervisedThreadId, { runtimeMode: "approval-required" })],
  [
    planThreadId,
    liveThreadShell(planThreadId, { runtimeMode: "approval-required", interactionMode: "plan" }),
  ],
  [fullAccessThreadId, liveThreadShell(fullAccessThreadId)],
  [endedThreadId, liveThreadShell(endedThreadId, { activeRunId: null })],
  [backgroundThreadId, backgroundShell(backgroundThreadId, ProviderInstanceId.make("codex"))],
  [oldProviderThreadId, backgroundShell(oldProviderThreadId, ProviderInstanceId.make("claude"))],
  [
    archivedThreadId,
    {
      ...backgroundShell(archivedThreadId, ProviderInstanceId.make("codex")),
      archivedAt: liveThreadShell(archivedThreadId).updatedAt,
    },
  ],
  [
    unknownOwnerThreadId,
    {
      ...liveThreadShell(unknownOwnerThreadId, { activeRunId: null }),
      pendingBackgroundTasks: [{ taskId: "task:unknown", kind: "subagent" as const }],
    },
  ],
]);

const threadCaller = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const probe = {
  success: Schema.Struct({ ran: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
};
const ProbeToolkit = Toolkit.make(
  Tool.make("reads", probe),
  Tool.make("reads_as_caller", probe).annotate(
    McpSchema.EnabledWhen,
    McpInvocationContext.hiddenFromOutsideClients,
  ),
  Tool.make("acts_as_caller", probe).annotate(
    McpSchema.EnabledWhen,
    McpInvocationContext.hiddenFromOutsideClients,
  ),
  Tool.make("writes", probe),
  Tool.make("writes_with_capability", probe),
  Tool.make("writes_threads", {
    ...probe,
    parameters: Schema.Struct({ threadId: Schema.optional(ThreadId) }),
  }),
  Tool.make("starts_threads", {
    ...probe,
    parameters: Schema.Struct({
      runtimeMode: Schema.optional(RuntimeMode),
      interactionMode: Schema.optional(ProviderInteractionMode),
    }),
  }),
  Tool.make("writes_environment", probe),
  Tool.make("writes_owner_work", probe),
);
const ran = Effect.succeed({ ran: "ran" });
const probeHandlers: McpToolAccess.Handlers<typeof ProbeToolkit.tools> = {
  reads: McpToolAccess.reads(() => ran),
  reads_as_caller: McpToolAccess.readsAsCaller(() => ran),
  acts_as_caller: McpToolAccess.actsAsCaller(() => ran),
  writes: McpToolAccess.writes(() => ran),
  writes_with_capability: McpToolAccess.writesWithCapability(() => ran),
  writes_threads: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    () => ran,
  ),
  starts_threads: McpToolAccess.startsThreads(
    (input) => input,
    (_, modes) => Effect.succeed({ ran: `${modes.runtimeMode}/${modes.interactionMode}` }),
    "stamped",
  ),
  writes_environment: McpToolAccess.writesEnvironment(() => ran),
  writes_owner_work: McpToolAccess.writesOwnerWork("drive owner work", () => ran),
};

const unchecked = () => ran;

// `@ts-expect-error` fails the build if one ever compiles. Never called.
export const refusedAtCompileTime = () => {
  McpToolAccess.toLayer(ProbeToolkit, {
    ...probeHandlers,
    // @ts-expect-error a handler that skips its declaration
    reads: unchecked,
  });
  McpToolAccess.toLayer(ProbeToolkit, {
    ...probeHandlers,
    // @ts-expect-error a declaration's fields copied onto an unchecked handler
    reads: Object.assign(
      unchecked,
      McpToolAccess.reads(() => ran),
    ),
  });
  // @ts-expect-error a declaration built outside McpToolAccess
  McpToolAccess.Declaration.make(unchecked);
  // @ts-expect-error a declaration constructed directly
  new McpToolAccess.Declaration(unchecked); // oxlint-disable-line eslint/no-new -- This type-contract test checks direct construction.
  // @ts-expect-error a handlers layer built outside McpToolAccess
  McpToolAccess.HandlersLayer.make(Layer.empty);
  // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- never-called compile-time probe; the registration's inferred error type is irrelevant
  McpHttpServer.toolkitRegistration(
    ProbeToolkit,
    // @ts-expect-error a handlers layer that skipped `McpToolAccess.toLayer`
    ProbeToolkit.toLayer({
      reads: unchecked,
      reads_as_caller: unchecked,
      acts_as_caller: unchecked,
      writes: unchecked,
      writes_with_capability: unchecked,
      writes_threads: unchecked,
      starts_threads: unchecked,
      writes_environment: unchecked,
      writes_owner_work: unchecked,
    }),
  );
};

const decodeOutcome = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([Schema.Struct({ ran: Schema.String }), Schema.Struct({ code: Schema.String })]),
  ),
);

const call = (
  tool: string,
  scope: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown> = {},
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: tool, arguments: args })),
    Effect.flatMap(({ content }) =>
      decodeOutcome(content.map((part) => (part.type === "text" ? part.text : "")).join("")),
    ),
    Effect.map((outcome) => ("code" in outcome ? outcome.code : outcome.ran)),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );
const fullAccess = threadCaller(fullAccessThreadId);

const box = EnvironmentId.make("environment-box");
const here = EnvironmentId.make("environment");
const linkedProbe = {
  ...probe,
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
  }),
};
/** Runs here, and tells whether `environmentId` reached the handler. */
const ranHere = <P extends object>(params: P) =>
  Effect.succeed({ ran: "environmentId" in params ? "saw environmentId" : "here" });

it.effect("sends Home's calls to another environment over its link, as any agent's", () => {
  const toolkit = Toolkit.make(
    Tool.make("t3_thread_list", linkedProbe),
    Tool.make("t3_thread_send", linkedProbe),
    Tool.make("t3_project_create", linkedProbe),
  );
  const layer = McpHttpServer.toolkitRegistration(
    toolkit,
    McpToolAccess.toLayer(toolkit, {
      t3_thread_list: McpToolAccess.reads(ranHere),
      t3_thread_send: McpToolAccess.writes(ranHere),
      t3_project_create: McpToolAccess.writesEnvironment(ranHere),
    }),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(Layer.mock(HomeService.HomeService)({ isHome: () => Effect.succeed(true) })),
    Layer.provide(
      Layer.mock(PeerForwarding.PeerForwarding)({
        call: (_scope, tool, environmentId) =>
          Effect.succeed({ ran: `${tool.name} in ${environmentId}` } as never),
      }),
    ),
    Layer.provideMerge(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
      }),
    ),
  );
  return Effect.gen(function* () {
    for (const tool of ["t3_thread_list", "t3_thread_send", "t3_project_create"]) {
      expect(yield* call(tool, fullAccess, { environmentId: box })).toBe(
        `${tool} in environment-box`,
      );
    }
  }).pipe(Effect.provide(layer));
});

it.effect("Home lists the environments linked to its own", () => {
  const windows = EnvironmentId.make("environment-windows");
  const layer = McpHttpServer.toolkitRegistration(HomeToolkit, HomeHandlers.layer).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(Layer.mock(CaptainService.CaptainService)({})),
    Layer.provide(Layer.mock(FleetService.FleetService)({})),
    Layer.provide(Layer.mock(HomeWorkspace.HomeWorkspace)({ root: "/home" })),
    Layer.provide(Layer.mock(HomeService.HomeService)({ isHome: () => Effect.succeed(true) })),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({ label: "this mac" } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(PeerLinks.PeerLinks)({
        disabled: undefined,
        list: Effect.succeed([
          { environmentId: windows, label: "windows", status: "reachable" } as never,
          { environmentId: box, label: "box", status: "unreachable" } as never,
        ]),
      }),
    ),
    Layer.provideMerge(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
      }),
    ),
  );
  return McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: "t3_environment_list", arguments: {} })),
    Effect.map(({ structuredContent }) =>
      expect(structuredContent).toEqual({
        currentEnvironmentId: here,
        environments: [
          { environmentId: here, label: "this mac", connected: true, current: true },
          { environmentId: windows, label: "windows", connected: true, current: false },
          { environmentId: box, label: "box", connected: false, current: false },
        ],
      }),
    ),
    Effect.provideService(McpInvocationContext.McpInvocationContext, fullAccess),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
    Effect.provide(layer),
  );
});

it.effect("consultations require a live full-access agent or an authenticated Home link", () => {
  const callers: string[] = [];
  const layer = McpHttpServer.toolkitRegistration(HomeToolkit, HomeHandlers.layer).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mock(CaptainService.CaptainService)({
        consult: (actor, input) => {
          if (input.task || input.message) {
            const error = new HomeUnavailableError({ message: "Choose an active project." });
            return input.clientRequestId === "started"
              ? CaptainRouting.dispatchStarted.pipe(Effect.andThen(Effect.fail(error)))
              : Effect.fail(error);
          }
          callers.push(actor.threadId);
          return Effect.succeed({ captains: [] });
        },
        answer: (actor) => {
          callers.push(actor.environmentId + "/" + actor.threadId);
          return Effect.succeed({ text: "answer", kind: "private" as const });
        },
      }),
    ),
    Layer.provide(Layer.mock(FleetService.FleetService)({})),
    Layer.provide(Layer.mock(HomeWorkspace.HomeWorkspace)({ root: "/home" })),
    Layer.provide(Layer.mock(HomeService.HomeService)({ isHome: () => Effect.succeed(false) })),
    Layer.provide(Layer.mock(ServerEnvironment.ServerEnvironment)({})),
    Layer.provideMerge(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
      }),
    ),
  );
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (
      scope: McpInvocationContext.McpInvocationScope,
      answer = false,
      args: Record<string, unknown> = {},
    ) =>
      server
        .callTool(
          answer
            ? {
                name: "t3_captain_answer",
                arguments: { homeThreadId: "home:here", name: "Home", history: "request" },
              }
            : { name: "t3_captain", arguments: args },
        )
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
    const client = {
      sessionId: "session",
      label: "home",
      access: "full-access" as const,
      linked: true,
      senderThread: { environmentId: box, threadId: ThreadId.make("home:linked"), title: "Home" },
    };
    for (const scope of [
      threadCaller(planThreadId),
      threadCaller(endedThreadId),
      { ...fullAccess, thread: undefined, client: { ...client, linked: false } },
      { ...fullAccess, thread: undefined, client: { ...client, access: "read-only" as const } },
      {
        ...fullAccess,
        thread: undefined,
        client: {
          ...client,
          senderThread: { ...client.senderThread, threadId: fullAccessThreadId },
        },
      },
    ])
      expect((yield* call(scope)).isError).toBe(true);
    expect(callers).toEqual([]);
    yield* call({ ...fullAccess, thread: undefined, client });
    expect(callers).toEqual(["home:linked"]);

    const linked = { ...fullAccess, thread: undefined, client };
    const task = {
      role: "coordinator",
      projectId: "missing",
      task: "Inspect",
      clientRequestId: "setup",
    };
    for (const [scope, input, code] of [
      [linked, task, "captain_not_dispatched"],
      [
        linked,
        { threadId: "captain", message: "private", clientRequestId: "setup" },
        "captain_not_dispatched",
      ],
      [
        linked,
        { threadId: "captain", message: "private", clientRequestId: "started" },
        "invalid_request",
      ],
      [linked, { ...task, clientRequestId: "started" }, "invalid_request"],
      [{ ...linked, client: { ...client, linked: false } }, task, "capability_denied"],
    ] as const) {
      const result = yield* call(scope, false, input);
      expect(result.isError).toBe(true);
      const [part] = result.content;
      expect(part?.type === "text" && JSON.parse(part.text)).toMatchObject({
        _tag: "OrchestratorMcpFailure",
        code,
      });
    }

    const captain = {
      ...client,
      senderThread: { ...client.senderThread, threadId: fullAccessThreadId },
    };
    expect(
      yield* call(
        { ...fullAccess, thread: undefined, client: { ...captain, linked: false } },
        true,
      ).pipe(Effect.flip),
    ).toMatchObject({ _tag: "InvalidParams" });
    for (const invalid of [
      client,
      { ...captain, access: "auto" as const },
      {
        ...captain,
        senderThread: { ...captain.senderThread, environmentId: fullAccess.environmentId },
      },
    ]) {
      expect(
        (yield* call({ ...fullAccess, thread: undefined, client: invalid }, true)).isError,
      ).toBe(true);
    }
    expect(callers).toEqual(["home:linked"]);
    yield* call({ ...fullAccess, thread: undefined, client: captain }, true);
    expect(callers).toEqual(["home:linked", box + "/" + fullAccessThreadId]);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "routes only current Home tasks and records a single receipt after a lost linked response",
  () => {
    const homeThreadId = ThreadId.make("home:current");
    const home = threadCaller(homeThreadId);
    const runId = RunId.make("run:mcp-test");
    const seen: unknown[] = [];
    const forwarded: unknown[] = [];
    let online = true;
    let lost = true;
    const delivered = (environmentId: EnvironmentId) => ({
      environmentId,
      name: "Technical",
      projectId: ProjectId.make("project"),
      threadId: ThreadId.make("captain"),
      runId: RunId.make("delivery"),
      delivery: "started" as const,
      link: "thread",
    });
    let repointed: ProjectId | null = null;
    const clone = (id: ProjectId) => ({
      id,
      title: "App",
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      archivedAt: null,
      deletedAt: null,
      defaultModelSelection: null,
      scripts: [],
      workspaceRoot: id === "nested" ? "/clone/nested" : "/clone",
      repositoryIdentity: {
        canonicalKey:
          id === "other" || id === repointed ? "github.com/other/app" : "github.com/example/app",
        rootPath: "/clone",
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "https://github.com/example/app.git",
        },
      },
    });
    const dependencies = Layer.mergeAll(
      Layer.mock(ProjectService.ProjectService)({
        getById: (id, options) =>
          options?.resolveRepository ? Effect.succeedSome(clone(id)) : Effect.succeedNone,
      }),
      NodeCrypto.layer,
      Sqlite.layerMemory,
      ServerSettings.layerTest({ home: { threadId: homeThreadId } }),
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(here),
        getDescriptor: Effect.succeed(descriptorOf(here, "Here")),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
      }),
      Layer.mock(HomeWorkspace.HomeWorkspace)({ root: "/home" }),
      Layer.mock(HomeService.HomeService)({ isHome: (id) => Effect.succeed(id === homeThreadId) }),
      Layer.mock(FleetService.FleetService)({}),
      Layer.mock(CaptainService.CaptainService)({
        consult: (_, input) => {
          if (!input.task) return Effect.succeed({ captains: [] });
          seen.push([here, input.clientRequestId]);
          return Effect.succeed(delivered(here));
        },
      }),
      Layer.mock(PeerLinks.PeerLinks)({
        disabled: undefined,
        list: Effect.sync(() => [
          {
            environmentId: box,
            label: "Box",
            status: online ? ("reachable" as const) : ("unreachable" as const),
            supportsCaptainTasks: true,
            access: "full-access" as const,
            linkedAt: DateTime.makeUnsafe(0),
            expiresAt: DateTime.makeUnsafe(1),
            urls: [],
            lastError: null,
            lastReachedAt: null,
          },
        ]),
      }),
      Layer.succeed(PeerMcpClient.PeerMcpClient, {
        call: (input) => {
          if (input.tool === "t3_project_read")
            return Effect.succeed(clone(ProjectId.make(String(input.arguments.projectId))));
          seen.push([input.environmentId, input.arguments.clientRequestId]);
          forwarded.push(input.arguments);
          if (lost) {
            lost = false;
            return Effect.fail(
              new OrchestratorMcpFailure({ code: "orchestration_error", message: "Reply lost" }),
            );
          }
          return Effect.succeed(delivered(input.environmentId));
        },
      }),
    );
    const services = McpHttpServer.toolkitRegistration(HomeToolkit, HomeHandlers.layer).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(PeerForwarding.layer),
      Layer.provideMerge(dependencies),
    );
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id,thread_id,ordinal,provider,status,requested_at,payload_json) VALUES
      (${runId},${homeThreadId},1,'test','running','now','{"startedByUser":true}')`;
      const service = yield* CaptainRouting.make;
      const server = yield* McpServer.McpServer;
      const send = (args: Record<string, unknown>, scope = home) =>
        server
          .callTool({ name: "t3_captain", arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );
      const task = { role: "technical", task: "Review", clientRequestId: "stable" };
      const receipts = { homeThreadId, runIds: [runId] };
      const local = { environmentId: here, projectId: ProjectId.make("different-local-id") };
      const host = { environmentId: box, projectId: delivered(box).projectId };
      const request = {
        ...task,
        role: "coordinator",
        projectId: local.projectId,
        clientRequestId: "coordinator",
      };
      const choice = {
        key: JSON.stringify(["repo", "github.com/example/app", ""]),
        members: [local, host],
        host,
        enabled: false,
        threadId: null,
      };
      expect((yield* send(task, fullAccess)).isError).toBe(true);
      expect((yield* send(task, threadCaller(ThreadId.make("home:old")))).isError).toBe(true);
      expect((yield* send({ ...task, environmentId: box })).isError).toBe(true);
      expect(
        (yield* send({
          role: "technical",
          message: "private",
          clientRequestId: "advice",
          environmentId: box,
        })).isError,
      ).toBe(true);
      expect(seen).toEqual([]);
      expect((yield* send({ ...task, clientRequestId: "local" })).structuredContent).toEqual(
        delivered(here),
      );
      yield* service.configure({
        coordinationOnly: true,
        workers: [{ environmentId: box, mode: "preferred" }],
      });
      expect((yield* send({})).structuredContent).toEqual({ captains: [] });
      expect((yield* send(task)).isError).toBe(true);
      expect((yield* send(request)).isError).toBe(true);
      yield* service.configure({ homeThreadId, coordinator: choice });
      const coordinator = { ...choice, enabled: true, threadId: delivered(box).threadId };
      yield* service.configure({ homeThreadId, coordinator });
      online = false;
      expect((yield* send(request)).isError).toBe(true);
      expect((yield* service.receipts(receipts)).items).toHaveLength(1);
      online = true;
      yield* service.configure({
        coordinationOnly: false,
        workers: [{ environmentId: box, mode: "enabled" }],
      });
      expect((yield* send(request)).isError).toBe(true);
      expect((yield* send(request)).structuredContent).toEqual(delivered(box));
      expect(seen).toEqual([
        [here, "local"],
        [box, "coordinator"],
        [box, "coordinator"],
      ]);
      expect(forwarded.at(-1)).toMatchObject({
        role: "coordinator",
        projectId: host.projectId,
        threadId: coordinator.threadId,
      });
      expect((yield* service.receipts(receipts)).items.map((row) => row.environmentId)).toEqual([
        here,
        box,
      ]);
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        home: {
          ...(yield* settings.getSettings).home,
          ownership: {
            threadId: homeThreadId,
            explicit: true,
            established: true,
            technicalThreadId: null,
          },
        },
      });
      yield* service.configure({
        coordinationOnly: false,
        workers: [{ environmentId: box, mode: "preferred" }],
      });
      expect((yield* send({ ...task, clientRequestId: "claimed" })).structuredContent).toEqual(
        delivered(here),
      );
      expect(
        (yield* send({ ...task, clientRequestId: "remote", environmentId: box })).isError,
      ).toBe(true);
      expect(forwarded).toHaveLength(2);
      expect(
        (yield* service.receipts(receipts)).items.find((row) => row.environmentId === box),
      ).toMatchObject({
        environmentId: box,
        threadId: coordinator.threadId,
      });
      const later = {
        ...request,
        environmentId: box,
        projectId: "later",
        clientRequestId: "later",
      };
      expect((yield* send({ ...later, projectId: "nested" })).isError).toBe(true);
      expect((yield* send({ ...request, projectId: "other" })).isError).toBe(true);
      expect(
        (yield* send({ ...request, projectId: "local-later", clientRequestId: "local-later" }))
          .structuredContent,
      ).toEqual(delivered(box));
      expect((yield* send(later)).structuredContent).toEqual(delivered(box));
      expect(forwarded.at(-1)).toMatchObject({
        projectId: host.projectId,
        threadId: coordinator.threadId,
      });
      for (const id of [local.projectId, host.projectId]) {
        repointed = id;
        const stale = { ...request, clientRequestId: "repointed:" + id };
        expect((yield* send(stale)).isError).toBe(true);
        expect(forwarded).toHaveLength(4);
      }
      repointed = null;
      expect((yield* service.read()).coordinators).toEqual([coordinator]);
      yield* service.configure({ homeThreadId, coordinator: { ...coordinator, enabled: false } });
      expect((yield* send({ ...request, clientRequestId: "disabled" })).isError).toBe(true);
      expect(forwarded).toHaveLength(4);
    }).pipe(Effect.provide(services));
  },
);

it.effect(
  "Home only reserves commands, including retryable launches, and skips history and pending reads",
  () => {
    const home = ThreadId.make("home:active");
    const toolkit = Toolkit.make(
      Tool.make("task_status", probe).annotate(
        McpSchema.EnabledWhen,
        McpInvocationContext.hiddenFromOutsideClients,
      ),
      Tool.make("t3_thread_read", probe).annotate(Tool.Readonly, false),
      Tool.make("t3_thread_launch", {
        ...probe,
        parameters: Schema.Struct({ clientRequestId: Schema.String }),
      }),
      Tool.make("t3_pending_request", {
        ...probe,
        parameters: Schema.Struct({
          action: Schema.Literals(["list", "read", "respond"]),
          requestId: Schema.String,
        }),
      }),
    );
    const guarded: Array<string | undefined> = [];
    let replayable = false;
    const layer = McpHttpServer.toolkitRegistration(
      toolkit,
      McpToolAccess.toLayer(toolkit, {
        t3_pending_request: McpToolAccess.either(
          (input) => input.action !== "respond",
          McpToolAccess.reads(ranHere),
          McpToolAccess.writes(ranHere),
        ),
        task_status: McpToolAccess.actsAsCaller(() => ran),
        t3_thread_read: McpToolAccess.readsHistory(() => ran),
        t3_thread_launch: McpToolAccess.writes(ranHere),
      }),
    ).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(
        Layer.mock(HomeFailover.HomeFailover)({
          guard: (_id, key, invoke, options) => {
            if (key?.includes("t3_thread_launch")) replayable = !!options?.retryTarget;
            guarded.push(key);
            return invoke;
          },
        }),
      ),
      Layer.provideMerge(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(liveThreadShell(home)),
        }),
      ),
    );
    return Effect.gen(function* () {
      for (const action of ["list", "read", "respond"])
        expect(
          yield* call("t3_pending_request", threadCaller(home), { action, requestId: "approval" }),
        ).toBe("here");
      yield* call("task_status", threadCaller(home));
      yield* call("t3_thread_read", threadCaller(home));
      yield* call("t3_thread_launch", threadCaller(home), { clientRequestId: "inspect" });
      expect(guarded).toEqual([
        expect.stringContaining("approval"),
        expect.stringContaining("inspect"),
      ]);
      expect(replayable).toBe(true);
    }).pipe(Effect.provide(layer));
  },
);
