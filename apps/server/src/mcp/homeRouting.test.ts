import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HomeFleetInvokeInput } from "@t3tools/contracts/home";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as FleetService from "../home/FleetService.ts";
import * as HomeService from "../home/HomeService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { routeHome } from "./homeRouting.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const hub = EnvironmentId.make("hub");
const studio = EnvironmentId.make("studio");
const callerId = ThreadId.make("caller");
const homeId = ThreadId.make("home:1");
const target = ThreadId.make("target");
const result = { requestIds: [] };

const liveCaller = {
  id: callerId,
  deletedAt: null,
  archivedAt: null,
  activeRunId: "run",
  providerInstanceId: ProviderInstanceId.make("codex"),
  runtimeMode: "full-access",
  interactionMode: "default",
};

const threadScope: McpInvocationContext.McpInvocationScope = {
  environmentId: studio,
  requestNamespace: "session",
  thread: {
    threadId: callerId,
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration" as const]),
};

/** A call from another environment's Home over a link, as `/mcp` reads it. */
const linkScope = (
  client: Partial<NonNullable<McpInvocationContext.McpInvocationScope["client"]>> = {},
): McpInvocationContext.McpInvocationScope => ({
  ...threadScope,
  thread: undefined,
  client: {
    sessionId: "link",
    label: "Desktop",
    access: "full-access",
    linked: true,
    senderThread: { environmentId: hub, threadId: homeId, title: "Home" },
    ...client,
  },
});

const setup = (
  scope: McpInvocationContext.McpInvocationScope,
  options: { readonly isHome?: boolean; readonly caller?: Partial<typeof liveCaller> } = {},
) => {
  const ran: Array<HomeFleetInvokeInput> = [];
  const layer = Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () =>
        Effect.succeed({
          ...liveCaller,
          ...options.caller,
        } as unknown as OrchestrationV2ThreadShell),
    }),
    Layer.mock(HomeService.HomeService)({ isHome: () => Effect.succeed(options.isHome === true) }),
    Layer.mock(FleetService.FleetService)({
      execute: (input) => {
        ran.push(input);
        return Effect.succeed(result);
      },
    }),
  );
  return { layer, ran };
};

it.effect("leaves other threads to their own calling-project reach", () => {
  const { layer, ran } = setup(threadScope);
  return Effect.gen(function* () {
    expect(Option.isNone(yield* routeHome("requests.list", { threadId: target }))).toBe(true);
    expect(ran).toHaveLength(0);
  }).pipe(Effect.provide(layer));
});

it.effect("runs Home's calls here with its own thread as the actor", () => {
  const { layer, ran } = setup(threadScope, { isHome: true });
  return Effect.gen(function* () {
    yield* routeHome("requests.list", { threadId: target });
    expect(ran).toEqual([
      {
        actor: { environmentId: studio, threadId: callerId },
        request: { op: "requests.list", input: { threadId: target } },
      },
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect("lets Home read but not change anything outside full-access/default mode", () => {
  const { layer, ran } = setup(threadScope, { isHome: true, caller: { interactionMode: "plan" } });
  return Effect.gen(function* () {
    yield* routeHome("requests.list", { threadId: target });
    const error = yield* routeHome("threads.send", { threadId: target, message: "Ship it." }).pipe(
      Effect.flip,
    );
    expect(error.code).toBe("capability_denied");
    expect(ran).toHaveLength(1);
  }).pipe(Effect.provide(layer));
});

it.effect("answers another environment's Home over a full-access link as Home", () => {
  const { layer, ran } = setup(linkScope());
  return Effect.gen(function* () {
    yield* routeHome("threads.send", { threadId: target, message: "Check the pin" });
    expect(ran).toEqual([
      {
        actor: { environmentId: hub, threadId: homeId, title: "Home" },
        request: { op: "threads.send", input: { threadId: target, message: "Check the pin" } },
      },
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect("keeps a linked Home that calls in plan mode read-only", () => {
  const { layer, ran } = setup(
    linkScope({ narrowedTo: { runtimeMode: "full-access", interactionMode: "plan" } }),
  );
  return Effect.gen(function* () {
    yield* routeHome("requests.list", { threadId: target });
    const error = yield* routeHome("threads.send", { threadId: target, message: "Ship it." }).pipe(
      Effect.flip,
    );
    expect(error.code).toBe("capability_denied");
    expect(ran).toHaveLength(1);
  }).pipe(Effect.provide(layer));
});

it.effect("gives no Home reach to a narrower link or another thread there", () => {
  return Effect.gen(function* () {
    for (const scope of [
      linkScope({ access: "auto-accept-edits" }),
      linkScope({ senderThread: { environmentId: hub, threadId: callerId, title: "Worker" } }),
      linkScope({ senderThread: undefined }),
      linkScope({ linked: false }),
    ]) {
      const { layer, ran } = setup(scope);
      const routed = yield* routeHome("requests.list", { threadId: target }).pipe(
        Effect.provide(layer),
      );
      expect(Option.isNone(routed)).toBe(true);
      expect(ran).toHaveLength(0);
    }
  });
});
