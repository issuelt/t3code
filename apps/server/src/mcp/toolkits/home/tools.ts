import { EnvironmentId, HomeWatch, OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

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
    "List the environments this thread can act in. Other threads see only their own. Home also sees every linked environment, and acts there as Home only through a full-access link. To reach an unlisted machine, call t3_environment_link with a hint from the user's words.",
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
    "Home only. Choose which threads wake Home. watch/unwatch one thread (threadId, optional environmentId), or watch_all/unwatch_all for every thread in every environment. Only watch on a specific thread reports a clean completion. Launched threads and watch_all report failures, questions and approvals. A watch ends when its thread is settled or archived. Returns what Home now watches.",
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
