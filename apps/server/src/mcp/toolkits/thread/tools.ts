import {
  ScheduledTaskId,
  TrimmedNonEmptyString,
  RuntimeRequestId,
  ThreadId,
  NodeId,
  RunId,
  RunAttemptId,
  NonNegativeInt,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestrationV2ThreadForkSourcePoint,
  OrchestrationV2ContextTransfer,
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2RunStatus,
  ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpDelegationClaimsInput,
  OrchestratorMcpDelegationClaimsResult,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
  clampedPositiveInt,
} from "@t3tools/contracts/orchestratorMcp";
import { RuntimeMode, ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  FleetRequestReadResult,
  FleetRequestRespondInput,
  FleetRequestsListResult,
  FleetThreadOrganizeInput,
  FleetThreadSearchInput,
  FleetThreadSearchResult,
} from "@t3tools/contracts/home";
import { homeRoutingDependencies } from "../../homeRouting.ts";

const ThreadOrganizeTool = Tool.make("t3_thread_organize", {
  description:
    "Pin, snooze (omit snoozedUntil for forever), settle, archive or mark unread. Default here (settles/archives at successful turn end unless queued). Home across environments.",
  parameters: FleetThreadOrganizeInput,
  success: Schema.Union([
    OrchestrationV2DispatchCommandResult,
    Schema.Struct({ settlesWhenTurnEnds: Schema.Literal(true) }),
    Schema.Struct({ archivesWhenTurnEnds: Schema.Literal(true) }),
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
    ...homeRoutingDependencies,
  ],
})
  .annotate(Tool.Title, "Organize a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true);

const commandTool = {
  success: OrchestrationV2DispatchCommandResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
};
// Its own tool, so a machine with Labs → Thread groups off advertises nothing about groups.
const ThreadGroupTool = Tool.make("t3_thread_group", {
  ...commandTool,
  description:
    'Group across projects/machines by id. Reuse exact t3_thread_list group or new {id:UUID,name:topic,icon:{kind:"lucide",name,color}} (lucide.dev, unused color). Rename/restyle each member. Loose: allProjects, ungrouped only. Ungroup before switching.',
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    action: Schema.Literals(["group", "ungroup"]),
    group: Schema.optional(ThreadGroup),
  }),
})
  .annotate(Tool.Title, "Group a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileThreadGroupsOff);

const CaptainThreadTool = Tool.make("t3_captain_thread", {
  ...commandTool,
  description:
    "Take over a user thread or give back one you run. Use only when the user asks. `take_over`: move it under you with its history; no turn starts, and any active work keeps running and wakes you when it finishes. `give_back`: return it to the user; it keeps running and stops reporting to you.",
  parameters: Schema.Struct({
    threadId: ThreadId,
    action: Schema.Literals(["take_over", "give_back"]),
  }),
})
  .annotate(Tool.Title, "Take over a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.captainsOnly);

const queueEntry = Schema.Struct({
  queuedRunId: RunId,
  text: Schema.String,
  truncated: Schema.Boolean,
});
const QUEUE_READ_ACTIONS = ["list", "read"] as const;
const QueueTool = Tool.make("t3_queue", {
  ...commandTool,
  description:
    "Messages (default here). list in order (cursor,limit); read 16k chars; edit text; reorder beforeRunId (null last); promote_to_steer now. Only for requested skill interruption pass listed targetRunId + restartForSkillAttemptId.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      ...QUEUE_READ_ACTIONS,
      "edit",
      "cancel",
      "reorder",
      "promote_to_steer",
    ]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    queuedRunId: Schema.optional(RunId),
    text: Schema.optional(Schema.String.check(Schema.isMaxLength(100000))),
    beforeRunId: Schema.optional(Schema.NullOr(RunId)).annotateKey({ advertiseNull: true }),
    targetRunId: Schema.optional(RunId),
    restartForSkillAttemptId: Schema.optional(RunAttemptId),
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Union([
    Schema.Struct({
      items: Schema.Array(queueEntry),
      nextCursor: Schema.NullOr(NonNegativeInt),
      targetRunId: Schema.optional(RunId),
      restartForSkillAttemptId: Schema.optional(RunAttemptId),
    }),
    queueEntry,
    OrchestrationV2DispatchCommandResult,
    Schema.Struct({ delivery: Schema.Literal("steered") }),
  ]),
}).annotate(Tool.Destructive, true);

const PendingRequestTool = Tool.make("t3_pending_request", {
  ...commandTool,
  description:
    "Questions for this or another thread. list IDs, read by requestId, respond with answers. Only Home can list, read and decide approvals (decision), across environments.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "read", "respond"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    requestId: Schema.optional(RuntimeRequestId),
    answers: FleetRequestRespondInput.fields.answers,
    decision: FleetRequestRespondInput.fields.decision,
  }),
  success: Schema.Union([
    FleetRequestsListResult,
    FleetRequestReadResult,
    Schema.Struct({
      ...OrchestrationV2DispatchCommandResult.fields,
      /** For a linked caller: the run the answer started or queued, unless a running turn took it. */
      started: Schema.optional(
        Schema.Struct({
          runId: RunId,
          status: OrchestrationV2RunStatus,
          message: Schema.String,
        }),
      ),
      /** The follow-up task recorded here for that run. */
      taskId: Schema.optional(NodeId),
    }),
  ]),
  dependencies: [
    ...commandTool.dependencies,
    ...homeRoutingDependencies,
    RemoteDelegation.RemoteDelegation,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const threadConfiguration = Schema.Struct({
  threadId: ThreadId,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
const ThreadConfigureTool = Tool.make("t3_thread_configure", {
  ...commandTool,
  description:
    "Read thread provider, model and modes. Set modelSelection from orchestrator_capabilities, keeping permissions.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
  }),
  success: Schema.Union([threadConfiguration, OrchestrationV2DispatchCommandResult]),
  dependencies: [...commandTool.dependencies, ProviderRegistry.ProviderRegistry],
}).annotate(Tool.Destructive, true);

const ThreadTransferTool = Tool.make("t3_thread_transfer", {
  ...commandTool,
  description:
    "fork sourcePoint (latest stable by default) into idle copy; merge_back into related project targetThreadId. status lists transfers.",
  parameters: Schema.Struct({
    action: Schema.Literals(["fork", "merge_back", "status"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    sourcePoint: Schema.optional(OrchestrationV2ThreadForkSourcePoint),
    targetThreadId: Schema.optional(ThreadId),
    title: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Union([
    Schema.Struct({ sequence: NonNegativeInt, targetThreadId: ThreadId }),
    Schema.Struct({
      transfers: Schema.Array(
        Schema.Struct({
          id: OrchestrationV2ContextTransfer.fields.id,
          sourceThreadId: OrchestrationV2ContextTransfer.fields.sourceThreadId,
          targetThreadId: OrchestrationV2ContextTransfer.fields.targetThreadId,
          status: OrchestrationV2ContextTransfer.fields.status,
        }),
      ),
    }),
  ]),
}).annotate(Tool.Destructive, true);

const ThreadSearchTool = Tool.make("t3_thread_search", {
  ...commandTool,
  description:
    "Search active non-subagent threads by title, branch, PR, project, then messages. `projectId` default: yours; all outside a thread. `limit`: 1-50. Not exhaustive.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...FleetThreadSearchInput.fields,
    allProjects: Schema.optional(Schema.Boolean),
  }),
  success: FleetThreadSearchResult,
  dependencies: [
    ...commandTool.dependencies,
    ThreadSearch.ThreadSearch,
    ...homeRoutingDependencies,
  ],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ScheduledTaskRunTool = Tool.make("run_scheduled_task_now", {
  ...commandTool,
  description:
    "Start a scheduled task now (full-access or default). Returns thread on start, else null.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    taskId: ScheduledTaskId,
  }),
  success: Schema.Struct({
    taskId: ScheduledTaskId,
    threadId: ScheduledTask.fields.threadId,
    link: Schema.optional(Schema.String),
    lastRunStatus: ScheduledTask.fields.lastRunStatus,
    lastRunQueued: ScheduledTask.fields.lastRunQueued,
    lastRunError: ScheduledTask.fields.lastRunError,
    runCount: NonNegativeInt,
    nextRunAt: ScheduledTask.fields.nextRunAt,
  }),
  dependencies: [...commandTool.dependencies, ScheduledTaskService.ScheduledTaskService],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const SubmitOutputTool = Tool.make("t3_submit_output", {
  ...commandTool,
  description:
    "Return this turn's result as data, when the message asked for one. `json`: JSON text matching the schema it gave. A rejection says what did not fit; fix it and call again.",
  // Stored on the run, which every client of the thread holds.
  parameters: Schema.Struct({ json: Schema.String.check(Schema.isMaxLength(200000)) }),
  success: Schema.Struct({ runId: RunId }),
})
  // It writes only the caller's own run, so a read-only or plan-mode agent can still answer.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ThreadDelegationClaimsTool = Tool.make("t3_thread_delegation_claims", {
  ...commandTool,
  description:
    "List the threads here that claim a parent in `parentEnvironmentId`, or release the claims in `release` so those threads stand on their own.",
  parameters: OrchestratorMcpDelegationClaimsInput,
  success: OrchestratorMcpDelegationClaimsResult,
  dependencies: [...commandTool.dependencies, RemoteDelegation.RemoteDelegation],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const ThreadToolkit = Toolkit.make(
  ScheduledTaskRunTool,
  ThreadSearchTool,
  ThreadConfigureTool,
  ThreadTransferTool,
  ThreadOrganizeTool,
  CaptainThreadTool,
  ThreadGroupTool,
  PendingRequestTool,
  QueueTool,
  SubmitOutputTool,
  ThreadDelegationClaimsTool,
);
