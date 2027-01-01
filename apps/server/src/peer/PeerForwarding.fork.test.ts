import * as LaunchNotices from "../mcp/LaunchNotices.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import type { SourceControlCloneRepositoryInput } from "@t3tools/contracts/sourceControl";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HandoffTestkit from "./handoff/ThreadHandoff.testkit.ts";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import { HomeToolkit } from "../mcp/toolkits/home/tools.ts";
import * as HomeHandlers from "../mcp/toolkits/home/handlers.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { notHomeLayer } from "../home/HomeTestkit.ts";
import type { ProjectionTimelinePageOptions } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import { liveThreadShell, liveThreadsLayer } from "../mcp/McpToolAccess.testkit.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerLinkRequests from "./PeerLinkRequests.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const boxThread = ThreadId.make("thread:box-auto");
const boxRun = RunId.make("run:box-auto");

/** What B's thread service was asked to do. */
interface Seen {
  readonly sends: ReadonlyArray<ThreadManagement.ThreadManagementSendInput>;
  readonly waits: ReadonlyArray<ThreadManagement.ThreadManagementWaitInput>;
  readonly reads: ReadonlyArray<ProjectionTimelinePageOptions>;
  readonly launches: ReadonlyArray<ThreadLaunch.ThreadLaunchInput>;
  readonly projects: ReadonlyArray<ProjectService.ProjectCreateInput>;
  readonly clones: ReadonlyArray<SourceControlCloneRepositoryInput>;
  /** Commands dispatched and delegated-task stops, as `<type> <threadId>`. */
  readonly stops: ReadonlyArray<string>;
}
const nothingSeen: Seen = {
  sends: [],
  waits: [],
  reads: [],
  launches: [],
  projects: [],
  clones: [],
  stops: [],
};

/** The box user's own thread, which no link started. */
const usersThread = ThreadId.make("thread:box-users-own");

/**
 * B's threads: one `auto` thread in `boxProject` that the laptop's link
 * started, whose run finishes on the third wait, and the box user's own.
 * Every send and wait is recorded.
 */
const boxThreads = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) => {
  const base = { ...liveThreadShell(boxThread, { runtimeMode: "auto" }), projectId: boxProject };
  const linked = Ref.get(linkSession).pipe(
    Effect.map((sessionId) => ({ ...base, linkOrigin: { sessionId, label: "T3 Code · Laptop" } })),
  );
  const users = { ...liveThreadShell(usersThread, { runtimeMode: "auto" }), projectId: boxProject };
  const run = (status: OrchestrationV2Run["status"]) =>
    ({
      id: boxRun,
      ordinal: 1,
      status,
      modelSelection: base.modelSelection,
      requestedAt: base.createdAt,
      startedAt: null,
      completedAt: null,
    }) as unknown as OrchestrationV2Run;
  const shellOf = (threadId: ThreadId): Effect.Effect<OrchestrationV2ThreadShell | null> =>
    threadId === boxThread ? linked : Effect.succeed(threadId === usersThread ? users : null);
  const projectionOf = (threadId: ThreadId) =>
    shellOf(threadId).pipe(
      Effect.map(
        (thread) =>
          ({ thread, runs: [run("running")], runtimeRequests: [], providerTurns: [] }) as never,
      ),
    );
  return Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: shellOf,
    getProjectThreadRecords: (input) => projectionOf(input.threadId),
    getThreadRecords: (threadId) => projectionOf(threadId),
    getRunCount: () => Effect.succeed(1),
    getTimelinePage: (_threadId, options) =>
      Ref.update(seen, (current) => ({ ...current, reads: [...current.reads, options] })).pipe(
        Effect.as({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
      ),
    listProjectThreads: () => linked.pipe(Effect.map((shell) => [shell] as never)),
    listActiveThreadPage: () =>
      linked.pipe(Effect.map((shell) => ({ total: 1, threads: [shell] }) as never)),
    readShellSnapshot: () =>
      Effect.succeed(linked.pipe(Effect.map((shell) => ({ threads: [shell] }) as never))),
    sendToThread: (input) =>
      Ref.update(seen, (current) => ({ ...current, sends: [...current.sends, input] })).pipe(
        Effect.as({
          run: run("running"),
          delivery: "started",
          dispatch: { sequence: 0, storedEvents: [] },
        } as never),
      ),
    dispatch: (command) =>
      Ref.update(seen, (current) => ({
        ...current,
        stops: [
          ...current.stops,
          `${command.type} ${"threadId" in command ? command.threadId : ""}`,
        ],
      })).pipe(
        // The stop asks the provider to interrupt the thread's running turn.
        Effect.as({
          sequence: 0,
          storedEvents: [
            {
              sequence: 1,
              commandId: command.commandId,
              event: {
                type: "turn-item.updated",
                runId: boxRun,
                payload: {
                  type: "run_interrupt_request",
                  providerTurnId: "provider-turn:box-auto",
                },
              },
            },
          ],
        } as never),
      ),
    stopDelegatedTasks: (input) =>
      Ref.update(seen, (current) => ({
        ...current,
        stops: [...current.stops, `delegated-tasks.stop ${input.threadId}`],
      })),
    waitForThread: (input) =>
      Ref.update(seen, (current) => ({ ...current, waits: [...current.waits, input] })).pipe(
        Effect.as({ threadId: input.threadId, run: run("completed"), timedOut: false }),
      ),
  });
};

/** B launches whatever it is asked to, and records it. */
const boxLaunches = (seen: Ref.Ref<Seen>) =>
  Layer.mock(ThreadLaunch.ThreadLaunchService)({
    launch: (input) =>
      Ref.update(seen, (current) => ({ ...current, launches: [...current.launches, input] })).pipe(
        Effect.as({
          threadId: input.threadId,
          projection: {
            thread: {
              id: input.threadId,
              projectId: input.projectId,
              modelSelection: input.modelSelection,
              title: input.title,
            },
            runs: [],
          },
          resumed: false,
        } as unknown as ThreadLaunch.ThreadLaunchResult),
      ),
  });

/** B clones and registers whatever it is asked to, and records it. */
const boxProjects = (seen: Ref.Ref<Seen>) =>
  Layer.merge(
    Layer.mock(ProjectService.ProjectService)({
      listPage: () => Effect.succeed({ projects: [], nextCursor: null }),
      getById: (id) =>
        Effect.succeed(
          id === boxProject
            ? Option.some({
                id,
                title: "t3code",
                workspaceRoot: "/box/t3code",
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              })
            : Option.none(),
        ),
      create: (input) =>
        Ref.update(seen, (current) => ({
          ...current,
          projects: [...current.projects, input],
        })).pipe(
          Effect.as({
            id: input.projectId,
            title: input.title,
            workspaceRoot: input.workspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-18T00:00:00.000Z",
            updatedAt: "2026-10-18T00:00:00.000Z",
            deletedAt: null,
          }),
        ),
    }),
    Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
      cloneRepository: (input) =>
        Ref.update(seen, (current) => ({ ...current, clones: [...current.clones, input] })).pipe(
          Effect.as({
            cwd: input.destinationPath,
            remoteUrl: "https://github.com/pingdotgg/t3code.git",
            repository: null,
          }),
        ),
    }),
  );

/**
 * The orchestrator and project toolkits on B's real `/mcp`, behind its real
 * OAuth. `linkSession` is filled in once A links, so B's fixture thread reads
 * as one that link started.
 */
const decodeScheduledTask = Schema.decodeUnknownSync(ScheduledTask);

const boxTools = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) =>
  Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerThreadToolkit,
  ).pipe(
    Layer.provide(notHomeLayer),
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(boxThreads(seen, linkSession)),
    Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
    Layer.provide(
      Layer.merge(
        boxLaunches(seen),
        Layer.mock(LaunchNotices.LaunchNotices)({ watch: () => Effect.void }),
      ),
    ),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
    ),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(boxProjects(seen)),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-forwarding-box-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    ),
    Layer.provide(
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed([]),
      }),
    ),
    Layer.provide(
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({
        list: () =>
          Effect.succeed({
            tasks: [
              decodeScheduledTask({
                id: "webhook-fixture",
                title: "Webhook fixture",
                prompt: "Run fixture",
                enabled: true,
                schedule: { type: "webhook", signature: null },
                projectId: boxProject,
                threadId: null,
                workspaceStrategy: { type: "root" },
                modelSelection: { instanceId: "codex", model: "fixture" },
                runtimeMode: "approval-required",
                interactionMode: "default",
                createdBy: "user",
                creationSource: "web",
                createdAt: "2026-11-07T00:00:00.000Z",
                updatedAt: "2026-11-07T00:00:00.000Z",
                nextRunAt: null,
                lastRunAt: null,
                lastRunStatus: "never",
                lastRunError: null,
                runCount: 0,
                webhook: {
                  path: "/hooks/fixture",
                  url: "https://example.invalid/hooks/fixture",
                  hasSecret: false,
                },
              }),
            ],
          }),
      }),
    ),
    Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.mock(PeerLinks.PeerLinks)({}),
        Layer.mock(ThreadImportService.ThreadImportService)({}),
        HandoffTestkit.layerUnused,
        SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
  );

const serveBox = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) =>
  servePeer(box, boxTools(seen, linkSession));

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "peer-forwarding-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "peer-forwarding-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/**
 * Environment A: its own orchestrator toolkit with forwarding, and a thread
 * caller whose modes the test picks. Its local threads never matter here.
 */
const laptopTools = (
  linking: Context.Context<PeerLinks.PeerLinks | import("./PeerMcpClient.ts").PeerMcpClient>,
) =>
  Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.toolkitRegistration(HomeToolkit, HomeHandlers.layer),
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerThreadToolkit,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        notHomeLayer,
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(laptop.environmentId),
          getDescriptor: Effect.succeed(laptop),
        }),
        DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
    Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
    Layer.provide(Layer.mock(ThreadLaunch.ThreadLaunchService)({})),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
    ),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({})),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-forwarding-laptop-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.provide(Layer.mock(LaunchNotices.LaunchNotices)({ watch: () => Effect.void })),
    Layer.provide(PeerForwarding.layer),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(laptop.environmentId),
        getDescriptor: Effect.succeed(laptop),
      }),
    ),
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Effect.succeed(
            threadId === ThreadId.make("thread:laptop-from-desk")
              ? {
                  ...liveThreadShell(threadId, { runtimeMode: "full-access" }),
                  // Work another environment's link started on this laptop.
                  linkOrigin: { sessionId: "session:desk", label: "T3 Code · Desk" },
                }
              : {
                  ...liveThreadShell(
                    threadId,
                    threadId === ThreadId.make("thread:laptop-plan")
                      ? { runtimeMode: "full-access", interactionMode: "plan" }
                      : {
                          runtimeMode:
                            threadId === ThreadId.make("thread:laptop-supervised")
                              ? "approval-required"
                              : "full-access",
                        },
                  ),
                  projectId: ProjectId.make(`project:${threadId}`),
                  providerInstanceId: ProviderInstanceId.make(
                    threadId === ThreadId.make("thread:project-two-native") ? "native" : "codex",
                  ),
                },
          ),
        getProjectThreadRecords: ({ threadId }) =>
          Effect.succeed({
            thread: liveThreadShell(threadId, { runtimeMode: "full-access" }),
          } as never),
      }),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        ServerSettings.layerTest(),
        // No thread here delegated to the box, so a send there is no follow-up.
        Layer.mock(RemoteDelegation.RemoteDelegation)({
          followUp: (_scope, _environmentId, _request, sent) => Effect.succeed(sent),
        }),
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.mergeAll(
          Layer.mock(ThreadImportService.ThreadImportService)({}),
          HandoffTestkit.layerUnused,
          SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
    ),
  );

const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const here = yield* Layer.build(
    laptopTools(linking).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.fresh,
    ),
  );
  const server = Context.get(here, McpServer.McpServer);
  const scopeOf = (
    caller: string,
    capabilities: ReadonlySet<McpInvocationContext.McpCapability> = new Set(["orchestration"]),
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: laptop.environmentId,
    requestNamespace: `provider-session:${caller}`,
    thread: {
      threadId: ThreadId.make(caller),
      providerSessionId: `provider-session:${caller}`,
      providerInstanceId: ProviderInstanceId.make(
        caller === "thread:project-two-native" ? "native" : "codex",
      ),
    },
    client: undefined,
    capabilities,
    issuedAt: 1,
  });
  const call = (
    caller: string,
    name: string,
    args: Record<string, unknown>,
    capabilities?: ReadonlySet<McpInvocationContext.McpCapability>,
    threadGroups?: boolean,
  ) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scopeOf(caller, capabilities),
        ...(threadGroups === undefined ? {} : { threadGroups }),
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  const callClient = (
    name: string,
    args: Record<string, unknown>,
    access: "read-only" | "full-access",
  ) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: laptop.environmentId,
        requestNamespace: "client:external",
        thread: undefined,
        client: { sessionId: "external", label: "External", access },
        capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
        issuedAt: 1,
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  const callAsClient = (name: string, args: Record<string, unknown>) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scopeOf("outside-client"),
        requestNamespace: "client:session-1",
        thread: undefined,
        client: { sessionId: "session-1", label: "claude.ai", access: "read-only" },
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  return { links: Context.get(linking, PeerLinks.PeerLinks), call, callClient, callAsClient };
});

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

it.effect("only the same Home reuses a linked send across provider sessions", () =>
  Effect.gen(function* () {
    const seen = yield* Ref.make<Seen>(nothingSeen);
    const session = yield* Ref.make("");
    const remote = yield* serveBox(seen, session);
    const here = yield* Layer.build(
      PeerForwarding.layer.pipe(
        Layer.provide(liveThreadsLayer),
        Layer.provideMerge(layerLinkingEnvironment(laptop)),
      ),
    );
    yield* linkTo(Context.get(here, PeerLinks.PeerLinks), remote, "auto");
    yield* Ref.set(session, (yield* remote.linkedSessions)[0]!.sessionId);
    const settings = Context.get(here, ServerSettings.ServerSettingsService);
    const { home } = yield* settings.getSettings;
    const first = ThreadId.make("home:first");
    const second = ThreadId.make("home:second");
    const send = (
      threadId: ThreadId,
      providerSessionId: string,
      clientRequestId = "same",
      environmentId = laptop.environmentId,
    ) =>
      Context.get(here, PeerForwarding.PeerForwarding).call(
        {
          environmentId,
          requestNamespace: providerSessionId,
          thread: {
            threadId,
            providerSessionId,
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          capabilities: new Set(["orchestration"]),
          client: undefined,
          issuedAt: 1,
        },
        OrchestratorToolkit.tools.t3_thread_send,
        box.environmentId,
        {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Once",
          clientRequestId,
        },
      );

    yield* settings.updateSettings({ home: { ...home, threadId: first } });
    yield* send(first, "initial");
    yield* send(first, "resumed");
    yield* send(first, "resumed", "new");
    yield* send(first, "resumed", "same", EnvironmentId.make("other"));
    yield* settings.updateSettings({ home: { ...home, threadId: second } });
    expect((yield* send(first, "resumed").pipe(Effect.flip)).code).toBe("capability_denied");
    yield* send(second, "resumed");
    const ordinary = ThreadId.make("thread:ordinary");
    yield* send(ordinary, "initial");
    yield* send(ordinary, "resumed");

    const ids = (yield* Ref.get(seen)).sends.map((input) => input.commandId);
    expect(ids).toHaveLength(7);
    expect(ids[1]).toBe(ids[0]);
    expect(new Set(ids).size).toBe(6);
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("an external client reaches a linked environment and respects its own access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const session = yield* Ref.make("");
      const boxServer = yield* serveBox(seen, session);
      const laptopServer = yield* makeLaptop;
      yield* linkTo(laptopServer.links, boxServer, "auto");
      yield* Ref.set(session, (yield* boxServer.linkedSessions)[0]!.sessionId);
      const listed = yield* laptopServer.callClient(
        "t3_thread_list",
        { environmentId: box.environmentId, projectId: boxProject },
        "read-only",
      );
      expect(listed.isError).toBe(false);
      expect(listed.structuredContent).toMatchObject({ threads: [{ threadId: boxThread }] });
      const denied = yield* laptopServer.callClient(
        "t3_thread_send",
        {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "No",
          clientRequestId: "external",
        },
        "read-only",
      );
      expect(failureOf(denied)?.code).toBe("capability_denied");
      const sent = yield* laptopServer.callClient(
        "t3_thread_send",
        {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Continue",
          clientRequestId: "external",
        },
        "full-access",
      );
      expect(sent.isError).toBe(false);
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  {
    name: "names the setting when the machine there has Thread groups off",
    capabilities: { threadGroups: true },
    expected:
      'Thread groups is off on "Box". Turn it on with t3_environment_preferences_update (threadGroupsEnabled: true) and this environmentId, or the user can in its Settings → Labs.',
  },
  {
    name: "says an older machine there has no thread groups",
    capabilities: {},
    expected: '"Box" runs a T3 Code version without thread groups. It needs an update first.',
  },
])("a thread group call to a linked environment $name", ({ capabilities, expected }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const session = yield* Ref.make("");
      const boxServer = yield* servePeer(
        descriptorOf("environment-box", "Box", capabilities),
        boxTools(seen, session),
      );
      const laptopServer = yield* makeLaptop;
      yield* linkTo(laptopServer.links, boxServer, "full-access");
      const result = yield* laptopServer.call(
        "thread:laptop-home",
        "t3_thread_group",
        {
          environmentId: box.environmentId,
          threadId: boxThread,
          action: "group",
          group: { id: "group-fixture", name: "Fixture" },
        },
        undefined,
        true,
      );
      expect(failureOf(result)).toMatchObject({ code: "capability_denied", message: expected });
      expect((yield* Ref.get(seen)).stops).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
