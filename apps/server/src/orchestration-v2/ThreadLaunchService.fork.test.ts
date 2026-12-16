import * as SqlClient from "effect/sql/SqlClient";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapter.ts";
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
