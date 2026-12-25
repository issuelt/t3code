import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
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

const EnvironmentListTool = Tool.make("t3_environment_list", {
  ...shared,
  description:
    "List accessible environments (normally just yours). Only Home sees linked ones and needs full access to act as Home there.",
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
    "Home only. watch/unwatch by threadId and optional environmentId. watch_all/unwatch_all covers all environments. Only explicit watches report success. Launched threads and watch_all report failures, questions, approvals. Watches end on settle or archive. Returns current watches.",
  parameters: Schema.Struct({
    action: Schema.Literals(["watch", "unwatch", "watch_all", "unwatch_all"]),
    environmentId: Schema.optional(EnvironmentId),
    threadId: Schema.optional(ThreadId),
  }),
  success: Schema.Struct({ watchAll: Schema.Boolean, watches: Schema.Array(HomeWatch) }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const HomeToolkit = Toolkit.make(EnvironmentListTool, ThreadWatchTool);
