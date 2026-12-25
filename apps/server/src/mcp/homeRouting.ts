import {
  type FleetActor,
  type FleetInput,
  type FleetOperation,
  type FleetRequest,
  type FleetResult,
  isHomeThreadId,
} from "@t3tools/contracts/home";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as FleetService from "../home/FleetService.ts";
import * as HomeService from "../home/HomeService.ts";
import * as HomeWorkspace from "../home/HomeWorkspace.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { assertFullAccess, assertLiveCaller, readCaller } from "./threadAccess.ts";

/** Services a tool needs to declare when it routes Home calls. */
export const homeRoutingDependencies = [
  ThreadManagement.ThreadManagementService,
  HomeWorkspace.HomeWorkspace,
  HomeService.HomeService,
  FleetService.FleetService,
] as const;

/**
 * The Home a call acts for, read on every call: this environment's Home thread, or another
 * environment's current Home (`PeerForwarding` sends no other) over a full-access link, which
 * already runs as this environment's user.
 */
const homeCaller = Effect.fn("mcp.homeCaller")(function* (): Effect.fn.Return<
  FleetActor | undefined,
  never,
  McpInvocationContext.McpInvocationContext | HomeService.HomeService
> {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (!scope.capabilities.has("orchestration")) return undefined;
  if (scope.thread !== undefined) {
    const home = yield* HomeService.HomeService;
    const { threadId } = scope.thread;
    return (yield* home.isHome(threadId))
      ? { environmentId: scope.environmentId, threadId }
      : undefined;
  }
  const client = scope.client;
  const sender = client?.senderThread;
  return client?.linked === true &&
    client.access === "full-access" &&
    sender !== undefined &&
    sender.environmentId !== scope.environmentId &&
    isHomeThreadId(sender.threadId)
    ? sender
    : undefined;
});

/** Whether the call acts for Home, here or on a linked environment. */
export const callerIsHome = () => homeCaller().pipe(Effect.map((actor) => actor !== undefined));

/** Whether each operation changes state. A new operation must pick a side. */
const CHANGES_STATE = {
  capabilities: false,
  "projects.list": false,
  "projects.create": true,
  "projects.update": true,
  "projects.clone": true,
  "threads.search": false,
  "threads.list": false,
  "threads.read": false,
  "threads.wait": false,
  "requests.list": false,
  "requests.read": false,
  "threads.launch": true,
  "threads.send": true,
  "threads.interrupt": true,
  "threads.organize": true,
  "threads.rename": true,
  "requests.respond": true,
} satisfies Record<FleetOperation, boolean>;

/**
 * Reads the caller for a change Home makes. A change needs a live Home run in
 * full-access/default mode, or Home on a linked environment calling within those modes, so
 * switching Home to plan or a narrower runtime mode makes it read-only everywhere.
 */
export const readHomeChangeCaller = Effect.fn("mcp.readHomeChangeCaller")(function* () {
  const context = yield* readCaller();
  yield* assertLiveCaller(context);
  yield* assertFullAccess(context, "Home makes changes only in full-access/default mode.");
  return context;
});

/** Runs a fleet operation in this environment, with the user's reach, for Home. */
export const runAsHome = Effect.fn("mcp.runAsHome")(function* <Op extends FleetOperation>(
  op: Op,
  input: FleetInput<Op>,
) {
  if (CHANGES_STATE[op]) yield* readHomeChangeCaller();
  else yield* readCaller();
  // Checked again here, right before acting: Home may have been turned off or
  // started fresh while the tool did earlier work.
  const actor = yield* homeCaller();
  if (actor === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only Home can act with the user's reach.",
    });
  }
  const result = yield* (yield* FleetService.FleetService).execute({
    actor,
    // The pairing of op and input is what FleetInput<Op> guarantees.
    request: { op, input } as FleetRequest,
  });
  return result as FleetResult<Op>;
});

/**
 * Runs a tool call from Home with Home's reach over every project here. Returns None for any
 * other caller, which keeps its calling-project reach. Calls naming another environment never
 * get here: `McpToolAccess` sends them over its link, where that environment routes them.
 */
export const routeHome = Effect.fn("mcp.routeHome")(function* <Op extends FleetOperation>(
  op: Op,
  input: FleetInput<Op>,
) {
  if (!(yield* callerIsHome())) return Option.none<FleetResult<Op>>();
  return Option.some(yield* runAsHome(op, input));
});
