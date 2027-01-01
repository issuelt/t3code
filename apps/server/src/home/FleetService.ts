/**
 * Runs one Home operation in this environment, for Home here or for Home on a linked environment
 * calling through a full-access link. It acts with the user's reach: any project, no
 * calling-project limit. Nothing here deletes data.
 */
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import { CommandId, MessageId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type FleetActor,
  type FleetInput,
  type HomeFleetInvokeInput,
  type FleetOperation,
  type FleetResult,
  isHomeLaunchedThreadId,
  isHomeThreadId,
} from "@t3tools/contracts/home";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpCapabilitiesInput,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import { foldSearchText } from "@t3tools/shared/path";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as SqlClient from "effect/sql/SqlClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  isThreadManagementError,
  listItemFromShell,
  providerCapabilities,
  readThreadPage,
  reusedRequestIdConflicts,
  reusedRequestIdMessage,
  stopThreadForAgent,
  threadListRowsWithinBudget,
  threadManagementFailure,
  threadStatus,
} from "../mcp/OrchestratorMcpService.ts";
import {
  cloneProject,
  createProject,
  searchThreads,
  updateProject,
} from "../mcp/projectOperations.ts";
import { resultFromThread } from "../mcp/ThreadMetadataMcpService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as Repositories from "../sourceControl/SourceControlRepositoryService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as CaptainRouting from "./CaptainRouting.ts";
import * as HomeWorkspace from "./HomeWorkspace.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import { dispatchFailure, settleFailure } from "../mcp/threadAccess.ts";

const DEFAULT_LIST_LIMIT = 50;
const decodeCapabilitiesInput = Schema.decodeEffect(OrchestratorMcpCapabilitiesInput);

export class FleetService extends Context.Service<
  FleetService,
  {
    /** Runs one operation and returns its result, typed by `FleetResults[op]`. */
    readonly execute: (
      input: HomeFleetInvokeInput,
    ) => Effect.Effect<unknown, OrchestratorMcpFailure>;
  }
>()("t3/home/FleetService") {}

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const orchestrationError = (error: unknown) =>
  failure(
    "orchestration_error",
    error instanceof Error ? error.message : "The operation could not be completed.",
  );

/**
 * Fails when a launch would run in Home's folder, as its project or an
 * existing worktree. That folder's instructions make any agent there act as
 * Home. Every Home launch path calls this.
 */
export const refuseHomeFolder = Effect.fn("FleetService.refuseHomeFolder")(function* (
  services: {
    readonly projects: ProjectService.ProjectService["Service"];
    readonly workspace: HomeWorkspace.HomeWorkspace["Service"];
  },
  input: {
    readonly projectId: ProjectId;
    readonly workspaceStrategy?: OrchestrationV2ThreadLaunchInput["workspaceStrategy"] | undefined;
  },
) {
  const project = yield* services.projects
    .getById(input.projectId)
    .pipe(Effect.mapError(orchestrationError));
  const roots = [
    ...(Option.isSome(project) ? [project.value.workspaceRoot] : []),
    ...(input.workspaceStrategy?.type === "existing_worktree"
      ? [input.workspaceStrategy.worktreePath]
      : []),
  ];
  for (const root of roots) {
    if (yield* services.workspace.contains(root)) {
      return yield* failure("invalid_request", "Threads never launch in Home's folder.");
    }
  }
});

type Handlers = {
  readonly [Op in FleetOperation]: (
    input: FleetInput<Op>,
    actor: FleetActor,
  ) => Effect.Effect<FleetResult<Op>, OrchestratorMcpFailure>;
};

const make = Effect.gen(function* () {
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const captainIds =
    sql === undefined
      ? Effect.succeed(new Set<ThreadId>())
      : sql<{ thread_id: ThreadId }>`SELECT thread_id FROM captains WHERE active=1`.pipe(
          Effect.map((rows) => new Set(rows.map((row) => row.thread_id))),
          Effect.mapError(orchestrationError),
        );
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const workspace = yield* HomeWorkspace.HomeWorkspace;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const random = yield* SecureRandom.SecureRandom;
  const repositories = yield* Repositories.SourceControlRepositoryService;
  const threadSearch = yield* ThreadSearch.ThreadSearch;
  // Links in results point at this environment, wherever the call came from.
  const environmentId = (yield* environment.getDescriptor).environmentId;

  // Home on a linked environment has no thread here, so what it sends names it as its link does.
  const isHere = (actor: FleetActor) => actor.environmentId === environmentId;
  const linkedSender = (actor: FleetActor) => ({
    environmentId: actor.environmentId,
    threadId: actor.threadId,
    title: actor.title ?? "Home",
  });

  // A retried request with the same clientRequestId maps to the same command
  // for the same target thread; another target gets its own command.
  const commandId = (
    actor: FleetActor,
    operation: string,
    target?: { readonly threadId: ThreadId; readonly clientRequestId?: string | undefined },
  ) =>
    (target?.clientRequestId === undefined
      ? random.uuidV4().pipe(Effect.orDie)
      : Effect.succeed(
          `${actor.environmentId}:${actor.threadId}:${target.threadId}:${target.clientRequestId}`,
        )
    ).pipe(Effect.map((key) => CommandId.make(`fleet:${operation}:${key}`)));

  const loadShell = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.mapError(threadManagementFailure),
      Effect.filterOrFail(
        (shell): shell is NonNullable<typeof shell> => shell !== null && shell.deletedAt === null,
        () => failure("thread_not_found", `Thread ${threadId} was not found.`),
      ),
    );

  // Commands fail with the orchestrator's error, whose message names the command; show the reason.
  const commandFailure = (
    error: Parameters<typeof dispatchFailure>[0] | ThreadManagementService.ThreadManagementError,
  ) => (isThreadManagementError(error) ? threadManagementFailure(error) : dispatchFailure(error));

  const requireThreadId = (threadId: ThreadId | undefined) =>
    threadId === undefined
      ? Effect.fail(failure("invalid_request", "threadId is required in another environment."))
      : Effect.succeed(threadId);

  // As the thread tools do: a refusal's own reason, never its private cause.
  const dispatch = (command: OrchestrationV2Command) =>
    threads.dispatch(command).pipe(
      Effect.map((result) => ({ sequence: result.sequence })),
      Effect.mapError(command.type === "thread.settle" ? settleFailure : dispatchFailure),
    );

  const loadRequests = (threadId: ThreadId) =>
    threads
      .getThreadRecords(threadId, ["runtimeRequests", "turnItems"], {
        turnItemTypes: ["user_input_request", "approval_request"],
      })
      .pipe(Effect.mapError(threadManagementFailure));

  const handlers: Handlers = {
    capabilities: Effect.fn("FleetService.capabilities")(function* (input) {
      const catalogInput = yield* decodeCapabilitiesInput(input).pipe(
        Effect.mapError(orchestrationError),
      );
      const providers = yield* providerRegistry.getProviders;
      const capable = new Set<string>(yield* adapters.list());
      // Models the user hid from pickers stay out of the catalog Home chooses from.
      const currentSettings = yield* settings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      return {
        providers: providerCapabilities(providers, capable, currentSettings, catalogInput),
      };
    }),

    "projects.list": Effect.fn("FleetService.projects.list")(function* (input) {
      const snapshot = yield* projects.snapshot.pipe(Effect.mapError(orchestrationError));
      const rows = snapshot.projects.filter((project) => project.deletedAt === null);
      const start = input.cursor ?? 0;
      const end = start + (input.limit ?? 20);
      return { projects: rows.slice(start, end), nextCursor: end < rows.length ? end : null };
    }),

    "projects.create": Effect.fn("FleetService.projects.create")((input) =>
      createProject(input).pipe(
        Effect.provideService(ServerSettings.ServerSettingsService, settings),
        Effect.provideService(ProjectService.ProjectService, projects),
        Effect.provideService(ManagedProjectFolders.ManagedProjectFolders, folders),
        Effect.provideService(SecureRandom.SecureRandom, random),
      ),
    ),

    "projects.update": Effect.fn("FleetService.projects.update")((input) =>
      updateProject(input).pipe(
        Effect.provideService(ServerSettings.ServerSettingsService, settings),
        Effect.provideService(ProjectService.ProjectService, projects),
        Effect.provideService(SecureRandom.SecureRandom, random),
      ),
    ),

    "projects.clone": Effect.fn("FleetService.projects.clone")((input) =>
      cloneProject(input).pipe(
        Effect.provideService(Repositories.SourceControlRepositoryService, repositories),
      ),
    ),

    "threads.search": Effect.fn("FleetService.threads.search")((input, actor) =>
      searchThreads(input, {
        environmentId,
        currentThreadId: actor.environmentId === environmentId ? actor.threadId : null,
      }).pipe(Effect.provideService(ThreadSearch.ThreadSearch, threadSearch)),
    ),

    "threads.list": Effect.fn("FleetService.threads.list")(function* (input, actor) {
      // As t3_thread_list does, except that an omitted project lists every project.
      const projectId = input.allProjects ? undefined : input.projectId;
      if (projectId !== undefined) {
        yield* projects.getById(projectId).pipe(
          Effect.mapError(orchestrationError),
          Effect.filterOrFail(Option.isSome, () =>
            failure("invalid_request", `Project ${projectId} was not found.`),
          ),
        );
      }
      const archived = input.archived === true;
      // An empty list is no filter: clients that fill every optional field send `[]`.
      const statuses =
        input.statuses === undefined || input.statuses.length === 0
          ? null
          : new Set(input.statuses);
      const entries = yield* threads
        .listProjectThreads({
          projectId,
          includeSubagents: input.includeSubagents !== false,
          archived,
          settled: input.settled,
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const nowMs = yield* Clock.currentTimeMillis;
      const titleContains =
        input.titleContains === undefined ? undefined : foldSearchText(input.titleContains);
      const candidates = entries.filter(
        (thread) =>
          (titleContains === undefined || foldSearchText(thread.title).includes(titleContains)) &&
          (input.snoozed !== true ||
            (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)),
      );
      // Shells are the costly part, so build them only for the threads the page needs.
      const shellsOf = (wanted: ReadonlyArray<{ readonly id: ThreadId }>) =>
        wanted.length === 0
          ? Effect.succeed([])
          : threads
              .getShellSnapshot({
                location: archived ? "archive" : "active",
                threadIds: wanted.map(({ id }) => id),
              })
              .pipe(
                Effect.map((snapshot) => {
                  const shells = archived ? snapshot.archivedThreads : snapshot.threads;
                  const byId = new Map(shells.map((shell) => [shell.id, shell]));
                  return wanted.flatMap(({ id }) => byId.get(id) ?? []);
                }),
                Effect.mapError(threadManagementFailure),
              );
      const cursor = input.cursor ?? 0;
      const limit = input.limit ?? DEFAULT_LIST_LIMIT;
      let page: ReadonlyArray<OrchestrationV2ThreadShell>;
      let counted: ReadonlyArray<{ readonly id: ThreadId }>;
      // Every thread the filters keep, across pages.
      let matched: ReadonlyArray<{ readonly id: ThreadId }>;
      if (statuses === null && input.snoozed === undefined) {
        matched = candidates;
        counted = candidates.slice(cursor, cursor + limit);
        page = yield* shellsOf(counted);
      } else {
        const filtered = (yield* shellsOf(candidates)).filter(
          (thread) =>
            (statuses === null || statuses.has(threadStatus(thread))) &&
            (input.snoozed === undefined || isSnoozed(thread, nowMs) === input.snoozed),
        );
        matched = filtered;
        page = filtered.slice(cursor, cursor + limit);
        counted = page;
      }
      const { threadGroupsEnabled } = yield* settings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      const captains = yield* captainIds;
      const rows = page.map((shell) => ({
        ...(captains.has(shell.id) ? { captain: true as const } : {}),
        ...listItemFromShell(shell, {
          link: formatThreadLink({ environmentId, threadId: shell.id }),
          nowMs,
          threadGroups: threadGroupsEnabled,
        }),
      }));
      const total = matched.length;
      const envelope = {
        projectId: projectId ?? null,
        currentThreadId: matched.some((thread) => thread.id === actor.threadId)
          ? actor.threadId
          : null,
        total,
      };
      const kept = threadListRowsWithinBudget(envelope, rows);
      // A page cut short for size resumes at the first thread left out.
      const leftOut = page.at(kept);
      const resumeAt =
        leftOut === undefined
          ? cursor + limit
          : cursor + counted.findIndex(({ id }) => id === leftOut.id);
      return {
        ...envelope,
        threads: rows.slice(0, kept),
        nextCursor: resumeAt < total ? resumeAt : null,
      };
    }),

    "threads.read": Effect.fn("FleetService.threads.read")(function* (input) {
      const { threadId } = input;
      if (threadId === undefined) {
        return yield* failure(
          "target_required",
          "Pass threadId to read a thread on another environment.",
        );
      }
      const target = yield* threads
        .getThreadRecords(threadId, [
          "runs",
          "runtimeRequests",
          "contextTransfers",
          "providerTurns",
        ])
        .pipe(Effect.mapError(threadManagementFailure));
      if (target.thread.deletedAt !== null) {
        return yield* failure("thread_not_found", `Thread ${threadId} was not found.`);
      }
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      if (shell === null || shell.deletedAt !== null) {
        return yield* failure("thread_not_found", `Thread ${threadId} was not found.`);
      }
      const link = formatThreadLink({ environmentId, threadId: threadId });
      const { threadGroupsEnabled } = yield* settings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      return (yield* readThreadPage(threads, target, shell, input, link, {
        newestFirst: input.beforePosition !== undefined || input.afterPosition === undefined,
        threadGroups: threadGroupsEnabled,
      })).read;
    }),

    "threads.wait": Effect.fn("FleetService.threads.wait")(function* (input) {
      const target = yield* loadShell(input.threadId);
      const result = yield* threads
        .waitForThread({
          projectId: target.projectId,
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          timeoutMs: Math.min(50_000, Math.max(1, input.timeoutMs ?? 50_000)),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      return {
        threadId: input.threadId,
        runId: result.run?.id ?? null,
        status: result.run === null ? "idle" : runOutcome(result.run),
        timedOut: result.timedOut,
      };
    }),

    "threads.launch": Effect.fn("FleetService.threads.launch")(function* (input, actor) {
      // Home picks the id so its watch exists first; no caller may pick another kind of id.
      if (input.threadId !== undefined && !isHomeLaunchedThreadId(input.threadId)) {
        return yield* failure("invalid_request", "A launched thread id must be a Home launch id.");
      }
      if (input.job !== undefined && input.threadId === undefined) {
        return yield* failure("invalid_request", "Only a Home launch can name a job.");
      }
      if (
        input.scratch === true &&
        (input.projectId !== undefined || input.workspaceStrategy !== undefined)
      ) {
        return yield* failure(
          "invalid_request",
          "scratch:true picks its own project and folder; omit projectId and workspaceStrategy.",
        );
      }
      const projectId =
        input.scratch === true
          ? (yield* folders.ensureScratchProject.pipe(Effect.mapError(orchestrationError)))
              .projectId
          : input.projectId;
      if (projectId === undefined) {
        return yield* failure("invalid_request", "Pass projectId or scratch:true.");
      }
      yield* refuseHomeFolder(
        { projects, workspace },
        { projectId, workspaceStrategy: input.workspaceStrategy },
      );
      const current = yield* settings.getSettings.pipe(Effect.mapError(orchestrationError));
      const modelSelection = input.modelSelection ?? current.defaultModelSelection;
      if (modelSelection === null) {
        return yield* failure(
          "invalid_request",
          "Pass modelSelection; this environment has no default model.",
        );
      }
      const id =
        input.threadId === undefined
          ? yield* commandId(actor, "launch")
          : CommandId.make(`fleet:launch:${input.threadId}`);
      const messageId = MessageId.make(id);
      // A worktree without baseRef starts from the project's default branch, as other launches do.
      const workspaceStrategy = yield* launches
        .resolveClientWorkspaceStrategy({
          projectId,
          workspaceStrategy: input.workspaceStrategy ?? { type: "root" },
        })
        .pipe(Effect.mapError((error) => failure("invalid_request", error.message)));
      const result = yield* launches
        .launch({
          commandId: id,
          threadId: input.threadId ?? ThreadId.make(id),
          projectId,
          title: input.title,
          ...(input.job === undefined ? {} : { homeJob: input.job }),
          modelSelection,
          runtimeMode: input.runtimeMode ?? current.defaultRuntimeMode,
          interactionMode: input.interactionMode ?? "default",
          workspaceStrategy,
          ...(input.message === undefined
            ? {}
            : {
                initialMessage: {
                  messageId,
                  ...(isHere(actor) ? { senderThreadId: actor.threadId } : {}),
                  text: input.message,
                  attachments: [],
                },
              }),
          createdBy: "agent",
          creationSource: "mcp",
          ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
        })
        .pipe(Effect.mapError(orchestrationError));
      const thread = result.projection.thread;
      const run = result.projection.runs.find((candidate) => candidate.userMessageId === messageId);
      return {
        threadId: thread.id,
        link: formatThreadLink({ environmentId, threadId: thread.id }),
        projectId: thread.projectId,
        modelSelection: thread.modelSelection,
        runId: run?.id ?? null,
        status: run?.status ?? null,
      };
    }),

    "threads.send": Effect.fn("FleetService.threads.send")(function* (input, actor) {
      const shell = yield* loadShell(input.threadId);
      if ((yield* captainIds).has(input.threadId))
        return yield* failure(
          "invalid_request",
          "Use t3_captain for private coordination with a captain.",
        );
      if (input.replyToMessageId !== undefined) {
        const result = yield* threads
          .deliverCoordinationResult(
            {
              threadId: input.threadId,
              requestMessageId: input.replyToMessageId,
              replyMessageId: MessageId.make(yield* commandId(actor, "send", input)),
              text: input.message,
              ...(input.mode === "queue" ? { queue: true } : {}),
              ...(input.homeSignal === undefined ? { routine: true } : {}),
            },
            actor,
          )
          .pipe(Effect.mapError(commandFailure));
        if (reusedRequestIdConflicts(result, result.message.id, input.message))
          return yield* failure("invalid_request", reusedRequestIdMessage(input.clientRequestId));
        if (result.delivery === "recorded")
          return {
            threadId: input.threadId,
            messageId: result.message.id,
            delivery: result.delivery,
          };
        return {
          threadId: input.threadId,
          messageId: result.message.id,
          runId: result.run.id,
          status: result.run.status,
          delivery: result.delivery,
        };
      }
      // Ordinary Home sends are activity and never expect a reply.
      const requester =
        shell.lineage.relationshipToParent === "subagent" ||
        actor.threadId === input.threadId ||
        isHomeThreadId(input.threadId)
          ? undefined
          : actor;
      const id = yield* commandId(actor, "send", input);
      const messageId = MessageId.make(id);
      // This environment cannot reach a linked Home, so that Home follows its request's run from
      // its own side; only a request from here is recorded and answered from here.
      const local = isHere(actor);
      if (requester !== undefined && local) {
        yield* threads
          .registerCoordinationRequest({
            requesterThreadId: requester.threadId,
            responder: { environmentId, threadId: input.threadId },
            requestMessageId: messageId,
            ...(input.outputSchema === undefined ? {} : { awaited: true }),
          })
          .pipe(Effect.mapError(commandFailure));
      }
      const result = yield* threads
        .sendToThread({
          projectId: shell.projectId,
          commandId: id,
          threadId: input.threadId,
          ...(local ? { senderThreadId: actor.threadId } : { linkedSender: linkedSender(actor) }),
          ...(input.homeSignal === undefined
            ? {}
            : { homeSignal: { ...input.homeSignal, environmentId: actor.environmentId } }),
          ...(requester === undefined || !local
            ? {}
            : {
                coordination: {
                  kind: "request" as const,
                  requester: { environmentId, threadId: requester.threadId },
                },
              }),
          messageId,
          text: input.message,
          attachments: [],
          mode: input.mode ?? "auto",
          ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.mapError(commandFailure));
      if (reusedRequestIdConflicts(result, messageId, input.message)) {
        return yield* failure("invalid_request", reusedRequestIdMessage(input.clientRequestId));
      }
      if (result.delivery === "recorded")
        return { threadId: result.message.threadId, messageId, delivery: result.delivery };
      return {
        threadId: input.threadId,
        messageId,
        runId: result.run.id,
        status: result.run.status,
        delivery: result.delivery,
      };
    }),

    "threads.interrupt": Effect.fn("FleetService.threads.interrupt")(function* (input, actor) {
      const shell = yield* loadShell(input.threadId);
      if (input.stop) {
        return yield* stopThreadForAgent(threads, {
          commandId: yield* commandId(actor, "stop", input),
          threadId: input.threadId,
          reason: input.reason,
          stoppedBy: isHere(actor) ? { threadId: actor.threadId } : actor,
        }).pipe(Effect.mapError(commandFailure));
      }
      const result = yield* threads
        .interruptThread({
          projectId: shell.projectId,
          commandId: yield* commandId(actor, "interrupt", input),
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        })
        .pipe(Effect.mapError(commandFailure));
      if (result.type === "no_active_run") {
        return { threadId: input.threadId, runId: null, status: "no_active_run" as const };
      }
      return {
        threadId: input.threadId,
        runId: result.run.id,
        status:
          result.type === "already_terminal" ? result.run.status : ("interrupt_requested" as const),
      };
    }),

    "threads.organize": Effect.fn("FleetService.threads.organize")(function* (input, actor) {
      const threadId = yield* requireThreadId(input.threadId);
      yield* loadShell(threadId);
      const common = { commandId: yield* commandId(actor, "organize"), threadId };
      switch (input.action) {
        case "snooze":
          return yield* dispatch({
            ...common,
            type: "thread.snooze",
            snoozedUntil: input.snoozedUntil ?? INDEFINITE_SNOOZE_UNTIL,
          });
        case "unsnooze":
        case "unsettle":
          return yield* dispatch({ ...common, type: `thread.${input.action}`, reason: "user" });
        case "mark_unread":
          return yield* dispatch({ ...common, type: "thread.mark-unread" });
        default:
          return yield* dispatch({ ...common, type: `thread.${input.action}` });
      }
    }),

    "threads.rename": Effect.fn("FleetService.threads.rename")(function* (input, actor) {
      yield* loadShell(input.threadId);
      const id = yield* commandId(actor, "rename", input);
      const dispatched = yield* threads
        .dispatch({
          type: "thread.metadata.update",
          commandId: id,
          threadId: input.threadId,
          title: input.title,
        })
        .pipe(Effect.mapError(dispatchFailure));
      const updated = dispatched.storedEvents.find(
        (stored) => stored.event.type === "thread.metadata-updated",
      );
      if (updated === undefined || updated.event.type !== "thread.metadata-updated") {
        return yield* failure("orchestration_error", "The rename produced no thread state.");
      }
      return resultFromThread({
        action: "rename",
        commandId: id,
        sequence: dispatched.sequence,
        thread: updated.event.payload,
      });
    }),

    "requests.list": Effect.fn("FleetService.requests.list")(function* (input) {
      const threadId = yield* requireThreadId(input.threadId);
      const { runtimeRequests } = yield* loadRequests(threadId);
      const pending = runtimeRequests.filter((request) => request.status === "pending");
      return {
        requestIds: pending
          .filter((request) => request.kind === "user_input")
          .map((request) => request.id),
        approvalRequestIds: pending
          .filter((request) => isApprovalKind(request.kind))
          .map((request) => request.id),
      };
    }),

    "requests.read": Effect.fn("FleetService.requests.read")(function* (input) {
      const threadId = yield* requireThreadId(input.threadId);
      const { runtimeRequests, turnItems } = yield* loadRequests(threadId);
      const request = runtimeRequests.find(
        (candidate) => candidate.id === input.requestId && candidate.status === "pending",
      );
      const item = turnItems.find(
        (candidate) =>
          (candidate.type === "user_input_request" || candidate.type === "approval_request") &&
          candidate.requestId === input.requestId,
      );
      if (request === undefined || item === undefined) {
        return yield* failure("invalid_request", "The pending request was not found.");
      }
      if (item.type === "user_input_request") {
        return {
          requestId: input.requestId,
          kind: "question" as const,
          questions: item.questions,
        };
      }
      if (item.type !== "approval_request") {
        return yield* failure("invalid_request", "The pending request was not found.");
      }
      return {
        requestId: input.requestId,
        kind: "approval" as const,
        questions: [],
        approval: {
          requestKind: item.requestKind,
          prompt: item.prompt ?? null,
          appName: item.appName ?? null,
          options: item.options ?? [],
        },
      };
    }),

    "requests.respond": Effect.fn("FleetService.requests.respond")(function* (input, actor) {
      const threadId = yield* requireThreadId(input.threadId);
      const { runtimeRequests } = yield* loadRequests(threadId);
      const request = runtimeRequests.find(
        (candidate) => candidate.id === input.requestId && candidate.status === "pending",
      );
      if (request === undefined) {
        return yield* failure("invalid_request", "The pending request was not found.");
      }
      const isQuestion = request.kind === "user_input";
      // Tool calls and auth refreshes are answered by the runtime, never by a decision.
      if (!isQuestion && !isApprovalKind(request.kind)) {
        return yield* failure(
          "invalid_request",
          "This request does not take an answer or decision.",
        );
      }
      if (isQuestion ? input.answers === undefined : input.decision === undefined) {
        return yield* failure(
          "invalid_request",
          isQuestion ? "A question needs answers." : "An approval needs a decision.",
        );
      }
      yield* CaptainRouting.dispatchStarted;
      return yield* dispatch({
        type: "runtime-request.respond",
        commandId: yield* commandId(actor, "respond"),
        threadId,
        requestId: input.requestId,
        ...(isQuestion ? { answers: input.answers } : { decision: input.decision }),
      });
    }),
  };

  // Each handler takes its own operation's input; the request union keeps them paired.
  const run = (request: HomeFleetInvokeInput["request"], actor: FleetActor) =>
    (
      handlers[request.op] as (
        input: never,
        actor: FleetActor,
      ) => Effect.Effect<unknown, OrchestratorMcpFailure>
    )(request.input as never, actor);

  return FleetService.of({
    execute: Effect.fn("FleetService.execute")(({ actor, request }) =>
      Effect.annotateCurrentSpan("fleet.op", request.op).pipe(Effect.andThen(run(request, actor))),
    ),
  });
});

/** Approvals are the provider permission kinds; questions and tool calls are not. */
/** Approval requests take a decision; other provider requests do not. */
const isApprovalKind = Schema.is(ProviderRequestKind);

export const layer = Layer.effect(FleetService, make);
