import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CaptainConsultInput, CaptainConsultResult } from "@t3tools/contracts/home";
import * as CaptainService from "../../../home/CaptainService.ts";
import { HomeWatch } from "@t3tools/contracts/homeSettings";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { homeRoutingDependencies } from "../../homeRouting.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    ...homeRoutingDependencies,
  ],
};

const CaptainTool = Tool.make("t3_captain", {
  ...shared,
  dependencies: [...shared.dependencies, CaptainService.CaptainService],
  description:
    "Home: {} lists captains. For visible work send task, stable clientRequestId, role technical or coordinator (needs projectId), optional environmentId. Private advice only: message and clientRequestId with role or threadId. Captains ask Home with message and clientRequestId (linked: add homeEnvironmentId and homeThreadId). Never forward private chat to public threads.",
  parameters: CaptainConsultInput,
  success: CaptainConsultResult,
});

const AnswerTool = Tool.make("t3_captain_answer", {
  ...shared,
  dependencies: [...shared.dependencies, CaptainService.CaptainService],
  description: "Linked captain consultation for the current Home.",
  parameters: CaptainService.LinkedConsultation,
  success: CaptainService.PrivateAnswer,
}).annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

const EnvironmentListTool = Tool.make("t3_environment_list", {
  ...shared,
  description: "List this server. Only Home sees linked servers and needs full access there.",
  success: Schema.Struct({
    currentEnvironmentId: EnvironmentId,
    environments: Schema.Array(
      Schema.Struct({
        environmentId: EnvironmentId,
        label: Schema.String,
        connected: Schema.Boolean,
        current: Schema.Boolean,
      }),
    ),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ThreadWatchTool = Tool.make("t3_thread_watch", {
  ...shared,
  description:
    "Home only. Watch by threadId and optional environmentId. *_all spans hosts. Launch and watch_all report failures, questions and approvals. Only watch adds success. Settle or archive ends watches. Returns watches.",
  parameters: Schema.Struct({
    action: Schema.Literals(["watch", "unwatch", "watch_all", "unwatch_all"]),
    environmentId: Schema.optional(EnvironmentId),
    threadId: Schema.optional(ThreadId),
  }),
  success: Schema.Struct({ watchAll: Schema.Boolean, watches: Schema.Array(HomeWatch) }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const HomeToolkit = Toolkit.make(
  EnvironmentListTool,
  ThreadWatchTool,
  CaptainTool,
  AnswerTool,
);
