import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const homeThreadId = ThreadId.make("home:wake");

const idleAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("These tests do not run provider sessions."),
};

const layer = ProviderReplayHarness.layerWithRegistry(
  { name: "home-wake-continuation" },
  ProviderAdapterRegistry.layerSingle(idleAdapter),
  { runEffectWorker: false },
);

describe("ProviderContinuationService on Home", () => {
  it.effect("records Home's own background-task wake as a run", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:home"),
        threadId: homeThreadId,
        projectId: ProjectId.make("project:home"),
        title: "Home",
        modelSelection: { instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const dispatched = yield* Deferred.make<boolean>();
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      yield* requests.offer({
        threadId: homeThreadId,
        providerThreadId: ProviderThreadId.make("provider-thread:home"),
        driver,
        detail: null,
        dispatchIfCurrent: (dispatch) =>
          dispatch.pipe(
            Effect.asSome,
            Effect.onExit((exit) => Deferred.succeed(dispatched, Exit.isSuccess(exit))),
          ),
      });
      assert.isTrue(yield* Deferred.await(dispatched));
      const projection = yield* orchestrator.getThreadProjection(homeThreadId);
      assert.lengthOf(projection.runs, 1);
      assert.equal(projection.messages[0]?.creationSource, "provider");

      // Agent sends from MCP still go through thread management, not straight into a Home turn.
      const send = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:mcp"),
          threadId: homeThreadId,
          messageId: MessageId.make("message:mcp"),
          text: "Hi",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(send._tag, "OrchestratorDispatchError");
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
});
