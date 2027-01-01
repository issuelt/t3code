import * as LaunchNotices from "../../LaunchNotices.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { type FleetInput, isHomeLaunchedThreadId } from "@t3tools/contracts/home";
import type { HomeSettings } from "@t3tools/contracts/homeSettings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { Project as ProjectRecord, ProjectScript } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as DocumentText from "../../../provider/DocumentText.ts";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as FleetService from "../../../home/FleetService.ts";
import * as HomeService from "../../../home/HomeService.ts";
import * as HomeWorkspace from "../../../home/HomeWorkspace.ts";
import { notHomeLayer } from "../../../home/HomeTestkit.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

it.effect("makes Home name a project and watches the thread before launching it", () =>
  Effect.gen(function* () {
    const homeThreadId = ThreadId.make("home:current");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const caller = {
      id: homeThreadId,
      projectId: ProjectId.make("project:home"),
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      activeRunId: "active-run",
      archivedAt: null,
      deletedAt: null,
    } as OrchestrationV2ThreadShell;
    const steps: Array<string> = [];
    const launched: Array<unknown> = [];
    const jobs: Array<string | undefined> = [];
    let home = { threadId: homeThreadId, watchAll: false, watches: [] } as HomeSettings;
    const invocation = (session: string): McpInvocationContext.McpInvocationScope => ({
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: session,
      thread: { threadId: homeThreadId, providerSessionId: session, providerInstanceId },
      client: undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration"]),
    });
    const dependencies = Layer.mergeAll(
      Layer.succeed(McpInvocationContext.McpInvocationContext, invocation("session")),
      NodeCrypto.layer,
      Layer.mock(HomeService.HomeService)({
        isHome: () => Effect.succeed(true),
        updateWatches: (_homeThreadId, update) => {
          home = update(home);
          steps.push(`watch ${home.watches.map((watch) => watch.threadId).join()}`);
          return Effect.succeed(home);
        },
      }),
      Layer.mock(FleetService.FleetService)({
        execute: ({ request }) => {
          if (request.op !== "threads.launch") return Effect.die("Unexpected operation.");
          steps.push(`launch ${request.input.threadId}`);
          jobs.push(request.input.job);
          return Effect.succeed({
            threadId: request.input.threadId!,
            link: `[${request.input.title}](t3-thread://v1/environment/${request.input.threadId})`,
            projectId: request.input.projectId!,
            modelSelection: caller.modelSelection,
            runId: null,
            status: null,
          });
        },
      }),
      // Another environment picks the id of a thread Home launches there.
      Layer.mock(PeerForwarding.PeerForwarding)({
        call: (_scope, tool, environmentId, params) =>
          Effect.sync(() => {
            steps.push(`${tool.name} in ${environmentId}`);
            return {
              threadId: ThreadId.make("home-launched:there"),
              link: `[${(params as { title: string }).title}](t3-thread://v1/studio/there)`,
              projectId: ProjectId.make("project:there"),
              modelSelection: caller.modelSelection,
              runId: null,
              status: null,
            } as never;
          }),
      }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      ServerSettings.layerTest(),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(caller),
      }),
      Layer.mock(LaunchNotices.LaunchNotices)({ watch: () => Effect.void }),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({
        launch: (input) => {
          launched.push(input);
          return Effect.die("Home launched without a project.");
        },
      }),
      Layer.mock(Project.ProjectService)({
        getById: (projectId) =>
          Effect.succeedSome({
            id: projectId,
            workspaceRoot: projectId === caller.projectId ? "/data/home" : "/code/app",
          } as never),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
      }),
      Layer.mock(HomeWorkspace.HomeWorkspace)({
        root: "/data/home",
        contains: (candidate) => Effect.succeed(candidate.startsWith("/data/home")),
      }),
      Layer.mock(DocumentText.DocumentText)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
      NodeServices.layer,
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-home-launch-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const handle = (
      params: Parameters<typeof toolkit.handle<"t3_thread_launch">>[1],
      session = "session",
    ) =>
      toolkit
        .handle("t3_thread_launch", params)
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(session)),
          Effect.provide(dependencies),
        );

    const unnamed = yield* handle({ title: "Audit", message: "Review the change" });
    expect(unnamed.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    const own = yield* handle({ title: "Audit", projectId: caller.projectId });
    expect(own.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect(steps).toEqual([]);

    // The watch is saved before the launch, under the id the launch then uses.
    const launch = {
      title: "Audit",
      job: "Release audit",
      projectId: ProjectId.make("project:app"),
      clientRequestId: "audit",
    };
    const result = yield* handle(launch);
    const { threadId } = result.at(-1)!.result as { threadId: string };
    expect(isHomeLaunchedThreadId(threadId)).toBe(true);
    expect(steps).toEqual([`watch ${threadId}`, `launch ${threadId}`]);
    expect(jobs).toEqual(["Release audit"]);
    expect(launched).toHaveLength(0);

    const retried = yield* handle(launch, "replacement-session");
    expect(retried.at(-1)?.result).toMatchObject({ threadId });
    expect(home.watches).toHaveLength(1);

    // A launch in a linked environment goes over its link, and Home watches what it started there.
    steps.length = 0;
    const there = yield* handle({
      title: "Audit",
      job: "Release audit",
      projectId: ProjectId.make("project:there"),
      environmentId: EnvironmentId.make("studio"),
    });
    expect(there.at(-1)?.result).toMatchObject({ threadId: "home-launched:there" });
    expect(steps).toEqual(["t3_thread_launch in studio", `watch ${threadId},home-launched:there`]);

    // Home archives and settles; it never deletes.
    const deleted = yield* toolkit
      .handle("t3_project_delete", { projectId: ProjectId.make("project:app"), force: true })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(deleted.at(-1)?.result).toMatchObject({ code: "capability_denied" });
  }),
);

it.effect("launches for Home on a linked environment under a Home id, watched there", () =>
  Effect.gen(function* () {
    const providerInstanceId = ProviderInstanceId.make("codex");
    const launches: Array<FleetInput<"threads.launch">> = [];
    const watched: Array<unknown> = [];
    const dependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Layer.mock(HomeService.HomeService)({
        isHome: () => Effect.succeed(false),
        updateWatches: (homeThreadId) =>
          Effect.sync(() => {
            watched.push(homeThreadId);
          }).pipe(Effect.andThen(Effect.die("Home on another environment watches there."))),
      }),
      Layer.mock(FleetService.FleetService)({
        execute: ({ request, actor }) => {
          if (request.op !== "threads.launch") return Effect.die("Unexpected operation.");
          launches.push(request.input);
          expect(actor).toEqual({
            environmentId: EnvironmentId.make("hub"),
            threadId: ThreadId.make("home:hub"),
            title: "Home",
          });
          return Effect.succeed({
            threadId: request.input.threadId!,
            link: "[Audit](t3-thread://v1/environment/thread)",
            projectId: request.input.projectId!,
            modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
            runId: null,
            status: null,
          });
        },
      }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      ServerSettings.layerTest(),
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment"),
        requestNamespace: "link",
        thread: undefined,
        client: {
          sessionId: "link",
          label: "Desktop",
          access: "full-access",
          linked: true,
          senderThread: {
            environmentId: EnvironmentId.make("hub"),
            threadId: ThreadId.make("home:hub"),
            title: "Home",
          },
        },
        issuedAt: 0,
        capabilities: new Set(["orchestration" as const]),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({}),
      Layer.mock(LaunchNotices.LaunchNotices)({ watch: () => Effect.void }),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
      Layer.mock(Project.ProjectService)({
        getById: (projectId) =>
          Effect.succeedSome({ id: projectId, workspaceRoot: "/code/app" } as never),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
      }),
      Layer.mock(HomeWorkspace.HomeWorkspace)({
        root: "/data/home",
        contains: (candidate) => Effect.succeed(candidate.startsWith("/data/home")),
      }),
      Layer.mock(DocumentText.DocumentText)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
      NodeServices.layer,
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-linked-home-launch-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_launch", {
        title: "Audit",
        job: "Release audit",
        projectId: ProjectId.make("project:app"),
        clientRequestId: "audit",
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    const { threadId } = result.at(-1)!.result as { threadId: string };
    expect(isHomeLaunchedThreadId(threadId)).toBe(true);
    expect(launches).toMatchObject([
      { threadId, job: "Release audit", linkOrigin: { sessionId: "link", access: "full-access" } },
    ]);
    expect(watched).toEqual([]);
  }),
);

const clientLaunchHarness = (input: {
  readonly runtimeModeCeiling: RuntimeMode;
  readonly linked?: boolean;
  readonly defaultRuntimeMode?: RuntimeMode;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly fallbackModel?: ModelSelection;
  readonly providers?: readonly ServerProvider[];
  /** Where Settings saves a project's model; the legacy project field stays null. */
  readonly overrideModel?: ModelSelection;
  readonly overrideScripts?: readonly ProjectScript[];
  readonly defaultAutoPull?: boolean;
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly workspaceRoot?: string;
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  readonly hostedAppUrl?: string;
  /** The orchestrator refuses the new thread's mode, as under a managed ceiling. */
  readonly refusedByCeiling?: true;
  /** A thread making the call, instead of a client. */
  readonly callerThread?: OrchestrationV2ThreadShell;
}) => {
  const projectId = ProjectId.make("project:client-target");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus",
  };
  // The project's own default model, which a test can clear between launches.
  const projectDefaults: { model: ModelSelection | null } = {
    model: input.overrideModel === undefined ? modelSelection : null,
  };
  const layerDependencies = Layer.mergeAll(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(input.providers ?? []),
      refreshWorkspaceSnapshot: () => Effect.succeed(input.providers ?? []),
    }),
    ServerSettings.layerTest({
      fallbackModelSelection: input.fallbackModel ?? null,
      ...(input.defaultAutoPull === undefined ? {} : { defaultAutoPull: input.defaultAutoPull }),
      ...(input.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: input.defaultRuntimeMode }),
      ...(input.newWorktreesStartFromOrigin === undefined
        ? {}
        : { newWorktreesStartFromOrigin: input.newWorktreesStartFromOrigin }),
      ...(input.defaultThreadEnvMode === undefined
        ? {}
        : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
      ...(input.overrideModel === undefined
        ? {}
        : {
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: {
                defaultModelSelection: input.overrideModel,
                ...(input.overrideScripts === undefined
                  ? {}
                  : { defaultProjectScripts: input.overrideScripts }),
              },
            },
          }),
    }),
    NodeCrypto.layer,
    notHomeLayer,
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "client:session-1",
      thread:
        input.callerThread === undefined
          ? undefined
          : {
              threadId: input.callerThread.id,
              providerSessionId: "provider-session-caller",
              providerInstanceId: input.callerThread.modelSelection.instanceId,
            },
      client:
        input.callerThread === undefined
          ? {
              sessionId: "session-1",
              label: "Claude Code",
              access: input.runtimeModeCeiling,
              ...(input.linked ? { linked: true } : {}),
              hostedAppUrl: input.hostedAppUrl,
            }
          : undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      // A thread exists once a launch started it.
      getThreadShell: (threadId) => {
        if (threadId === input.callerThread?.id) return Effect.succeed(input.callerThread);
        const launch = input.launched.find((candidate) => candidate.threadId === threadId);
        return Effect.succeed(
          launch === undefined
            ? null
            : ({
                id: launch.threadId,
                projectId: launch.projectId,
                modelSelection: launch.modelSelection,
                deletedAt: null,
              } as unknown as OrchestrationV2ThreadShell),
        );
      },
    }),
    Layer.mock(LaunchNotices.LaunchNotices)({ watch: () => Effect.void }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      checkWorktreeBase: input.checkWorktreeBase ?? (() => Effect.void),
      launch: (launch) => {
        input.launched.push(launch);
        if (input.refusedByCeiling) {
          return Effect.fail(
            new ThreadLaunch.ThreadLaunchError({
              operation: "create-thread",
              commandId: launch.commandId,
              projectId: launch.projectId,
              cause: new OrchestratorRuntimeModeAboveCeilingError({
                commandId: launch.commandId,
                threadId: launch.threadId ?? ThreadId.make("thread:refused"),
                refused: "mode",
                runtimeMode: launch.runtimeMode,
                maxRuntimeMode: "approval-required",
                organization: "Example Corp",
              }),
            }),
          );
        }
        return Effect.succeed({
          threadId: launch.threadId,
          projection: {
            thread: {
              id: launch.threadId,
              projectId: launch.projectId,
              title: launch.title,
              modelSelection: launch.modelSelection,
            },
            runs: [],
          },
          resumed: false,
        } as unknown as ThreadLaunch.ThreadLaunchResult);
      },
    }),
    Layer.mock(Project.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id,
                workspaceRoot: input.workspaceRoot ?? "/projects/client-target",
                defaultModelSelection: projectDefaults.model,
              } as unknown as ProjectRecord)
            : Option.none(),
        ),
      workspaceScanDirectory: Effect.succeed,
    }),
    Layer.mock(PeerForwarding.PeerForwarding)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  ).pipe(
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-client-launch-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return { projectId, modelSelection, projectDefaults, dependencies: layerDependencies };
};

it.effect("only Home names a job for a launch", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_launch", { title: "Fix", projectId, job: "Release audit" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect(launched).toHaveLength(0);
  }),
);
