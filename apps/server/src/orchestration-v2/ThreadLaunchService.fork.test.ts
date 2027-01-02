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
  EventId,
  NodeId,
  RuntimeRequestId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { resultCommandId } from "../home/homeDelivery.ts";
import * as CaptainRouting from "../home/CaptainRouting.ts";
import * as HomeFailover from "../home/HomeFailover.ts";
import * as CaptainService from "../home/CaptainService.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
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
          : (() => {
              const getSettings = options.getLaunchSettings;
              return Layer.unwrap(
                Effect.map(PubSub.sliding<void>(1), (homeChanges) =>
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings,
                    homeChanges,
                  }),
                ),
              );
            })(),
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

const responders = {
  here: { environmentId: EnvironmentId.make("hub"), threadId: ThreadId.make("chief") },
  linked: { environmentId: EnvironmentId.make("studio"), threadId: ThreadId.make("chief") },
};

/** Home with one request out to a chief, and that chief's ways to answer it. */
const homeAsking = Effect.fn(function* (
  actor: (typeof responders)["here"],
  options: { readonly busy?: boolean; readonly awaited?: boolean } = {},
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const sql = yield* SqlClient.SqlClient;
  const { threadId } = yield* (yield* ThreadLaunch.ThreadLaunchService).launch(
    launchInput({
      command: "create-asking",
      thread: "home:asking",
      ...(options.busy ? { message: "Ask the chief" } : {}),
    }),
  );
  const before = (yield* threads.getThreadProjection(threadId)).messages.length;
  const ask = (id: string, awaited = false) =>
    threads.registerCoordinationRequest({
      requesterThreadId: threadId,
      requestMessageId: MessageId.make(id),
      responder: actor,
      awaited,
    });
  yield* ask("asked", options.awaited);
  return {
    threads,
    threadId,
    ask,
    /** A finished turn's last text, or without a run the chief's own `replyToMessageId` send. */
    reply: (text: string, run?: string, id = "asked", also: ReadonlyArray<string> = []) =>
      threads.deliverCoordinationResult(
        {
          threadId,
          requestMessageId: MessageId.make(id),
          ...(run === undefined
            ? { replyMessageId: MessageId.make(text) }
            : { sourceRunId: RunId.make(run) }),
          ...(also.length === 0 ? {} : { requestMessageIds: also.map((id) => MessageId.make(id)) }),
          routine: true,
          text,
        },
        actor,
      ),
    /** What reached Home's conversation since it asked. */
    heard: threads
      .getThreadProjection(threadId)
      .pipe(Effect.map(({ messages }) => messages.slice(before).map((m) => m.text))),
    saved: sql<{ text: string }>`SELECT json_extract(payload_json,'$.text') AS text
      FROM home_activity WHERE home_thread_id=${threadId} AND kind='send' AND command_id IS NULL
      ORDER BY sequence`.pipe(Effect.map((rows) => rows.map((row) => row.text))),
  };
});

it.effect.each([
  { from: "here", busy: false },
  { from: "here", busy: true },
  { from: "linked", busy: false },
  { from: "linked", busy: true },
] as const)("saves a routine reply without waking Home: $from, busy $busy", ({ from, busy }) =>
  Effect.gen(function* () {
    const home = yield* homeAsking(responders[from], { busy });
    const runs = (yield* home.threads.getThreadProjection(home.threadId)).runs.length;
    assert.equal((yield* home.reply("On it")).delivery, "recorded");
    assert.equal((yield* home.reply("Understood", "run")).delivery, "recorded");
    assert.equal((yield* home.reply("Understood", "run")).delivery, "recorded");
    assert.isEmpty(yield* home.heard);
    assert.lengthOf((yield* home.threads.getThreadProjection(home.threadId)).runs, runs);
    assert.deepStrictEqual(yield* home.saved, ["On it", "Understood"]);
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect.each(["result", "blocker", "decision", "failure"] as const)(
  "a %s wakes Home even after the same run's routine reply was saved",
  (kind) =>
    Effect.gen(function* () {
      const actor = responders.linked;
      const home = yield* homeAsking(actor);
      const runId = RunId.make("run");
      yield* home.reply("Understood", runId);
      yield* kind === "failure"
        ? home.threads.deliverCoordinationResult(
            {
              threadId: home.threadId,
              requestMessageId: MessageId.make("asked"),
              sourceRunId: runId,
              failed: true,
              text: "Needs Home",
            },
            actor,
          )
        : home.threads.sendToThread({
            threadId: home.threadId,
            projectId,
            commandId: CommandId.make("signal"),
            messageId: MessageId.make("signal"),
            linkedSender: { ...actor, title: "Chief" },
            mode: "auto",
            text: "Needs Home",
            attachments: [],
            createdBy: "agent",
            creationSource: "mcp",
            homeSignal: { kind, environmentId: actor.environmentId, runId },
          });
      const heard = yield* home.heard;
      assert.lengthOf(heard, 1);
      assert.include(heard[0], "Needs Home");
    }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect("a reply Home waits for wakes it once, and the next routine one does not", () =>
  Effect.gen(function* () {
    const actor = responders.here;
    const home = yield* homeAsking(actor);
    yield* home.threads.awaitCoordinationResults(home.threadId, actor);
    // A second message steered into the awaited run gets the answer for both.
    yield* home.ask("steered");
    yield* home.reply("The answer", "run", "steered", ["asked", "steered"]);
    yield* home.reply("The answer", "run", "steered", ["asked", "steered"]);
    assert.deepStrictEqual(yield* home.heard, ["The answer"]);
    yield* home.ask("note");
    yield* home.reply("Understood", "next", "note");
    assert.deepStrictEqual(yield* home.heard, ["The answer"]);
    // Asking for structured output waits for the answer from the start.
    yield* home.ask("output", true);
    yield* home.reply("Structured", "output-run", "output");
    assert.deepStrictEqual(yield* home.heard, ["The answer", "Structured"]);
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect.each([
  { from: "here", reason: "requested" },
  { from: "linked", reason: "requested" },
  { from: "here", reason: "launched" },
] as const)("a $reason watch decides whether a reply wakes Home: $from", ({ from, reason }) =>
  Effect.gen(function* () {
    const home = yield* homeAsking(responders[from]);
    yield* home.reply("Finished", "run");
    const requested = reason === "requested";
    assert.deepStrictEqual(yield* home.heard, requested ? ["Finished"] : []);
    assert.deepStrictEqual(yield* home.saved, requested ? [] : ["Finished"]);
  }).pipe(
    Effect.provide(
      makeHarness({
        serverSettings: {
          home: {
            threadId: ThreadId.make("home:asking"),
            watches: [{ ...responders[from], reason }],
          },
        },
      }).layer,
    ),
  ),
);

it.effect("one run's answer leaves the wait on another run's request alone", () =>
  Effect.gen(function* () {
    const home = yield* homeAsking(responders.here);
    // "asked" and "steered" went into run 1; "queued" waits behind it for run 2.
    yield* home.ask("queued", true);
    yield* home.ask("steered");
    yield* home.reply("Done with the first", "run-1", "steered", ["asked", "steered"]);
    assert.isEmpty(yield* home.heard);
    yield* home.reply("The queued answer", "run-2", "queued");
    assert.deepStrictEqual(yield* home.heard, ["The queued answer"]);
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect.each([false, true])(
  "a direct reply never uses up the run's final answer, awaited %s",
  (awaited) =>
    Effect.gen(function* () {
      const home = yield* homeAsking(responders.here, { awaited });
      yield* home.reply("On it");
      yield* home.reply("Which one do you want?", "run");
      yield* home.reply("Which one do you want?", "run");
      assert.deepStrictEqual(
        yield* home.heard,
        awaited ? ["On it", "Which one do you want?"] : ["Which one do you want?"],
      );
    }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect("a result signal wakes Home once even when the user steered that run", () =>
  Effect.gen(function* () {
    const home = yield* homeAsking(responders.here);
    const chief = responders.here.threadId;
    yield* (yield* ThreadLaunch.ThreadLaunchService).launch(
      launchInput({ command: "create-chief", thread: chief, message: "The user is here" }),
    );
    const { runs } = yield* home.threads.getThreadProjection(chief);
    const signal = home.threads.sendToThread({
      threadId: home.threadId,
      projectId,
      commandId: CommandId.make("result"),
      messageId: MessageId.make("result"),
      senderThreadId: chief,
      mode: "auto",
      text: "The result",
      attachments: [],
      createdBy: "agent",
      creationSource: "mcp",
      // An older run's id must not lose it either.
      homeSignal: {
        kind: "result",
        environmentId: responders.here.environmentId,
        runId: RunId.make("older"),
      },
    });
    yield* signal;
    yield* signal;
    yield* home.reply("Sent the result.", runs[0]!.id);
    const heard = yield* home.heard;
    assert.lengthOf(heard, 1);
    assert.include(heard[0], "The result");
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect.each([
  {
    how: "asks in its text",
    text: "Two options fit.\n\n**Should I take the first?**",
    wakes: true,
  },
  { how: "asks above a list", text: "Which one?\n\n- A: fast\n- B: safe", wakes: true },
  { how: "asks above code", text: "Run this?\n\n```sh\nvp test\n```", wakes: true },
  { how: "asks, then waits", text: "Da nastavim?\n\nČekam tvoj odgovor.", wakes: true },
  { how: "asks loudly", text: "Spojiti sada?!", wakes: true },
  { how: "asks before a comment", text: "Merge it?\n<!-- note -->", wakes: true },
  { how: "asks about a link", text: "Is it https://example.test/a?", wakes: true },
  { how: "asked and settled it", text: "Which one? The first.\n\nMerged it.", wakes: true },
  { how: "links a query", text: "See https://example.test/?page=2 for it.", wakes: false },
  { how: "quotes code", text: "Fixed `a ? b : c` and:\n\n```ts\na?.b\n```", wakes: false },
])("a routine reply that $how wakes Home: $wakes", ({ text, wakes }) =>
  Effect.gen(function* () {
    const home = yield* homeAsking(responders.linked);
    yield* home.reply(text, "run");
    assert.deepStrictEqual(yield* home.heard, wakes ? [text] : []);
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect.each(["user_input", "command"] as const)(
  "a turn that ends with an open %s request wakes Home",
  (kind) =>
    Effect.gen(function* () {
      const home = yield* homeAsking(responders.here);
      const chief = responders.here.threadId;
      yield* (yield* ThreadLaunch.ThreadLaunchService).launch(
        launchInput({ command: "create-chief", thread: chief }),
      );
      const now = yield* DateTime.now;
      yield* (yield* ProjectionStore.ProjectionStoreV2).apply({
        id: EventId.make("event:open-request"),
        type: "runtime-request.updated",
        threadId: chief,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("open-request"),
          nodeId: NodeId.make("node:open-request"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind,
          status: "pending",
          responseCapability: { type: "not_resumable", reason: "Test" },
          createdAt: now,
          resolvedAt: null,
        },
      });
      yield* home.reply("I left a request open.", "run");
      assert.deepStrictEqual(yield* home.heard, ["I left a request open."]);
    }).pipe(
      Effect.provide(
        Layer.fresh(ProjectionStore.layer).pipe(Layer.provideMerge(makeHarness().layer)),
      ),
    ),
);

/** A `result` signal from the chief, `text` naming both the call and what it says. */
const signalResult = (
  home: {
    readonly threads: ThreadManagement.ThreadManagementService["Service"];
    threadId: ThreadId;
  },
  actor: (typeof responders)["here"],
  text: string,
) =>
  home.threads.sendToThread({
    threadId: home.threadId,
    projectId,
    commandId: CommandId.make(text),
    messageId: MessageId.make(text),
    ...(actor === responders.here
      ? { senderThreadId: actor.threadId }
      : { linkedSender: { ...actor, title: "Chief" } }),
    mode: "auto",
    text,
    attachments: [],
    createdBy: "agent",
    creationSource: "mcp",
    homeSignal: {
      kind: "result",
      environmentId: actor.environmentId,
      runId: RunId.make("run"),
    },
  });

it.effect.each(["here", "linked"] as const)(
  "every signal of one run wakes Home once, whatever came before it: %s",
  (from) =>
    Effect.gen(function* () {
      const actor = responders[from];
      const home = yield* homeAsking(actor);
      yield* home.reply("On it");
      yield* home.threads.deliverCoordinationResult(
        {
          threadId: home.threadId,
          requestMessageId: MessageId.make("asked"),
          sourceRunId: RunId.make("run"),
          failed: true,
          text: "Failed",
        },
        actor,
      );
      for (const text of ["First", "Second", "First", "Second"])
        yield* signalResult(home, actor, text);
      assert.deepStrictEqual(
        (yield* home.heard).map((text) => text.split("\n").at(-1)),
        ["Failed", "First", "Second"],
      );
    }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect.each(
  (["here", "linked"] as const).flatMap((from) =>
    (["awaited", "interrupted", "asks", "watched", "routine"] as const).map((end) => ({
      from,
      end,
    })),
  ),
)("a signal before it changes nothing for a run that ends $end: $from", ({ from, end }) => {
  const actor = responders[from];
  return Effect.gen(function* () {
    const home = yield* homeAsking(actor);
    yield* signalResult(home, actor, "Signal");
    if (end === "awaited") yield* home.threads.awaitCoordinationResults(home.threadId, actor);
    const text = end === "asks" ? "Which one?" : "The end";
    const finish = home.threads.deliverCoordinationResult(
      {
        threadId: home.threadId,
        requestMessageId: MessageId.make("asked"),
        sourceRunId: RunId.make("run"),
        ...(end === "interrupted" ? {} : { routine: true }),
        text,
      },
      actor,
    );
    yield* finish;
    yield* finish;
    const heard = yield* home.heard;
    assert.deepStrictEqual(heard.slice(1), end === "routine" ? [] : [text]);
    assert.deepStrictEqual(yield* home.saved, end === "routine" ? [text] : []);
  }).pipe(
    Effect.provide(
      makeHarness({
        serverSettings: {
          home: {
            threadId: ThreadId.make("home:asking"),
            watches: end === "watched" ? [{ ...actor, reason: "requested" }] : [],
          },
        },
      }).layer,
    ),
  );
});

it.effect("an id the previous version used for a direct reply is free for no final answer", () =>
  Effect.gen(function* () {
    const actor = responders.here;
    const home = yield* homeAsking(actor);
    // The previous version delivered a direct reply under the request's own result id.
    const id = resultCommandId(actor, "asked");
    yield* home.threads.sendToThread({
      threadId: home.threadId,
      projectId,
      commandId: id,
      messageId: MessageId.make(id),
      mode: "auto",
      text: "On it",
      attachments: [],
      createdBy: "system",
      creationSource: "server",
    });
    yield* home.reply("Which one do you want?", "run");
    assert.deepStrictEqual(yield* home.heard, ["On it", "Which one do you want?"]);
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect("a send saved silently wakes Home once it is repeated as a signal", () =>
  Effect.gen(function* () {
    const actor = responders.linked;
    const home = yield* homeAsking(actor);
    const send = (text: string, signal: boolean) =>
      home.threads.sendToThread({
        threadId: home.threadId,
        projectId,
        commandId: CommandId.make("need"),
        messageId: MessageId.make("need"),
        linkedSender: { ...actor, title: "Chief" },
        mode: "auto",
        text,
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        ...(signal
          ? {
              homeSignal: {
                kind: "decision" as const,
                environmentId: actor.environmentId,
                runId: RunId.make("run"),
              },
            }
          : {}),
      });
    assert.equal((yield* send("A or B?", false)).delivery, "recorded");
    // Other words under the same id are refused, not delivered as if they were these.
    const other = yield* send("C or D?", true);
    assert.isTrue(reusedRequestIdConflicts(other, MessageId.make("need"), "C or D?"));
    assert.isEmpty(yield* home.heard);
    yield* send("A or B?", true);
    yield* send("A or B?", true);
    const heard = yield* home.heard;
    assert.lengthOf(heard, 1);
    assert.include(heard[0], "A or B?");
    assert.isEmpty(yield* home.saved);
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect("a direct reply reusing an id for other words is refused, not swapped", () =>
  Effect.gen(function* () {
    const actor = responders.here;
    const home = yield* homeAsking(actor);
    const reply = (text: string) =>
      home.threads
        .deliverCoordinationResult(
          {
            threadId: home.threadId,
            requestMessageId: MessageId.make("asked"),
            replyMessageId: MessageId.make("same"),
            routine: true,
            text,
          },
          actor,
        )
        .pipe(Effect.map((result) => reusedRequestIdConflicts(result, result.message.id, text)));
    assert.isFalse(yield* reply("Fine."));
    assert.isFalse(yield* reply("Fine."));
    assert.isTrue(yield* reply("Which B?"));
    const kept = [...(yield* home.heard), ...(yield* home.saved)];
    assert.deepStrictEqual(kept, ["Fine."]);
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect("a watch added in the turn that asked releases an answer that came first", () =>
  Effect.gen(function* () {
    const actor = responders.linked;
    const home = yield* homeAsking(actor, { busy: true });
    yield* home.reply("On it");
    yield* home.reply("Finished", "run");
    assert.isEmpty(yield* home.heard);
    yield* home.threads.releaseSavedReplies(home.threadId, actor);
    yield* home.threads.releaseSavedReplies(home.threadId, actor);
    assert.deepStrictEqual(yield* home.heard, ["On it", "Finished"]);
    assert.isEmpty(yield* home.saved);
  }).pipe(Effect.provide(makeHarness().layer)),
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
        assert.notEqual(late.delivery, "recorded");
        if (!same) {
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.await(yield* Deferred.await(following));
        }
        const all = (yield* threads.getThreadProjection(threadId)).messages;
        const messages = all.filter(({ text }) => !text.includes("its machine refuses"));
        // One notice for the refused wait, and one for the second run's refused answer.
        assert.lengthOf(all, messages.length + (same ? 1 : 2));
        assert.lengthOf(messages, 2);
        assert.include(messages[0]!.text, "Failed");
        assert.equal(messages[1]!.text, "Keep");
      }).pipe(
        Effect.provide(
          HomeService.layer.pipe(
            Layer.provideMerge(HomeRemoteRequests.layer.pipe(Layer.provideMerge(base))),
          ),
        ),
      );
    }).pipe(Effect.scoped),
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

it.effect(
  "Home cannot steer a captain through public chat and demotion leaves both threads intact",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const home = yield* launches.launch(launchInput({ command: "home", thread: "home:quiet" }));
      const captain = yield* launches.launch(
        launchInput({ command: "captain", thread: "captain" }),
      );
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO captains(thread_id,name,job,shape,color,face,active,revision) VALUES ('captain','Captain','job','disk','red','pixel',1,1)`;
      const before = yield* threads.getShellSnapshot({ location: "active" });
      for (const [source, target] of [
        [home, captain],
        [captain, home],
      ] as const) {
        const failure = yield* threads
          .sendToThread({
            threadId: target.threadId,
            projectId,
            messageId: MessageId.make("private"),
            commandId: CommandId.make("private"),
            senderThreadId: source.threadId,
            mode: "steer",
            text: "private",
            attachments: [],
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(Effect.flip);
        assert.match(failure.message, /t3_captain/);
        const projection = yield* threads.getThreadProjection(target.threadId);
        assert.isEmpty(projection.messages);
        assert.isEmpty(projection.runs);
      }
      yield* sql`UPDATE captains SET active=0`;
      assert.deepEqual(
        (yield* threads.getShellSnapshot({ location: "active" })).threads,
        before.threads,
      );
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "opens idle project roles once and dispatches distinct Home tasks without steering",
  () => {
    const here = EnvironmentId.make("host");
    const home = { environmentId: here, threadId: ThreadId.make("home:captain") };
    const linked = { ...home, environmentId: EnvironmentId.make("peer") };
    let scratch = true;
    const harness = makeHarness({
      managedFolders: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: (id) => Effect.succeed(id === otherProjectId && scratch),
        folderForThread: () => Effect.succeedNone,
      }),
      serverSettings: {
        home: { threadId: home.threadId },
        defaultModelSelection: { ...modelSelection, model: "host-default" },
        projectSettingsFolded: true,
        projectSettingsOverrides: {
          [otherProjectId]: {
            defaultModelSelection: { ...modelSelection, model: "project-pick" },
            defaultRuntimeMode: "approval-required",
          },
        },
      },
    });
    const consultations: string[] = [];
    const layer = CaptainService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          harness.layer,
          NodeServices.layer,
          Layer.mock(HomeFailover.HomeFailover)({ confirm: () => Effect.void }),
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(here),
          }),
          Layer.mock(HomeWorkspace.HomeWorkspace)({
            root: project.workspaceRoot,
            contains: (root) => Effect.succeed(root === project.workspaceRoot),
            ensureProject: Effect.succeed({ projectId, workspaceRoot: project.workspaceRoot }),
          }),
          Layer.mock(PeerMcpClient.PeerMcpClient)({}),
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: () =>
              Effect.succeed({
                enabled: true,
                textGeneration: {
                  generateCaptainReply: ({ prompt }: { prompt: string }) => {
                    consultations.push(prompt);
                    return Effect.succeed({ kind: "private", text: "private answer" });
                  },
                },
              } as unknown as ProviderInstance),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const service = yield* CaptainService.CaptainService;
      const sql = yield* SqlClient.SqlClient;
      yield* launches.launch(launchInput({ command: "home", thread: home.threadId }));
      const ordinary = yield* launches.launch({
        ...launchInput({ command: "ordinary", thread: "ordinary" }),
        title: "Project coordinator",
        projectId: otherProjectId,
      });
      const target = { role: "coordinator", projectId: otherProjectId } as const;
      const unbound = { ...target, clientRequestId: "one", task: "fix project" };
      const attempt = { started: false };
      const track = Effect.provideService(CaptainRouting.attempt, attempt);
      yield* service
        .consult(home, { ...unbound, projectId: ProjectId.make("missing") })
        .pipe(track, Effect.flip);
      assert.isFalse(attempt.started);
      assert.isEmpty((yield* service.list()).captains);
      for (const input of [
        { ...unbound, message: "private" },
        { ...unbound, threadId: ordinary.threadId },
        { ...unbound, role: "technical" as const },
      ]) {
        yield* service.consult(home, input).pipe(Effect.flip);
      }
      yield* service
        .consult({ environmentId: here, threadId: ordinary.threadId }, unbound)
        .pipe(Effect.flip);
      yield* service
        .consult({ ...home, threadId: ThreadId.make("home:old") }, unbound)
        .pipe(Effect.flip);
      assert.isEmpty((yield* service.list()).captains);
      yield* sql`INSERT INTO captain_workers(home_id,worker_id,mode) VALUES(${here},${here},'paused')`;
      yield* service.consult(linked, unbound).pipe(Effect.flip);
      assert.isEmpty((yield* service.list()).captains);
      yield* sql`DELETE FROM captain_workers`;
      const optIn = { ...target, optIn: true } as const;
      assert.match((yield* service.ensure(optIn).pipe(Effect.flip)).message, /Scratch/);
      yield* service
        .set({
          threadId: ordinary.threadId,
          captain: { name: "No", job: "scratch", face: "pixel", shape: "disk", color: "red" },
        })
        .pipe(Effect.flip);
      scratch = false;
      yield* service.ensure(target).pipe(Effect.flip);
      yield* service.consult(home, unbound).pipe(Effect.flip);
      assert.isEmpty((yield* service.list()).captains);
      const [a, b] = yield* Effect.all([service.ensure(optIn), service.ensure(optIn)], {
        concurrency: 2,
      });
      const task = { ...unbound, threadId: a.threadId };
      assert.deepEqual(a, b);
      yield* service.consult(home, { ...task, threadId: ordinary.threadId }).pipe(Effect.flip);
      yield* service.ensure({ ...optIn, expectedThreadId: ordinary.threadId }).pipe(Effect.flip);
      assert.notEqual(a.threadId, ordinary.threadId);
      assert.equal(a.status, "idle");
      assert.isFalse(a.pinned);
      scratch = true;
      assert.isEmpty((yield* service.list()).captains);
      yield* service.consult(home, task).pipe(Effect.flip);
      scratch = false;
      const snapshot = yield* threads.getThreadProjection(a.threadId);
      assert.equal(snapshot.thread.projectId, otherProjectId);
      assert.equal(snapshot.thread.modelSelection.model, "project-pick");
      assert.equal(snapshot.thread.runtimeMode, "approval-required");
      assert.isEmpty(snapshot.runs);
      assert.isEmpty(snapshot.messages);
      assert.isEmpty(consultations);
      const privateAttempt = { started: false };
      yield* service
        .consult(home, {
          ...target,
          threadId: a.threadId,
          message: "private",
          clientRequestId: "one",
        })
        .pipe(Effect.provideService(CaptainRouting.attempt, privateAttempt));
      assert.isTrue(privateAttempt.started);
      assert.lengthOf(consultations, 1);
      assert.isEmpty((yield* threads.getThreadProjection(a.threadId)).runs);
      const [first, retry] = yield* Effect.all(
        [service.consult(home, task), service.consult(home, task)],
        { concurrency: 2 },
      );
      assert.deepEqual(first, retry);
      assert.include(first, {
        threadId: a.threadId,
        delivery: "started",
        projectId: otherProjectId,
      });
      yield* service.consult(home, { ...task, task: "changed" }).pipe(track, Effect.flip);
      assert.isTrue(attempt.started);
      const second = yield* service.consult(linked, { ...task, task: "other home" });
      assert.include(second, { threadId: a.threadId, delivery: "queued" });
      yield* sql`INSERT INTO captain_workers(home_id,worker_id,mode,coordination_only) VALUES(${here},${here},'enabled',1)`;
      yield* service.consult(linked, { ...task, clientRequestId: "blocked" }).pipe(Effect.flip);
      yield* sql`DELETE FROM captain_workers`;
      const active = yield* threads.getThreadProjection(a.threadId);
      assert.lengthOf(active.runs, 2);
      assert.equal(active.runs[1]?.status, "queued");
      assert.deepEqual(
        active.messages.map((m) => m.text),
        ["fix project", "other home"],
      );
      assert.equal(active.messages[0]?.senderThreadId, home.threadId);
      assert.equal(active.messages[1]?.linkedSender?.environmentId, linked.environmentId);
      assert.isEmpty((yield* threads.getThreadProjection(home.threadId)).messages);
      assert.lengthOf((yield* service.activity({ threadId: a.threadId })).items, 2);
      for (const pinned of [true, false]) {
        yield* service.set({ threadId: a.threadId, captain: { ...a, name: "Custom" }, pinned });
        const opened = yield* service.ensure(optIn);
        assert.include(opened, { ...target, name: "Custom", threadId: a.threadId, pinned });
        assert.deepEqual((yield* threads.getThreadProjection(a.threadId)).runs, active.runs);
      }
      const settings = yield* ServerSettings.ServerSettingsService;
      const original = (yield* settings.getSettings).home;
      yield* settings.updateSettings({ home: { ...original, threadId: null } });
      yield* sql`CREATE TRIGGER lose_activation BEFORE UPDATE OF active ON captains
        WHEN NEW.role='technical' BEGIN SELECT RAISE(ABORT, 'lost activation'); END`;
      yield* service.ensure({ role: "technical" }).pipe(Effect.flip);
      const [reserved] = yield* sql<{
        id: string;
      }>`SELECT thread_id AS id FROM captains WHERE role='technical'`;
      yield* sql`DROP TRIGGER lose_activation`;
      const technical = yield* service.ensure({ role: "technical" });
      assert.equal(technical.threadId, reserved?.id);
      assert.equal(
        (yield* threads.getThreadProjection(technical.threadId)).thread.modelSelection.model,
        "host-default",
      );
      assert.isNull((yield* service.list()).home);
      const review = {
        role: "technical",
        task: "review infrastructure",
        clientRequestId: "review",
      } as const;
      yield* service.consult(home, review).pipe(Effect.flip);
      const delivered = yield* service.consult(linked, review);
      assert.include(delivered, {
        threadId: technical.threadId,
        name: "Technical CoS",
        delivery: "started",
      });
      yield* settings.updateSettings({ home: original });
      assert.deepEqual(yield* service.ensure({ role: "technical" }), {
        ...technical,
        status: "working",
      });
      assert.deepEqual(yield* service.consult(linked, review), delivered);
      assert.lengthOf((yield* threads.getThreadProjection(technical.threadId)).runs, 1);
      assert.include(technical, { role: "technical", projectId, pinned: true, status: "idle" });
      yield* service.set({ threadId: technical.threadId, captain: null }).pipe(Effect.flip);
      yield* service
        .set({ threadId: technical.threadId, captain: technical, pinned: false })
        .pipe(Effect.flip);
      assert.lengthOf((yield* service.list()).captains, 2);
      assert.isEmpty((yield* threads.getThreadProjection(ordinary.threadId)).runs);
      assert.lengthOf(yield* sql`SELECT * FROM captains`, 2);
      yield* threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete-coordinator"),
        threadId: a.threadId,
      });
      assert.isFalse((yield* service.list()).captains.some((item) => item.threadId === a.threadId));
      yield* service.consult(home, task).pipe(Effect.flip);
      const reopen = { ...optIn, expectedThreadId: a.threadId };
      const deleted = yield* service.ensure(reopen).pipe(Effect.flip);
      assert.equal(deleted.deletedCoordinator, a.threadId);
      const recover = { ...reopen, replaceDeleted: true } as const;
      yield* service.ensure({ ...recover, expectedThreadId: technical.threadId }).pipe(Effect.flip);
      yield* sql`CREATE TRIGGER lose_recovery BEFORE UPDATE OF active ON captains
        WHEN NEW.role='coordinator' AND NEW.active=1 BEGIN SELECT RAISE(ABORT, 'lost activation'); END`;
      yield* service.ensure(recover).pipe(Effect.flip);
      yield* sql`DROP TRIGGER lose_recovery`;
      const [replacement, again] = yield* Effect.all(
        [service.ensure(recover), service.ensure(recover)],
        { concurrency: 2 },
      );
      assert.equal(replacement.replacesThreadId, a.threadId);
      assert.equal(again.replacesThreadId, a.threadId);
      assert.equal(
        (yield* service.ensure(reopen).pipe(Effect.flip)).deletedCoordinator,
        a.threadId,
      );
      assert.notEqual(replacement.threadId, a.threadId);
      assert.equal(again.threadId, replacement.threadId);
      assert.equal(replacement.name, "Custom");
      yield* service.consult(home, task).pipe(Effect.flip);
      assert.isEmpty((yield* threads.getThreadProjection(replacement.threadId)).runs);
      assert.isEmpty((yield* service.activity({ threadId: replacement.threadId })).items);
      assert.lengthOf((yield* service.activity({ threadId: a.threadId })).items, 2);
      yield* service.consult(home, {
        ...task,
        threadId: replacement.threadId,
        clientRequestId: "after-replacement",
      });
      assert.lengthOf((yield* threads.getThreadProjection(replacement.threadId)).runs, 1);
      assert.isEmpty((yield* threads.getThreadProjection(ordinary.threadId)).runs);
    }).pipe(Effect.provide(layer));
  },
);
