import * as SqlClient from "effect/sql/SqlClient";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import { assert, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as HomeRemoteRequests from "../home/HomeRemoteRequests.ts";
import * as HomeService from "../home/HomeService.ts";
import * as HomeWorkspace from "../home/HomeWorkspace.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { requestResults } from "./CoordinationDelivery.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { reusedRequestIdConflicts } from "../mcp/OrchestratorMcpService.ts";
import * as ThreadTitleRegeneration from "./ThreadTitleRegenerationService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const projectId = ProjectId.make("project:launch-test");
const otherProjectId = ProjectId.make("project:launch-other");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;
const project = {
  id: projectId,
  title: "Project",
  workspaceRoot: "/repo",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: modelSelection,
  defaultThreadEnvMode: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-06-20T00:00:00.000Z",
  updatedAt: "2026-06-20T00:00:00.000Z",
  deletedAt: null,
} as const;

const otherProject = {
  ...project,
  id: otherProjectId,
  title: "Other",
  workspaceRoot: "/other-repo",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

interface HarnessOptions {
  readonly databaseLayer?: NonNullable<
    Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2]
  >["databaseLayer"];
  readonly closeTerminal?: TerminalManager.TerminalManager["Service"]["close"];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly managedFolders?: Layer.Layer<ManagedProjectFolders.ManagedProjectFolders>;
  /** Defaults to a project that tracks no repository, so worktrees are single checkouts. */
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly createWorktree?: GitWorkflow.GitWorkflowService["Service"]["createWorktree"];
  readonly fetchWorktreeBaseCommit?: GitWorkflow.GitWorkflowService["Service"]["fetchWorktreeBaseCommit"];
  readonly remoteExists?: GitWorkflow.GitWorkflowService["Service"]["remoteExists"];
  readonly hasCommit?: GitWorkflow.GitWorkflowService["Service"]["hasCommit"];
  readonly renameBranch?: GitWorkflow.GitWorkflowService["Service"]["renameBranch"];
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly generateTitle?: TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly getLaunchSettings?: ServerSettings.ServerSettingsService["Service"]["getSettings"];
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly git?: Partial<GitWorkflow.GitWorkflowService["Service"]>;
  readonly afterThreadRead?: Effect.Effect<void>;
  readonly interceptMessage?: (
    dispatch: Orchestrator.OrchestratorV2["Service"]["dispatch"],
  ) => Orchestrator.OrchestratorV2["Service"]["dispatch"];
  readonly dispatch?: (
    command: Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0],
    dispatch: ThreadManagement.ThreadManagementService["Service"]["dispatch"],
  ) => ReturnType<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>;
  readonly isGitRepository?: CheckpointStore.CheckpointStore["Service"]["isGitRepository"];
}

function makeHarness(options: HarnessOptions = {}) {
  const layerDatabase = options.databaseLayer ?? SqlitePersistence.layerMemory;
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(options.adapters ?? [adapter]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-launch" },
    layerRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerServerSettings = ServerSettings.layerTest(options.serverSettings);
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
  const layerThreadManagement = ThreadManagement.layer.pipe(
    Layer.provide(layerDatabase),
    Layer.updateService(Orchestrator.OrchestratorV2, (service) => ({
      ...service,
      getThreadRecords: (id, fields, filter) =>
        service
          .getThreadRecords(id, fields, filter)
          .pipe(Effect.tap(() => options.afterThreadRead ?? Effect.void)),
    })),
    Layer.updateService(Orchestrator.OrchestratorV2, (service) => ({
      ...service,
      dispatch: options.interceptMessage?.(service.dispatch) ?? service.dispatch,
    })),
    Layer.provide(layerOrchestrator),
    Layer.provide(layerServerSettings),
    Layer.provide(layerReceipts),
  );
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const createWorktree = vi.fn(
    options.createWorktree ??
      ((input) =>
        Effect.succeed({
          worktree: { path: "/repo-worktrees/feature", refName: input.newRefName, headSha: "abc" },
        } as never)),
  );
  const renameBranch = vi.fn(
    options.renameBranch ?? ((input) => Effect.succeed({ branch: input.newBranch })),
  );
  const removeWorktree = vi.fn(
    (_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["removeWorktree"]>[0]) =>
      Effect.void,
  );
  const deleteLocalBranch = vi.fn(
    (_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["deleteLocalBranch"]>[0]) =>
      Effect.void,
  );
  const runSetup = vi.fn(
    options.runSetup ?? (() => Effect.succeed({ status: "no-script" as const })),
  );
  const closeTerminal = vi.fn(options.closeTerminal ?? (() => Effect.void));
  const generateBranchName = vi.fn(
    options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
  );
  const generateThreadTitle = vi.fn(
    options.generateTitle ?? (() => Effect.succeed({ title: "Generated title" })),
  );
  const layerExternalServices = Layer.mergeAll(
    WorktreeSetupTracker.layer,
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
    Layer.mock(TerminalManager.TerminalManager)({ close: closeTerminal }),
    Layer.mock(CheckpointStore.CheckpointStore)({
      isGitRepository: options.isGitRepository ?? (() => Effect.succeed(true)),
    }),
    Layer.succeed(ProjectService.ProjectService, {
      create: () => Effect.die("unused"),
      bootstrap: () => Effect.die("unused"),
      update: () => Effect.die("unused"),
      finishClone: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
      listPage: () => Effect.die("unused"),
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some(project)
            : id === otherProjectId
              ? Option.some(otherProject)
              : Option.none(),
        ),
      getByWorkspaceRoot: () => Effect.succeedSome(project),
      workspaceScanDirectory: () => Effect.die("unused"),
      snapshot: Effect.die("unused"),
      getShell: () => Effect.die("unused"),
      listShells: () => Effect.die("unused"),
      topologyRevision: Effect.succeed(0),
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({
      repositoryRoot: () => Effect.succeed(project.workspaceRoot),
      createWorktree,
      renameBranch,
      fetchWorktreeBaseCommit:
        options.fetchWorktreeBaseCommit ??
        (() => Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" })),
      hasCommit: options.hasCommit ?? (() => Effect.succeed(false)),
      currentBranch: () => Effect.succeed(null),
      resolveWorktreeBaseRemote: () => Effect.succeed({ remoteName: "origin", branchName: "main" }),
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: () => Effect.succeed("main"),
      remoteExists: options.remoteExists ?? (() => Effect.succeed(true)),
      remoteBranchExists: () => Effect.succeed(true),
      listLocalBranchNames: () => Effect.succeed([]),
      removeWorktree,
      deleteLocalBranch,
      ...options.git,
    }),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: runSetup,
    }),
    Layer.mock(TextGeneration.TextGeneration)({
      generateThreadTitle,
      generateBranchName,
    }),
    layerServerSettings,
    ProviderRegistryMock.layer(options.providers),
    options.taskFolders ??
      Layer.mock(TaskFolders.TaskFolders)({ plan: () => Effect.succeed(null) }),
    options.managedFolders ??
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
        folderForThread: () => Effect.succeedNone,
      }),
  );
  const interceptDispatch = options.dispatch;
  const layerLaunchThreads =
    interceptDispatch === undefined
      ? layerThreadManagement
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            return ThreadManagement.ThreadManagementService.of({
              ...threads,
              dispatch: (command) => interceptDispatch(command, threads.dispatch),
            });
          }),
        ).pipe(Layer.provide(layerThreadManagement));
  const layerLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerOrchestrator,
        layerExternalServices,
        layerLaunchThreads,
        layerReceipts,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
        NodeServices.layer,
        IdAllocator.layer,
        options.getLaunchSettings === undefined
          ? Layer.empty
          : Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: options.getLaunchSettings,
            }),
      ),
    ),
  );
  const layerProjectedProjects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (requestedProjectId) =>
      Effect.succeed(
        requestedProjectId === projectId
          ? Option.some({
              projectId,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: project.defaultModelSelection,
              defaultThreadEnvMode: null,
              hasCustomTitle: false,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: project.scripts,
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
              deletedAt: project.deletedAt,
            })
          : Option.none(),
      ),
  });
  const layerTitleRegeneration = Layer.fresh(ThreadTitleRegeneration.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerThreadManagement,
        layerProjectedProjects,
        layerExternalServices,
        NodeServices.layer,
      ),
    ),
  );
  return {
    layer: Layer.mergeAll(
      layerLaunch,
      layerRegistry,
      layerThreadManagement,
      layerTitleRegeneration,
      layerOutbox,
      layerDatabase,
      layerExternalServices,
    ).pipe(Layer.provideMerge(NodeCrypto.layer)),
    createWorktree,
    removeWorktree,
    deleteLocalBranch,
    renameBranch,
    generateBranchName,
    generateThreadTitle,
    runSetup,
    closeTerminal,
  };
}

function launchInput(input: {
  readonly command: string;
  readonly thread: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchWorkspaceStrategy;
}) {
  return {
    commandId: CommandId.make(input.command),
    threadId: ThreadId.make(input.thread),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    workspaceStrategy: input.workspace ?? { type: "root" as const },
    ...(input.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${input.message}:id`),
            text: input.message,
            attachments: [],
          },
        }),
    createdBy: "user" as const,
    creationSource: "web" as const,
  };
}

it.effect("Home records local and linked sends without creating a message or run", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { threadId } = yield* launches.launch(
      launchInput({ command: "create-home", thread: "home:quiet" }),
    );
    const senderThreadId = ThreadId.make("worker");
    const send = (id: string, mode: ThreadManagement.ThreadManagementSendInput["mode"]) =>
      threads.sendToThread({
        threadId,
        projectId,
        messageId: MessageId.make(id),
        commandId: CommandId.make(id),
        ...(id === "local"
          ? { senderThreadId }
          : {
              linkedSender: {
                environmentId: EnvironmentId.make("elsewhere"),
                threadId: senderThreadId,
                title: "Worker",
              },
            }),
        mode,
        text: "What happened?",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
      });
    const results = yield* Effect.all(
      [
        send("local", "auto"),
        send("linked", "queue"),
        send("linked", "queue"),
        send("late", "steer"),
      ],
      { concurrency: "unbounded" },
    );
    assert.isTrue(results.every((result) => result.delivery === "recorded"));
    const projection = yield* threads.getThreadProjection(threadId);
    assert.isEmpty(projection.messages);
    assert.isEmpty(projection.runs);
    const sql = yield* SqlClient.SqlClient;
    assert.lengthOf(yield* sql`SELECT id FROM home_activity WHERE kind='send'`, 3);
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "replaying a changed decision after clear returns the original receipt without restoring its text",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const { threadId } = yield* launches.launch(
        launchInput({ command: "create-decision", thread: "home:decision" }),
      );
      const send = (text: string) =>
        threads.sendToThread({
          threadId,
          projectId,
          commandId: CommandId.make("decision-cmd"),
          messageId: MessageId.make("decision-msg"),
          linkedSender: {
            threadId: ThreadId.make("worker"),
            environmentId: EnvironmentId.make("peer"),
            title: "Worker",
          },
          mode: "auto",
          text,
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          homeSignal: {
            kind: "decision",
            environmentId: EnvironmentId.make("peer"),
            runId: RunId.make("run"),
          },
        });
      const first = yield* send("Original");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM home_activity WHERE home_thread_id=${threadId}`;
      const replay = yield* send("Never delivered");
      if (first.delivery === "recorded" || replay.delivery === "recorded")
        return assert.fail("Expected the original dispatch receipt");
      assert.equal(first.delivery, replay.delivery);
      assert.equal(first.message.id, replay.message.id);
      assert.include(replay.message.text, "Original");
      assert.isEmpty(yield* sql`SELECT id FROM home_activity WHERE home_thread_id=${threadId}`);
      assert.lengthOf((yield* threads.getThreadProjection(threadId)).runs, 1);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("uses one outcome across linked results and automatic replies in either order", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const actor = {
      environmentId: EnvironmentId.make("remote"),
      threadId: ThreadId.make("worker"),
    };
    for (const first of ["signal", "reply"]) {
      const { threadId } = yield* launches.launch(
        launchInput({ command: "create-home-" + first, thread: "home:" + first }),
      );
      const requestMessageId = MessageId.make("request-" + first);
      const runId = RunId.make("run-" + first);
      yield* threads.registerCoordinationRequest({
        requesterThreadId: threadId,
        requestMessageId,
        responder: actor,
      });
      const signal = threads.sendToThread({
        threadId,
        projectId,
        commandId: CommandId.make("signal-" + first),
        messageId: MessageId.make("signal-" + first),
        linkedSender: { ...actor, title: "Worker" },
        mode: "auto",
        text: "Requested result",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        homeSignal: { kind: "result", environmentId: actor.environmentId, runId },
      });
      const reply = threads.deliverCoordinationResult(
        { threadId, requestMessageId, sourceRunId: runId, text: "Automatic result" },
        actor,
      );
      yield* first === "signal" ? signal : reply;
      yield* first === "signal" ? reply : signal;
      const sql = yield* SqlClient.SqlClient;
      yield* reply;
      const activity = yield* sql<{
        text: string;
      }>`SELECT json_extract(payload_json,'$.text') AS text FROM home_activity WHERE home_thread_id=${threadId} AND command_id IS NOT NULL`;
      assert.deepStrictEqual(
        activity.map((row) => row.text),
        [first === "signal" ? "Requested result" : "Automatic result"],
      );
      const failure = threads.deliverCoordinationResult(
        { threadId, requestMessageId, sourceRunId: runId, text: "Terminal failure", failed: true },
        actor,
      );
      yield* Effect.all([failure, failure], { concurrency: "unbounded" });
      yield* sql`DELETE FROM home_activity WHERE home_thread_id=${threadId}`;
      yield* reply;
      yield* failure;
      const late = yield* threads.deliverCoordinationResult(
        { threadId, requestMessageId, text: "Stale direct reply" },
        actor,
      );
      assert.equal(late.delivery, "recorded");
      assert.isEmpty(yield* sql`SELECT id FROM home_activity WHERE home_thread_id=${threadId}`);
      const projection = yield* threads.getThreadProjection(threadId);
      assert.lengthOf(projection.runs, 2);
      assert.lengthOf(projection.messages, 2);
      assert.equal(projection.messages[1]?.text, "Terminal failure");
      assert.include(
        projection.messages[0]!.text,
        first === "signal" ? "Requested result" : "Automatic result",
      );
    }
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([
  { count: 1, suffix: "" },
  { count: 2, suffix: " with 2 requests" },
  { count: 4, suffix: " with 4 requests" },
])("Home rejects a delayed direct answer after its worker fails$suffix", ({ count }) =>
  Effect.gen(function* () {
    const matched = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let delayed = -1;
    const harness = makeHarness({
      afterThreadRead: Effect.withFiber((fiber) => {
        if (fiber.id !== delayed) return Effect.void;
        delayed = -1;
        return Deferred.succeed(matched, undefined).pipe(Effect.andThen(Deferred.await(release)));
      }),
    });
    yield* Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const { threadId } = yield* launches.launch(
        launchInput({ command: "create-delayed", thread: "home:delayed" }),
      );
      const actor = {
        environmentId: EnvironmentId.make("remote"),
        threadId: ThreadId.make("worker"),
      };
      const requestMessageId = MessageId.make("first");
      const register = (id: MessageId) =>
        threads.registerCoordinationRequest({
          requesterThreadId: threadId,
          requestMessageId: id,
          responder: actor,
        });
      yield* register(requestMessageId);
      const answer = threads.deliverCoordinationResult(
        { threadId, requestMessageId, text: "Delayed answer" },
        actor,
      );
      const pending = yield* Effect.forkChild(
        Effect.withFiber((fiber) => {
          delayed = fiber.id;
          return answer;
        }),
      );
      yield* Deferred.await(matched);
      const ids = [requestMessageId];
      for (let index = 1; index < count; index++) {
        const id = MessageId.make("steer-" + index);
        yield* register(id);
        ids.push(id);
      }
      const next = MessageId.make("next");
      yield* register(next);
      const requester = { environmentId: EnvironmentId.make("here"), threadId };
      const [result] = requestResults({
        messages: ids.map((id) => ({ id, coordination: { kind: "request", requester } })),
        sourceRunId: RunId.make("failed-run"),
        failed: true,
        text: "Failure",
        toolItems: [],
      });
      assert.equal(result!.requestMessageId, ids.at(-1));
      const failure = threads.deliverCoordinationResult(
        { ...result!, threadId, failed: true },
        actor,
      );
      const terminal = yield* failure;
      yield* Deferred.succeed(release, undefined);
      const stale = yield* Fiber.join(pending);
      assert.equal(stale.delivery, "recorded");
      assert.equal(stale.message.id, terminal.message.id);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM home_activity`;
      yield* Effect.all([answer, failure, answer], { concurrency: "unbounded" });
      assert.isEmpty(yield* sql`SELECT id FROM home_activity`);
      for (const id of ids) {
        const duplicate = yield* threads.deliverCoordinationResult(
          { threadId, requestMessageId: id, text: "Stale" },
          actor,
        );
        assert.equal(duplicate.delivery, "recorded");
        assert.equal(duplicate.message.id, terminal.message.id);
      }
      yield* threads.deliverCoordinationResult(
        { threadId, requestMessageId: next, text: "Later answer" },
        actor,
      );
      const projection = yield* threads.getThreadProjection(threadId);
      assert.deepStrictEqual(
        projection.messages.map((m) => m.text),
        ["Failure", "Later answer"],
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each(["signal", "direct reply"])(
  "holds a delayed %s when the watcher reports failure before the peer identifies the continuation",
  (path) =>
    Effect.gen(function* () {
      const peer = {
        environmentId: EnvironmentId.make("studio"),
        threadId: ThreadId.make("worker"),
      };
      const older = RunId.make("older");
      const continued = RunId.make("continued");
      const waiting = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      const base = Layer.mergeAll(
        makeHarness().layer,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("hub")),
        }),
        Layer.mock(HomeWorkspace.HomeWorkspace)({
          root: "/repo",
          ensureProject: Effect.succeed({ projectId, workspaceRoot: "/repo" }),
        }),
        Layer.mock(PeerForwarding.PeerForwarding)({
          waitForThread: (_scope, _environment, input) =>
            input.timeoutMs === 1
              ? Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Peer temporarily unreachable",
                  }),
                )
              : Effect.gen(function* () {
                  yield* Deferred.succeed(waiting, undefined);
                  yield* Deferred.await(finish);
                  return {
                    threadId: peer.threadId,
                    runId: continued,
                    status: "failed" as const,
                    timedOut: false,
                  };
                }),
        }),
      );
      const follower = HomeRemoteRequests.layer.pipe(
        Layer.updateService(ThreadManagement.ThreadManagementService, (threads) => ({
          ...threads,
          deliverCoordinationResult: (input, actor) =>
            threads
              .deliverCoordinationResult(input, actor)
              .pipe(Effect.tap(() => Deferred.succeed(delivered, undefined))),
        })),
        Layer.provideMerge(base),
      );
      const services = HomeService.layer.pipe(Layer.provideMerge(follower));
      yield* Effect.gen(function* () {
        const home = yield* HomeService.HomeService;
        const remote = yield* HomeRemoteRequests.HomeRemoteRequests;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId } = yield* home.enable({ modelSelection });
        yield* home.updateWatches(threadId, (settings) => ({ ...settings, watchAll: true }));
        yield* remote.track({
          ...peer,
          requesterThreadId: threadId,
          messageId: MessageId.make("asked"),
          runId: older,
        });
        yield* Deferred.await(waiting);
        const report = home.report({
          events: [{ ...peer, kind: "failed", title: "Worker", runId: continued }],
        });
        yield* report;
        const before = (yield* threads.getThreadProjection(threadId)).messages;
        assert.lengthOf(before, 1);
        assert.include(before[0]!.text, "Failed");
        const reply =
          path === "direct reply"
            ? yield* threads.deliverCoordinationResult(
                {
                  threadId,
                  requestMessageId: MessageId.make("home-request:studio:asked"),
                  text: "Stale",
                },
                peer,
              )
            : yield* threads.sendToThread({
                threadId,
                projectId,
                commandId: CommandId.make("late"),
                messageId: MessageId.make("late"),
                linkedSender: { ...peer, title: "Worker" },
                mode: "auto",
                text: "Stale",
                attachments: [],
                createdBy: "agent",
                creationSource: "mcp",
                homeSignal: { kind: "result", environmentId: peer.environmentId, runId: older },
              });
        yield* Deferred.succeed(finish, undefined);
        yield* Deferred.await(delivered);
        yield* report;
        assert.equal(reply.delivery, "recorded");
        const { messages } = yield* threads.getThreadProjection(threadId);
        assert.deepStrictEqual(messages, before);
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped),
);

it.effect.each(["signal", "direct"])(
  "reconciles a refused wait and protects the first %s through a restart during delivery",
  (path) =>
    Effect.gen(function* () {
      const peer = {
        environmentId: EnvironmentId.make("studio"),
        threadId: ThreadId.make("worker"),
      };
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const { threadId } = yield* launches.launch(
        launchInput({ command: "create-reconcile", thread: "home:reconcile" }),
      );
      const runId = RunId.make("independent");
      const requestMessageId = MessageId.make("home-request:studio:asked");
      const failed = MessageId.make("other");
      yield* threads.registerCoordinationRequest({
        requesterThreadId: threadId,
        responder: peer,
        requestMessageId: failed,
      });
      const send = (text: string) =>
        path === "direct"
          ? threads.deliverCoordinationResult({ threadId, requestMessageId, text }, peer)
          : threads.sendToThread({
              threadId,
              projectId,
              commandId: CommandId.make(text),
              messageId: MessageId.make(text),
              linkedSender: { ...peer, title: "Worker" },
              mode: "auto",
              text,
              attachments: [],
              createdBy: "agent",
              creationSource: "mcp",
              homeSignal: { kind: "result", environmentId: peer.environmentId, runId },
            });
      const entered = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const refuse = yield* Deferred.make<void>();
      const selected = yield* Deferred.make<string>();
      const delivered = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      let waits = 0;
      const denied = new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Unavailable",
      });
      const service = HomeRemoteRequests.layer.pipe(
        Layer.updateService(ThreadManagement.ThreadManagementService, (original) => ({
          ...original,
          deliverCoordinationResult: (input, actor) =>
            Effect.gen(function* () {
              if (waits === 2) {
                yield* Deferred.succeed(selected, input.text);
                return yield* Effect.never;
              }
              yield* Deferred.succeed(delivered, yield* Effect.fiber);
              return yield* original.deliverCoordinationResult(input, actor);
            }),
        })),
        Layer.provide(
          Layer.mock(PeerForwarding.PeerForwarding)({
            waitForThread: () =>
              Effect.gen(function* () {
                if (++waits === 1) {
                  yield* Deferred.succeed(entered, yield* Effect.fiber);
                  yield* Deferred.await(refuse);
                  return yield* denied;
                }
                return {
                  threadId: peer.threadId,
                  runId,
                  status: "completed" as const,
                  timedOut: false,
                };
              }),
            readThread: () =>
              Effect.fail(
                path === "direct"
                  ? denied
                  : new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: "Peer offline after confirmation",
                    }),
              ),
          }),
        ),
        Layer.fresh,
      );
      yield* Effect.gen(function* () {
        const remote = yield* HomeRemoteRequests.HomeRemoteRequests;
        yield* remote.start();
        yield* remote.track({
          ...peer,
          requesterThreadId: threadId,
          messageId: MessageId.make("asked"),
          runId,
        });
        const first = yield* Deferred.await(entered);
        yield* threads.deliverCoordinationResult(
          {
            threadId,
            requestMessageId: failed,
            sourceRunId: RunId.make("continued"),
            failed: true,
            text: "Failure",
          },
          peer,
        );
        assert.equal((yield* send("Keep")).delivery, "recorded");
        yield* Deferred.succeed(refuse, undefined);
        yield* Fiber.await(first);
        assert.equal((yield* send("After refusal")).delivery, "recorded");
        yield* TestClock.adjust("4 minutes");
        assert.equal(waits, 1);
        yield* TestClock.adjust("1 minute");
        assert.equal(yield* Deferred.await(selected), "Keep");
      }).pipe(Effect.provide(service), Effect.scoped);
      assert.equal((yield* send("After restart")).delivery, "recorded");
      yield* Effect.gen(function* () {
        yield* (yield* HomeRemoteRequests.HomeRemoteRequests).start();
        yield* Fiber.await(yield* Deferred.await(delivered));
        yield* TestClock.adjust("5 minutes");
        assert.equal(waits, 3);
        assert.deepStrictEqual(
          (yield* threads.getThreadProjection(threadId)).messages.map((m) => m.text),
          ["Failure", "Keep"],
        );
      }).pipe(Effect.provide(service), Effect.scoped);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makeHarness().layer,
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("hub")),
          }),
        ),
      ),
    ),
);

it.effect.each([false, true])(
  "holds an unresolved older reply across a linked failure and closes only confirmed ancestors, continuation registered first %s",
  (reversed) => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const { threadId } = yield* launches.launch(
        launchInput({ command: "create-split", thread: "home:split" }),
      );
      const actor = {
        environmentId: EnvironmentId.make("peer"),
        threadId: ThreadId.make("worker"),
      };
      const sql = yield* SqlClient.SqlClient;
      const register = (id: string) =>
        Effect.gen(function* () {
          yield* threads.registerCoordinationRequest({
            requesterThreadId: threadId,
            requestMessageId: MessageId.make(id),
            responder: actor,
          });
          yield* sql`INSERT INTO home_remote_requests(request_message_id,requester_thread_id,environment_id,thread_id,run_id)
        VALUES (${id},${threadId},${actor.environmentId},${actor.threadId},${id})`;
        });
      const registration = ["older", "separate", "continued"];
      for (const id of reversed ? registration.toReversed() : registration) yield* register(id);
      const respond = (id: string, text: string) =>
        threads.deliverCoordinationResult(
          { threadId, requestMessageId: MessageId.make(id), text },
          actor,
        );
      const failed = {
        threadId,
        requestMessageId: MessageId.make("continued"),
        sourceRunId: RunId.make("continued"),
        failed: true,
        text: "Failure",
      };
      const signal = (id: string, attempt = id) =>
        threads.sendToThread({
          threadId,
          projectId,
          commandId: CommandId.make(attempt),
          messageId: MessageId.make(attempt),
          linkedSender: { ...actor, title: "worker" },
          mode: "auto",
          text: id,
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          homeSignal: { kind: "result", environmentId: actor.environmentId, runId: RunId.make(id) },
        });
      yield* threads.deliverCoordinationResult(failed, actor);
      assert.equal((yield* signal("older")).delivery, "recorded");
      // The follower has mapped the request, but has not committed its failure receipt yet.
      yield* sql`UPDATE home_remote_requests SET terminal_run_id='continued' WHERE request_message_id='older'`;
      assert.equal((yield* respond("older", "Stale")).delivery, "recorded");
      assert.equal((yield* respond("separate", "Independent")).delivery, "recorded");
      assert.deepStrictEqual(
        yield* sql`SELECT pending_reply FROM home_remote_requests WHERE request_message_id='separate'`,
        [{ pending_reply: "Independent" }],
      );
      const group = {
        ...failed,
        requestMessageIds: [MessageId.make("older"), failed.requestMessageId],
        ancestorRunIds: [RunId.make("older")],
      };
      yield* threads.deliverCoordinationResult(group, actor);
      assert.equal((yield* signal("older", "retry")).delivery, "recorded");
      yield* register("later");
      yield* threads.deliverCoordinationResult(failed, actor);
      yield* respond("later", "Later");
      yield* signal("unrelated");
      assert.deepStrictEqual(
        (yield* threads.getThreadProjection(threadId)).messages.map((m) =>
          m.text.split("\n").at(-1),
        ),
        ["Failure", "Later", "unrelated"],
      );
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(["same run", "independent run"])(
  "a refusal before the watcher leaves the failure and any independent answer deliverable: %s",
  (kind) =>
    Effect.gen(function* () {
      const peer = {
        environmentId: EnvironmentId.make("studio"),
        threadId: ThreadId.make("worker"),
      };
      const runId = RunId.make("requested");
      const refused = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const following = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const release = yield* Deferred.make<void>();
      const denied = new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Unavailable",
      });
      const base = Layer.mergeAll(
        makeHarness().layer,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("hub")),
        }),
        Layer.mock(HomeWorkspace.HomeWorkspace)({
          root: "/repo",
          ensureProject: Effect.succeed({ projectId, workspaceRoot: "/repo" }),
        }),
        Layer.mock(PeerForwarding.PeerForwarding)({
          waitForThread: (_scope, _id, input) =>
            Effect.gen(function* () {
              if (input.timeoutMs === 1) return yield* denied;
              if (yield* Deferred.succeed(refused, yield* Effect.fiber)) return yield* denied;
              yield* Deferred.succeed(following, yield* Effect.fiber);
              yield* Deferred.await(release);
              return {
                threadId: peer.threadId,
                runId,
                status: "completed" as const,
                timedOut: false,
              };
            }),
          readThread: () => Effect.fail(denied),
        }),
      );
      yield* Effect.gen(function* () {
        const home = yield* HomeService.HomeService;
        const remote = yield* HomeRemoteRequests.HomeRemoteRequests;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId } = yield* home.enable({ modelSelection });
        yield* home.updateWatches(threadId, (settings) => ({ ...settings, watchAll: true }));
        const track = (id: string) =>
          remote.track({
            ...peer,
            requesterThreadId: threadId,
            messageId: MessageId.make(id),
            runId,
          });
        yield* track("first");
        yield* Fiber.await(yield* Deferred.await(refused));
        const same = kind === "same run";
        if (!same) yield* track("second");
        const report = home.report({
          events: [
            {
              ...peer,
              kind: "failed",
              title: "Worker",
              runId: same ? runId : RunId.make("different"),
            },
          ],
        });
        yield* report;
        yield* report;
        const late = yield* threads.deliverCoordinationResult(
          {
            threadId,
            requestMessageId: MessageId.make("home-request:studio:" + (same ? "first" : "second")),
            text: "Keep",
          },
          peer,
        );
        assert.equal(late.delivery, "recorded");
        if (!same) {
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.await(yield* Deferred.await(following));
        }
        const { messages } = yield* threads.getThreadProjection(threadId);
        assert.lengthOf(messages, same ? 1 : 2);
        assert.include(messages[0]!.text, "Failed");
        if (!same) assert.equal(messages[1]!.text, "Keep");
      }).pipe(
        Effect.provide(
          HomeService.layer.pipe(
            Layer.provideMerge(HomeRemoteRequests.layer.pipe(Layer.provideMerge(base))),
          ),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect.each(["before dispatch", "after acceptance", "legacy acceptance", "legacy key only"])(
  "recovers the reserved Home reply with a denied timeline: %s",
  (boundary) =>
    Effect.gen(function* () {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const peer = {
        environmentId: EnvironmentId.make("studio"),
        threadId: ThreadId.make("worker"),
      };
      const threadId = ThreadId.make("home:reserve");
      const runId = RunId.make("shared");
      const requestMessageId = MessageId.make("home-request:studio:first");
      const paused = yield* Deferred.make<CommandId>();
      const databaseLayer = SqlitePersistence.layerFromPath(directory + "/statev2.sqlite").pipe(
        Layer.provide(NodeServices.layer),
      );
      const before = makeHarness({
        databaseLayer,
        interceptMessage: (dispatch) => (command) =>
          command.type === "message.dispatch" &&
          command.commandId.startsWith("coordination-result:")
            ? Effect.gen(function* () {
                if (boundary === "after acceptance" || boundary === "legacy acceptance")
                  yield* dispatch(command);
                yield* Deferred.succeed(paused, command.commandId);
                return yield* Effect.never;
              })
            : dispatch(command),
      });
      const command = yield* Effect.gen(function* () {
        yield* (yield* ThreadLaunch.ThreadLaunchService).launch(
          launchInput({ command: "reserve", thread: threadId }),
        );
        const threads = yield* ThreadManagement.ThreadManagementService;
        const sql = yield* SqlClient.SqlClient;
        yield* threads.registerCoordinationRequest({
          requesterThreadId: threadId,
          responder: peer,
          requestMessageId,
        });
        yield* sql`INSERT INTO home_remote_requests(request_message_id,requester_thread_id,environment_id,thread_id,run_id)
          VALUES (${requestMessageId},${threadId},${peer.environmentId},${peer.threadId},${runId})`;
        yield* threads
          .deliverCoordinationResult(
            { threadId, requestMessageId, sourceRunId: runId, text: "Keep" },
            peer,
          )
          .pipe(Effect.forkScoped);
        const id = yield* Deferred.await(paused);
        if (boundary.startsWith("legacy")) yield* sql`DELETE FROM home_result_reservations`;
        if (boundary === "before dispatch") {
          yield* sql`INSERT INTO home_remote_requests(request_message_id,requester_thread_id,environment_id,thread_id,run_id)
            VALUES ('home-request:studio:later',${threadId},${peer.environmentId},${peer.threadId},${runId})`;
        }
        return id;
      }).pipe(Effect.scoped, Effect.provide(before.layer));
      const reading = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const base = Layer.mergeAll(
        makeHarness({ databaseLayer }).layer,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("hub")),
        }),
        Layer.mock(PeerForwarding.PeerForwarding)({
          waitForThread: () =>
            Effect.succeed({
              threadId: peer.threadId,
              runId,
              status: "completed" as const,
              timedOut: false,
            }),
          readThread: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(reading, yield* Effect.fiber);
              return yield* new OrchestratorMcpFailure({
                code: "capability_denied",
                message: "Unavailable",
              });
            }),
        }),
      );
      yield* Effect.gen(function* () {
        yield* (yield* HomeRemoteRequests.HomeRemoteRequests).start();
        assert.isTrue(Exit.isSuccess(yield* Fiber.await(yield* Deferred.await(reading))));
        const threads = yield* ThreadManagement.ThreadManagementService;
        const sql = yield* SqlClient.SqlClient;
        if (boundary === "legacy key only") {
          assert.deepStrictEqual(
            yield* sql`SELECT answered,wait_refused FROM home_remote_requests`,
            [{ answered: 0, wait_refused: 1 }],
          );
          assert.isEmpty((yield* threads.getThreadProjection(threadId)).messages);
          assert.isEmpty(yield* sql`SELECT * FROM home_activity`);
          return;
        }
        assert.deepStrictEqual(
          (yield* threads.getThreadProjection(threadId)).messages.map((m) => [m.id, m.text]),
          [[command, "Keep"]],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT command_id,json_extract(payload_json,'$.text') AS text FROM home_activity`,
          [{ command_id: command, text: "Keep" }],
        );
        assert.isEmpty(yield* sql`SELECT * FROM home_result_reservations`);
        assert.isEmpty(
          yield* sql`SELECT * FROM home_remote_requests WHERE answered=0 OR wait_refused=1`,
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(HomeRemoteRequests.layer.pipe(Layer.provideMerge(base))),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["held", "original signal", "terminal signal"])(
  "shares the first successful continuation receipt across both run IDs: %s",
  (first) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const { threadId } = yield* launches.launch(
        launchInput({ command: "create-alias", thread: "home:alias" }),
      );
      const peer = {
        environmentId: EnvironmentId.make("studio"),
        threadId: ThreadId.make("worker"),
      };
      const requestMessageId = MessageId.make("asked");
      yield* threads.registerCoordinationRequest({
        requesterThreadId: threadId,
        responder: peer,
        requestMessageId,
      });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO home_remote_requests(request_message_id,requester_thread_id,environment_id,thread_id,run_id)
      VALUES (${requestMessageId},${threadId},${peer.environmentId},${peer.threadId},'original')`;
      const send = (run: string, text: string) =>
        threads.sendToThread({
          threadId,
          projectId,
          commandId: CommandId.make(text),
          messageId: MessageId.make(text),
          linkedSender: { ...peer, title: "Worker" },
          mode: "auto",
          text,
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          homeSignal: { kind: "result", environmentId: peer.environmentId, runId: RunId.make(run) },
        });
      if (first !== "held")
        yield* send(first === "original signal" ? "original" : "resumed", "First");
      // Pause at the follower's durable mapping, just before it calls the receiver.
      yield* sql`UPDATE home_remote_requests SET terminal_run_id='resumed',pending_reply=${first === "held" ? "First" : null}`;
      if (first === "held") {
        assert.equal((yield* send("resumed", "Changed")).delivery, "recorded");
        const steer = MessageId.make("steer");
        yield* threads.registerCoordinationRequest({
          requesterThreadId: threadId,
          requestMessageId: steer,
          responder: peer,
        });
        yield* sql`INSERT INTO home_remote_requests
          (request_message_id,requester_thread_id,environment_id,thread_id,run_id,terminal_run_id)
          VALUES (${steer},${threadId},${peer.environmentId},${peer.threadId},'resumed','resumed')`;
        const competitor = yield* threads.deliverCoordinationResult(
          { threadId, requestMessageId: steer, text: "Changed direct" },
          peer,
        );
        assert.equal(competitor.delivery, "recorded");
      }
      yield* threads.deliverCoordinationResult(
        {
          threadId,
          requestMessageId,
          sourceRunId: RunId.make("resumed"),
          text: first === "held" ? "First" : "Fallback",
        },
        peer,
      );
      yield* sql`UPDATE home_remote_requests SET answered=1, pending_reply=NULL`;
      const keys =
        yield* sql`SELECT command_id FROM home_delivery_keys WHERE json_valid(id) AND json_extract(id,'$[3]')='outcome'`;
      assert.lengthOf(keys, 2);
      assert.deepStrictEqual(keys[0], keys[1]);
      yield* send("original", "Late original");
      yield* send("resumed", "Late terminal");
      yield* threads.deliverCoordinationResult(
        { threadId, requestMessageId, text: "Late direct" },
        peer,
      );
      yield* send("independent", "Independent");
      assert.deepStrictEqual(
        (yield* threads.getThreadProjection(threadId)).messages.map((m) =>
          m.text.split("\n").at(-1),
        ),
        ["First", "Independent"],
      );
    }).pipe(Effect.provide(makeHarness().layer)),
);

// Home's threads.send uses one ID for command and message; t3_thread_send derives two.
it.effect.each(
  [
    { name: "a Home signal", target: "home:reuse-signal", signal: true },
    { name: "a recorded Home send", target: "home:reuse-recorded", signal: false },
    { name: "a plain thread", target: "reuse-plain", signal: false },
  ].flatMap((variant) => [
    { ...variant, ids: "one ID" },
    { ...variant, target: `${variant.target}-two`, ids: "two IDs" },
  ]),
)(
  "a reused request ID refuses only changed text, for $name with $ids",
  ({ target, signal, ids }) => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId } = yield* launches.launch(
        launchInput({ command: `create-${target}`, thread: target }),
      );
      const messageId = MessageId.make(
        ids === "one ID" ? `${target}:command` : `${target}:message`,
      );
      const send = (text: string) =>
        threads.sendToThread({
          threadId,
          projectId,
          commandId: CommandId.make(`${target}:command`),
          messageId,
          linkedSender: {
            threadId: ThreadId.make("worker"),
            environmentId: EnvironmentId.make("peer"),
            title: "Worker",
          },
          mode: "queue",
          text,
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          ...(signal
            ? {
                homeSignal: {
                  kind: "decision" as const,
                  environmentId: EnvironmentId.make("peer"),
                  runId: RunId.make(`${target}:run`),
                },
              }
            : {}),
        });
      const first = yield* send("Ship it");
      assert.isFalse(reusedRequestIdConflicts(first, messageId, "Ship it"));
      const retry = yield* send("Ship it");
      assert.isFalse(reusedRequestIdConflicts(retry, messageId, "Ship it"));
      const changed = yield* send("Do not ship it");
      assert.isTrue(reusedRequestIdConflicts(changed, messageId, "Do not ship it"));
      if (first.delivery !== "recorded" && retry.delivery !== "recorded")
        assert.equal(retry.message.id, first.message.id);
      const projection = yield* threads.getThreadProjection(threadId);
      const sent = projection.messages.filter((message) => message.role === "user");
      assert.lengthOf(sent, first.delivery === "recorded" ? 0 : 1);
      assert.lengthOf(projection.runs, first.delivery === "recorded" ? 0 : 1);
    }).pipe(Effect.provide(harness.layer));
  },
);
