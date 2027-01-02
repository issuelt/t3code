/**
 * Home: one agent thread per server (the hub) that acts with the user's reach.
 * Calls targeting another environment go over that environment's peer link,
 * which answers Home's full-access link as Home. See docs/internals/home.md.
 */
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  RunId,
  IsoDateTime,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  clampedPositiveInt,
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpProviderCapability,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadListInput,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
} from "./orchestratorMcp.ts";
import {
  type OrchestrationV2ConversationMessage,
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2LinkOrigin,
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadLaunchInput,
  HomeJob,
  OrchestrationV2UserInputQuestion,
} from "./orchestrationV2.ts";
import { Project, ProjectCreatePayload, ProjectUpdatePayload } from "./project.ts";
import {
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
} from "./sourceControl.ts";
import { OrchestrationSearchThreadsInput, OrchestrationThreadSearchMatch } from "./threadSearch.ts";
import { ThreadMetadataMcpUpdateResult } from "./threadMetadataMcp.ts";
import {
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderInteractionMode,
  ProviderRequestKind,
  ProviderUserInputAnswers,
  RuntimeMode,
} from "./providerPolicy.ts";

/** Why Home watches a thread. Threads Home launched also stop notifying the user. */
// Kept apart so settings.ts can read Home's state without importing the MCP contracts.
export { HomeSettings, HomeWatch, HomeWatchReason } from "./homeSettings.ts";

/**
 * Every Home thread's id starts with this, the current one and any a fresh
 * start left behind, so any client can label a message Home sent without
 * knowing which environment it came from.
 */
export const HOME_THREAD_ID_PREFIX = "home:";

/** Home and its private advisors have their own lifecycle outside Labs Captains. */
export const isPrivateHomeThreadId = (id: string) =>
  isHomeThreadId(id) || id.startsWith("captain:");

export const isHomeThreadId = (threadId: string): boolean =>
  threadId.startsWith(HOME_THREAD_ID_PREFIX);

/**
 * Every thread Home launches has an id that starts with this, chosen before the
 * thread exists. Clients use it to leave those threads to Home instead of
 * notifying the user, with no race against Home's watch settings.
 */
export const HOME_LAUNCHED_THREAD_ID_PREFIX = "home-launched:";

export const isHomeLaunchedThreadId = (threadId: string): boolean =>
  threadId.startsWith(HOME_LAUNCHED_THREAD_ID_PREFIX);

/** Watch reports T3 Code sends into Home's thread have message ids that start with this. */
export const HOME_REPORT_MESSAGE_ID_PREFIX = "home-report:";

/** Context handoffs created by a routine Home session rollover start with this prefix. */
const HOME_ROLL_CONTEXT_HANDOFF_PREFIX = "context-handoff:home-roll:";

export const isHomeRollContextHandoffId = (contextHandoffId: string): boolean =>
  contextHandoffId.startsWith(HOME_ROLL_CONTEXT_HANDOFF_PREFIX);

/**
 * A message an agent or T3 Code sent into Home: a report, never the user's words. It is
 * delivered into Home's turn and is never a queued composer message. Idle compaction is
 * T3 Code's own maintenance turn and a scheduled prompt is the task's, so neither is a report.
 */
export const isHomeDeliveredMessage = (
  threadId: string,
  message: {
    readonly createdBy: string;
    readonly idleCompaction?: unknown;
    readonly scheduledTaskId?: unknown;
  },
): boolean =>
  isHomeThreadId(threadId) &&
  message.createdBy !== "user" &&
  message.idleCompaction === undefined &&
  message.scheduledTaskId === undefined;

/**
 * Durable agent provenance, including coordination results created by the server. A
 * provider-written user message is the prompt a native subagent ran, so it stays a prompt.
 */
export const isAgentDeliveredMessage = (
  threadId: string,
  message: {
    readonly createdBy?: string | undefined;
    readonly creationSource?: string | undefined;
    readonly senderThreadId?: string | undefined;
    readonly coordination?: OrchestrationV2ConversationMessage["coordination"] | undefined;
    readonly idleCompaction?: unknown;
    readonly scheduledTaskId?: unknown;
    readonly context?: { readonly guest?: unknown } | undefined;
  },
): boolean =>
  message.idleCompaction === undefined &&
  message.scheduledTaskId === undefined &&
  message.context?.guest === undefined &&
  message.creationSource !== "provider" &&
  (message.senderThreadId !== undefined ||
    message.coordination !== undefined ||
    (message.createdBy === "agent" && message.creationSource === "mcp") ||
    (isHomeThreadId(threadId) && message.createdBy !== undefined && message.createdBy !== "user"));

export const HomeEnableInput = Schema.Union([
  // A claim never carries a launch model, so even a legacy server must reject it.
  Schema.Struct({ claimThreadId: ThreadId }),
  Schema.Struct({ modelSelection: ModelSelection }),
]);
export type HomeEnableInput = typeof HomeEnableInput.Type;

export const HomeStartFreshInput = Schema.Struct({
  /** When set, refuse the fresh start if another client already replaced this Home thread. */
  expectedThreadId: Schema.optional(ThreadId),
});
export type HomeStartFreshInput = typeof HomeStartFreshInput.Type;

export const HomeDisableInput = Schema.Struct({
  /** When set, refuse disabling if another client already replaced this Home thread. */
  expectedThreadId: Schema.optional(ThreadId),
});
export type HomeDisableInput = typeof HomeDisableInput.Type;

export const HomeThreadResult = Schema.Struct({ threadId: ThreadId });
export type HomeThreadResult = typeof HomeThreadResult.Type;

export class HomeUnavailableError extends Schema.TaggedError<HomeUnavailableError>()(
  "HomeUnavailableError",
  {
    message: Schema.String,
    deletedCoordinator: Schema.optionalKey(ThreadId),
    offlineConfirmation: Schema.optionalKey(Schema.NonEmptyString),
  },
) {}

// Fleet operations: what Home can do in any environment.

/**
 * The Home thread that asked, recorded as the sender of messages it causes. Home on a linked
 * environment arrives with the title its link sends, so what it sends here can name it.
 */
export const FleetActor = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.optional(Schema.String),
});
export type FleetActor = typeof FleetActor.Type;

const environmentIdField = OrchestratorMcpEnvironmentTarget;

export const FleetProjectListInput = Schema.Struct({
  environmentId: environmentIdField,
  cursor: Schema.optional(NonNegativeInt),
  limit: Schema.optional(clampedPositiveInt(100)),
});
export type FleetProjectListInput = typeof FleetProjectListInput.Type;

export const FleetProjectListResult = Schema.Struct({
  projects: Schema.Array(Project),
  nextCursor: Schema.NullOr(NonNegativeInt),
});
export type FleetProjectListResult = typeof FleetProjectListResult.Type;

export const FleetThreadLaunchInput = Schema.Struct({
  environmentId: environmentIdField,
  /** Chosen by the hub, so Home's watch on the thread exists before the thread does. */
  threadId: Schema.optional(ThreadId),
  projectId: Schema.optional(ProjectId),
  scratch: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Launch without a project, in its own folder under the environment's Scratch project. Not with projectId or workspaceStrategy.",
    }),
  ),
  title: TrimmedNonEmptyString,
  /** Set once on the new thread; only with a Home launch `threadId`. */
  job: Schema.optional(HomeJob),
  modelSelection: Schema.optional(ModelSelection),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  workspaceStrategy: Schema.optional(
    OrchestrationV2ThreadLaunchInput.fields.workspaceStrategy.annotate({
      description:
        "Choose where this thread runs before starting its agent: worktree creates and binds a new checkout from baseRef; existing_worktree binds worktreePath; root uses the project checkout. Omitted means root, not the caller's worktree. For a PR stack use the parent branch as baseRef and startFromOrigin:false. Uncommitted changes are not copied.",
    }),
  ),
  message: Schema.optional(
    Schema.String.check(Schema.isMaxLength(120000)).annotate({
      description:
        "First task prompt, delivered after workspace preparation. Omit message and attachments to create an idle thread.",
    }),
  ),
  /** The link a Home on a linked environment launched it through, as every linked launch carries. */
  linkOrigin: Schema.optional(OrchestrationV2LinkOrigin),
});
export type FleetThreadLaunchInput = typeof FleetThreadLaunchInput.Type;

export const FleetThreadLaunchResult = Schema.Struct({
  threadId: ThreadId,
  /** Paste this whenever you mention the thread, so the user can click to open it. */
  link: Schema.String,
  projectId: ProjectId,
  modelSelection: ModelSelection,
  runId: Schema.NullOr(RunId),
  status: Schema.NullOr(OrchestrationV2RunStatus),
});
export type FleetThreadLaunchResult = typeof FleetThreadLaunchResult.Type;

export const FleetThreadOrganizeAction = Schema.Literals([
  "pin",
  "unpin",
  "snooze",
  "unsnooze",
  "settle",
  "unsettle",
  "archive",
  "unarchive",
  "mark_unread",
]);
export type FleetThreadOrganizeAction = typeof FleetThreadOrganizeAction.Type;

export const FleetThreadOrganizeInput = Schema.Struct({
  environmentId: environmentIdField,
  threadId: Schema.optional(ThreadId),
  action: FleetThreadOrganizeAction,
  snoozedUntil: Schema.optional(IsoDateTime),
});
export type FleetThreadOrganizeInput = typeof FleetThreadOrganizeInput.Type;

export const FleetThreadRenameInput = Schema.Struct({
  environmentId: environmentIdField,
  threadId: ThreadId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type FleetThreadRenameInput = typeof FleetThreadRenameInput.Type;

export const FleetRequestsListInput = Schema.Struct({
  environmentId: environmentIdField,
  threadId: Schema.optional(ThreadId),
});
export type FleetRequestsListInput = typeof FleetRequestsListInput.Type;

export const FleetPendingRequestKind = Schema.Literals(["question", "approval"]);
export type FleetPendingRequestKind = typeof FleetPendingRequestKind.Type;

export const FleetRequestsListResult = Schema.Struct({
  /** Pending user questions. */
  requestIds: Schema.Array(RuntimeRequestId),
  /** Pending approvals. Only Home sees these. */
  approvalRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
});
export type FleetRequestsListResult = typeof FleetRequestsListResult.Type;

export const FleetRequestTarget = Schema.Struct({
  environmentId: environmentIdField,
  threadId: Schema.optional(ThreadId),
  requestId: RuntimeRequestId,
});
export type FleetRequestTarget = typeof FleetRequestTarget.Type;

export const FleetRequestReadResult = Schema.Struct({
  requestId: RuntimeRequestId,
  kind: Schema.optional(FleetPendingRequestKind),
  /** The questions of a user-input request; empty for an approval. */
  questions: Schema.Array(OrchestrationV2UserInputQuestion),
  /** What an approval asks to do. */
  approval: Schema.optional(
    Schema.Struct({
      requestKind: ProviderRequestKind,
      prompt: Schema.NullOr(Schema.String),
      appName: Schema.NullOr(Schema.String),
      options: Schema.Array(ProviderApprovalOption),
    }),
  ),
});
export type FleetRequestReadResult = typeof FleetRequestReadResult.Type;

export const FleetRequestRespondInput = Schema.Struct({
  ...FleetRequestTarget.fields,
  answers: Schema.optional(ProviderUserInputAnswers),
  decision: Schema.optional(
    ProviderApprovalDecision.annotate({
      description: "Home only: the decision for a pending approval.",
    }),
  ),
});
export type FleetRequestRespondInput = typeof FleetRequestRespondInput.Type;

/** The providers another environment offers, for picking a model there. */
export const FleetCapabilitiesResult = Schema.Struct({
  providers: Schema.Array(OrchestratorMcpProviderCapability),
});
export type FleetCapabilitiesResult = typeof FleetCapabilitiesResult.Type;

/** A project registration Home asks for; without `workspaceRoot`, a new repo from `title`. */
export const FleetProjectCreateInput = Schema.Struct({
  ...ProjectCreatePayload.fields,
  workspaceRoot: Schema.optional(ProjectCreatePayload.fields.workspaceRoot),
});
export type FleetProjectCreateInput = typeof FleetProjectCreateInput.Type;

export const FleetProjectCreateResult = Schema.Struct({
  ...Project.fields,
  commitError: Schema.optional(Schema.String),
});
export type FleetProjectCreateResult = typeof FleetProjectCreateResult.Type;

export const FleetProjectUpdateInput = Schema.Struct({
  projectId: ProjectId,
  ...ProjectUpdatePayload.fields,
});
export type FleetProjectUpdateInput = typeof FleetProjectUpdateInput.Type;

export const FleetThreadSearchInput = Schema.Struct({
  ...OrchestrationSearchThreadsInput.fields,
  projectId: Schema.optional(ProjectId),
});
export type FleetThreadSearchInput = typeof FleetThreadSearchInput.Type;

export const FleetThreadSearchResult = Schema.Struct({
  next: Schema.optional(Schema.String),
  currentThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  matches: Schema.Array(
    Schema.Struct({
      threadId: OrchestrationThreadSearchMatch.fields.threadId,
      projectId: OrchestrationThreadSearchMatch.fields.projectId,
      title: Schema.String,
      link: Schema.optional(Schema.String),
      source: Schema.Literals(["title", "user", "assistant"]),
      snippet: Schema.optional(OrchestrationThreadSearchMatch.fields.snippet),
      messageCreatedAt: Schema.optional(OrchestrationThreadSearchMatch.fields.messageCreatedAt),
      missingWords: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
});
export type FleetThreadSearchResult = typeof FleetThreadSearchResult.Type;

const operation = <const Op extends string, S extends Schema.Top>(op: Op, input: S) =>
  Schema.Struct({ op: Schema.Literal(op), input });

/** One operation Home runs in its own environment, or one Home on a linked environment runs here. */
export const FleetRequest = Schema.Union([
  operation(
    "capabilities",
    Schema.Struct({
      ...OrchestratorMcpCapabilitiesInput.fields,
      environmentId: environmentIdField,
    }),
  ),
  operation("projects.list", FleetProjectListInput),
  operation("projects.create", FleetProjectCreateInput),
  operation("projects.update", FleetProjectUpdateInput),
  operation("projects.clone", SourceControlCloneRepositoryInput),
  operation("threads.search", FleetThreadSearchInput),
  operation("threads.list", OrchestratorMcpThreadListInput),
  operation("threads.read", OrchestratorMcpThreadReadInput),
  operation("threads.wait", OrchestratorMcpThreadWaitInput),
  operation("threads.launch", FleetThreadLaunchInput),
  operation("threads.send", OrchestratorMcpThreadSendInput),
  operation("threads.interrupt", OrchestratorMcpThreadInterruptInput),
  operation("threads.organize", FleetThreadOrganizeInput),
  operation("threads.rename", FleetThreadRenameInput),
  operation("requests.list", FleetRequestsListInput),
  operation("requests.read", FleetRequestTarget),
  operation("requests.respond", FleetRequestRespondInput),
]);
export type FleetRequest = typeof FleetRequest.Type;
export type FleetOperation = FleetRequest["op"];

/** The result schema of each operation. */
const FleetResults = {
  capabilities: FleetCapabilitiesResult,
  "projects.list": FleetProjectListResult,
  "projects.create": FleetProjectCreateResult,
  "projects.update": Project,
  "projects.clone": SourceControlCloneRepositoryResult,
  "threads.search": FleetThreadSearchResult,
  "threads.list": OrchestratorMcpThreadListResult,
  "threads.read": OrchestratorMcpThreadReadResult,
  "threads.wait": OrchestratorMcpThreadWaitResult,
  "threads.launch": FleetThreadLaunchResult,
  "threads.send": OrchestratorMcpThreadSendResult,
  "threads.interrupt": OrchestratorMcpThreadInterruptResult,
  "threads.organize": OrchestrationV2DispatchCommandResult,
  "threads.rename": ThreadMetadataMcpUpdateResult,
  "requests.list": FleetRequestsListResult,
  "requests.read": FleetRequestReadResult,
  "requests.respond": OrchestrationV2DispatchCommandResult,
} satisfies Record<FleetOperation, Schema.Top>;
export type FleetResult<Op extends FleetOperation> = (typeof FleetResults)[Op]["Type"];
export type FleetInput<Op extends FleetOperation> = Extract<FleetRequest, { op: Op }>["input"];

/** One fleet operation, run in process by the environment it targets. */
export const HomeFleetInvokeInput = Schema.Struct({ actor: FleetActor, request: FleetRequest });
export type HomeFleetInvokeInput = typeof HomeFleetInvokeInput.Type;

export const HomeActivityInput = Schema.Struct({
  threadId: ThreadId,
  action: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("review"), id: NonNegativeInt }),
    Schema.Struct({
      kind: Schema.Literals(["list", "catchUp"]),
      before: Schema.optional(NonNegativeInt),
    }),
    Schema.Struct({ kind: Schema.Literal("detail"), id: NonNegativeInt }),
    Schema.Struct({ kind: Schema.Literal("clear") }),
  ]),
});
export type HomeActivityInput = typeof HomeActivityInput.Type;
export const HomeActivityResult = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: NonNegativeInt,
      threadId: Schema.NullOr(ThreadId),
      environmentId: Schema.NullOr(EnvironmentId),
      title: Schema.NullOr(Schema.String),
      kind: Schema.String,
      time: Schema.String,
      status: Schema.Literals(["saved", "pending", "sent"]),
      evidence: Schema.optional(Schema.NullOr(Schema.String)),
      text: Schema.NullOr(Schema.String),
    }),
  ),
  next: Schema.NullOr(NonNegativeInt),
});
export type HomeActivityResult = typeof HomeActivityResult.Type;

const captainStyle = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export const CaptainProfile = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  job: TrimmedNonEmptyString.check(Schema.isMaxLength(4000)),
  shape: captainStyle,
  color: captainStyle,
  face: captainStyle,
});
export type CaptainProfile = typeof CaptainProfile.Type;
export const Captain = Schema.Struct({
  ...CaptainProfile.fields,
  projectId: Schema.optionalKey(ProjectId),
  role: Schema.optionalKey(Schema.Literals(["specialist", "technical", "coordinator"])),
  pinned: Schema.optionalKey(Schema.Boolean),
  threadId: ThreadId,
  environmentId: EnvironmentId,
  privateAttention: Schema.optionalKey(Schema.Boolean),
  // .245 privateAttention also covered internal consultation failures.
  privateDecision: Schema.optionalKey(Schema.Boolean),
  status: Schema.Literals(["idle", "working", "attention", "unavailable"]),
});
export type Captain = typeof Captain.Type;
const CaptainHomeScope = Schema.Struct({
  homeEnvironmentId: Schema.optional(EnvironmentId),
  homeThreadId: Schema.optional(ThreadId),
});
const pairedHome = Schema.makeFilter(
  ({ homeEnvironmentId, homeThreadId }: typeof CaptainHomeScope.Type) =>
    (homeEnvironmentId === undefined) === (homeThreadId === undefined)
      ? true
      : "Supply homeEnvironmentId and homeThreadId together.",
);
export const CaptainListInput = CaptainHomeScope.check(pairedHome);
export type CaptainListInput = typeof CaptainListInput.Type;
const CaptainRoster = Schema.Struct({ captains: Schema.Array(Captain) });
export const CaptainListResult = Schema.Struct({
  ...CaptainRoster.fields,
  home: Schema.optionalKey(Schema.NullOr(Captain)),
});
export type CaptainListResult = typeof CaptainListResult.Type;
const CaptainRole = Schema.Literals(["technical", "coordinator"]);
export const CaptainEnsureResult = Schema.Struct({
  ...Captain.fields,
  replacesThreadId: Schema.optionalKey(ThreadId),
});
export type CaptainEnsureResult = typeof CaptainEnsureResult.Type;
export const CaptainEnsureInput = Schema.Struct({
  replaceDeleted: Schema.optionalKey(Schema.Literal(true)),
  optIn: Schema.optionalKey(Schema.Literal(true)),
  expectedThreadId: Schema.optionalKey(ThreadId),
  role: CaptainRole,
  projectId: Schema.optional(ProjectId),
});
export type CaptainEnsureInput = typeof CaptainEnsureInput.Type;
export const CaptainSetInput = Schema.Struct({
  threadId: ThreadId,
  captain: Schema.NullOr(CaptainProfile),
  pinned: Schema.optionalKey(Schema.Boolean),
  homeAppearance: Schema.optionalKey(Schema.Literal(true)),
});
export type CaptainSetInput = typeof CaptainSetInput.Type;

export const CaptainActivityInput = Schema.Struct({
  ...CaptainHomeScope.fields,
  threadId: ThreadId,
  before: Schema.optional(NonNegativeInt),
}).check(pairedHome);
export type CaptainActivityInput = typeof CaptainActivityInput.Type;
export const CaptainActivityItem = Schema.Struct({
  id: NonNegativeInt,
  homeEnvironmentId: EnvironmentId,
  homeThreadId: ThreadId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  sender: Schema.Literals(["home", "captain"]),
  kind: Schema.Literals(["private", "decision", "blocker", "result"]),
  text: Schema.String,
  time: IsoDateTime,
});
export type CaptainActivityItem = typeof CaptainActivityItem.Type;
export const CaptainActivityResult = Schema.Struct({
  items: Schema.Array(CaptainActivityItem),
  next: Schema.NullOr(NonNegativeInt),
});
export type CaptainActivityResult = typeof CaptainActivityResult.Type;

export const CaptainConsultInput = Schema.Struct({
  role: Schema.optional(CaptainRole),
  projectId: Schema.optional(ProjectId),
  task: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(12000))),
  ...CaptainHomeScope.fields,
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: Schema.optional(ThreadId),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  message: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(12000))),
});
export type CaptainConsultInput = typeof CaptainConsultInput.Type;
export const CaptainConsultResult = Schema.Union([
  CaptainRoster,
  Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
    projectId: ProjectId,
    runId: RunId,
    name: CaptainProfile.fields.name,
    delivery: Schema.Literals(["started", "queued"]),
    link: Schema.String,
  }),
  Schema.Struct({
    reply: CaptainActivityItem,
  }),
]);
export type CaptainConsultResult = typeof CaptainConsultResult.Type;
