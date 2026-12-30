import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HandoffTestkit from "../../peer/handoff/ThreadHandoff.testkit.ts";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import { notHomeLayer } from "../../home/HomeTestkit.ts";
import * as HomeService from "../../home/HomeService.ts";
import * as HomeRemoteRequests from "../../home/HomeRemoteRequests.ts";
import * as FleetService from "../../home/FleetService.ts";
import * as HomeWorkspace from "../../home/HomeWorkspace.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";

const layerOrchestratorToolkit = McpHttpServer.layerOrchestratorToolkit.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

const threadId = ThreadId.make("mcp-core-thread");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("mcp-core-environment"),
  requestNamespace: "mcp-core-session",
  thread: {
    threadId,
    providerSessionId: "mcp-core-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-core", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-core", version: "1" },
  },
  getClient: Effect.die("unused"),
});

it.effect("thread search links identify the environment that returned them", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const search = (args: Record<string, unknown>) =>
      server
        .callTool({ name: "t3_thread_search", arguments: { query: "work slow lag", ...args } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    expect((yield* search({})).structuredContent).toMatchObject({
      matches: [],
      next: expect.stringContaining("allProjects: true"),
    });
    expect((yield* search({ allProjects: true })).structuredContent).toMatchObject({
      matches: [
        { link: "[Work](t3-thread://v2/mcp-core-environment/worker)", missingWords: ["lag"] },
      ],
    });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerThreadToolkit.pipe(
        Layer.provide(
          Layer.mock(ThreadSearch.ThreadSearch)({
            searchThreads: ({ projectId }) =>
              Effect.succeed({
                matches:
                  projectId !== undefined
                    ? []
                    : [
                        {
                          threadId: ThreadId.make("worker"),
                          projectId: ProjectId.make("project"),
                          title: "Work",
                          source: "title",
                          missingWords: ["lag"],
                        },
                      ],
              }),
          }),
        ),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        ),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(notHomeLayer),
      ),
    ),
  ),
);

/** The orchestrator toolkit with the given Home services, for Home routing tests. */
const homeToolkitLayer = (
  home: Layer.Layer<
    | HomeService.HomeService
    | HomeWorkspace.HomeWorkspace
    | FleetService.FleetService
    | HomeRemoteRequests.HomeRemoteRequests
  >,
  forwarding: Layer.Layer<PeerForwarding.PeerForwarding> = Layer.mock(
    PeerForwarding.PeerForwarding,
  )({}),
  threads: Partial<ThreadManagement.ThreadManagementService["Service"]> = {},
) =>
  layerOrchestratorToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Effect.succeed(McpToolAccessTestkit.liveThreadShell(threadId)),
        registerCoordinationRequest: () => Effect.void,
        ...threads,
      }),
    ),
    Layer.provide(home),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-core-toolkit-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
    Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
    Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
    Layer.provide(forwarding),
    Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({ get: () => Effect.succeedNone })),
    Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
    Layer.provide(HandoffTestkit.layerUnused),
    Layer.provide(SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer))),
  );

it.effect("Home reads its own thread when it omits threadId", () => {
  const requests: Array<unknown> = [];
  const home = Layer.mergeAll(
    Layer.mock(HomeService.HomeService)({ isHome: () => Effect.succeed(true) }),
    Layer.mock(HomeWorkspace.HomeWorkspace)({ root: "/home" }),
    Layer.mock(FleetService.FleetService)({
      execute: (invoke) => {
        requests.push(invoke.request);
        return Effect.succeed({ items: [] } as never);
      },
    }),
    Layer.mock(HomeRemoteRequests.HomeRemoteRequests)({}),
  );
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    yield* server
      .callTool({ name: "t3_thread_read", arguments: {} })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(requests).toEqual([{ op: "threads.read", input: { threadId } }]);
  }).pipe(Effect.provide(homeToolkitLayer(home)));
});

it.effect.each(["mcp-core-environment", "studio"])(
  "a wait marks Home's requests as awaited before it can time out: %s",
  (target) => {
    const steps: Array<unknown> = [];
    const homeThreadId = ThreadId.make("home:current");
    const worker = ThreadId.make("worker");
    const home = Layer.mergeAll(
      Layer.mock(HomeService.HomeService)({ isHome: () => Effect.succeed(true) }),
      Layer.mock(HomeWorkspace.HomeWorkspace)({ root: "/home" }),
      Layer.mock(FleetService.FleetService)({}),
      Layer.mock(HomeRemoteRequests.HomeRemoteRequests)({}),
    );
    const waited = Effect.sync(() => {
      steps.push("wait");
      return { projectId: null, run: null, timedOut: true } as never;
    });
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      yield* server
        .callTool({
          name: "t3_thread_wait",
          arguments: { environmentId: target, threadId: worker },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            thread: { ...scope.thread!, threadId: homeThreadId },
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(steps[0]).toEqual([homeThreadId, { environmentId: target, threadId: worker }]);
      if (target === "studio") expect(steps).toHaveLength(2);
    }).pipe(
      Effect.provide(
        homeToolkitLayer(home, Layer.mock(PeerForwarding.PeerForwarding)({ call: () => waited }), {
          awaitCoordinationResults: (requester, responder) =>
            Effect.sync(() => void steps.push([requester, responder])),
        }),
      ),
    );
  },
);
