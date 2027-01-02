import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { CaptainConsultResult } from "@t3tools/contracts/home";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { HomeToolkit } from "../mcp/toolkits/home/tools.ts";
import * as HomeHandlers from "../mcp/toolkits/home/handlers.ts";
import { notHomeLayer } from "./HomeTestkit.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as Etag from "effect/http/Etag";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as PeerHttp from "../peer/http.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  EventId,
  MessageId,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { HomeExchange } from "@t3tools/contracts/homeFailover";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as FleetService from "./FleetService.ts";
import { encodeActivity } from "./homeDelivery.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as CaptainRouting from "./CaptainRouting.ts";
import * as CaptainService from "./CaptainService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  descriptorOf,
  layerEnvironmentAuth,
  layerLinkingEnvironment,
  servePeer,
  linkTo,
} from "../peer/PeerLinks.testkit.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HomeFailover from "./HomeFailover.ts";
import * as HomeRemoteRequests from "./HomeRemoteRequests.ts";
import * as HomeWorkspace from "./HomeWorkspace.ts";

const primary = EnvironmentId.make("primary");
const backup = EnvironmentId.make("backup");
const homeThreadId = ThreadId.make("home:synthetic");
const decodeRequest = Schema.decodeEffect(Schema.fromJsonString(HomeExchange));
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "synthetic" };
const projectId = ProjectId.make("home-project");
const peer = descriptorOf(backup, "Backup", { homeFailover: true });
const expiresAt = DateTime.makeUnsafe("2100-01-01T00:00:00Z");
const incoming = {
  primaryEnvironmentId: primary,
  homeThreadId,
  modelSelection,
  role: "backup",
} as const;
const outgoing = { backupEnvironmentId: backup, homeThreadId, role: "primary" } as const;
const offer = { ...outgoing, role: "offer" } as const;
const network = () => ({
  online: true,
  dropFirstSync: false,
  delayBegin: false,
  legacy: false,
  dropBeginReply: false,
  repeatBegin: false,
  dropFinishReply: false,
  requests: [] as HomeExchange[],
});
const host = Effect.fn(function* (
  id: EnvironmentId,
  link: ReturnType<typeof network>,
  target?: {
    handler: (request: Request) => Promise<Response>;
    token: string;
  },
) {
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      if (!target || request.body._tag !== "Uint8Array")
        return yield* Effect.die("unexpected transport");
      const payload = yield* decodeRequest(new TextDecoder().decode(request.body.body)).pipe(
        Effect.orDie,
      );
      link.requests.push(payload);
      const body = new TextDecoder().decode(request.body.body);
      const response =
        link.online && !(link.dropFirstSync && payload.action === "sync")
          ? yield* Effect.promise(() =>
              target.handler(
                new Request(request.url, {
                  method: request.method,
                  headers: request.headers,
                  body,
                }),
              ),
            )
          : Response.json({}, { status: 403 });
      if (payload.action === "begin" && link.repeatBegin) {
        link.repeatBegin = false;
        const repeated = yield* Effect.promise(() =>
          target.handler(
            new Request(request.url, { method: request.method, headers: request.headers, body }),
          ),
        );
        return HttpClientResponse.fromWeb(request, repeated);
      }
      if (payload.action === "check" && link.legacy)
        return HttpClientResponse.fromWeb(request, Response.json({ state: "ready", revision: 0 }));
      if (payload.action === "finish" && link.delayBegin) {
        link.delayBegin = false;
        const begin = link.requests.find((request) => request.action === "begin");
        yield* Effect.promise(() =>
          target.handler(
            new Request(request.url, {
              method: request.method,
              headers: request.headers,
              body: JSON.stringify(begin),
            }),
          ),
        );
      }
      if (
        (payload.action === "finish" && link.dropFinishReply) ||
        (payload.action === "begin" && link.dropBeginReply)
      )
        return HttpClientResponse.fromWeb(request, Response.json({}, { status: 503 }));
      return HttpClientResponse.fromWeb(request, response);
    }),
  );
  const runtime = ProviderReplayHarness.layerWithRegistry(
    { name: "home-failover-" + id },
    ProviderAdapterRegistry.layerFromAdapters([
      {
        instanceId: modelSelection.instanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("A checkpoint must not execute a provider turn."),
      },
    ]),
    { databaseLayer: Sqlite.layerMemory, runEffectWorker: false },
  );
  const authContext = yield* Layer.build(layerEnvironmentAuth("failover-link-"));
  const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
  const { sessionId, token } = yield* auth.issueMcpClientSession({
    client: { deviceType: "bot" },
    access: "full-access",
    peerLink: true,
    label: "Primary",
  });
  const caller = { sessionId, access: "full-access", peerLink: true, label: "Primary" } as const;
  const peers = yield* Layer.build(layerLinkingEnvironment(descriptorOf(id, id)));
  const dependencies = Layer.mergeAll(
    Layer.succeedContext(peers),
    runtime,
    Sqlite.layerMemory,
    NodeCrypto.layer,
    ThreadImportService.layer.pipe(Layer.provide(Layer.merge(runtime, NodeCrypto.layer))),
    Layer.succeed(HttpClient.HttpClient, http),
    Layer.succeed(PeerLinks.PeerLinks, {
      ...Context.get(peers, PeerLinks.PeerLinks),
      disabled: undefined,
      get: (environmentId) =>
        Effect.succeedSome({
          environmentId,
          label: peer.label,
          urls: ["https://peer.test"],
          access: "full-access" as const,
          linkedAt: DateTime.makeUnsafe(0),
          expiresAt,
          lastReachedAt: null,
          lastError: null,
        }),
      resolve: () =>
        Effect.succeed({
          link: {
            environmentId: backup,
            label: peer.label,
            urls: ["https://peer.test"],
            access: "full-access",
            linkedAt: DateTime.makeUnsafe(0),
            expiresAt,
            lastReachedAt: null,
            lastError: null,
          },
          url: "https://peer.test",
          token: target?.token ?? "fixture",
          capabilities: peer.capabilities,
        }),
    }),
    Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth),
    Layer.succeed(HomeWorkspace.HomeWorkspace, {
      contains: () => Effect.succeed(false),
      root: "/synthetic",
      ensureProject: Effect.succeed({ projectId, workspaceRoot: "/synthetic" }),
    }),
    ServerSettings.layerTest(id === primary ? { home: { threadId: homeThreadId } } : {}),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(id),
    }),
  );
  const ctx = yield* Layer.build(
    HomeRemoteRequests.layer.pipe(
      Layer.provide(PeerForwarding.layer),
      Layer.provideMerge(dependencies),
    ),
  );
  const restart = Effect.map(Layer.build(HomeFailover.layer).pipe(Effect.provide(ctx)), (context) =>
    Context.get(context, HomeFailover.HomeFailover),
  );
  const service = yield* restart;
  const sql = Context.get(ctx, SqlClient.SqlClient);
  const settings = Context.get(ctx, ServerSettings.ServerSettingsService);
  const threads = Context.get(ctx, ThreadManagement.ThreadManagementService);
  if (id === primary)
    yield* Context.get(ctx, ThreadImportService.ThreadImportService).importThread(
      {
        source: { environmentId: primary, threadId: homeThreadId, handoffId: "initial" },
        title: "Home",
        projectId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        linkOrigin: undefined,
        messages: [
          { role: "user", text: "Remember this", createdAt: "2026-01-01T00:00:00Z" },
          { role: "assistant", text: "Saved", createdAt: "2026-01-01T00:00:01Z" },
        ],
      },
      homeThreadId,
    );
  const api = HttpApi.make(EnvironmentHttpApi.identifier).add(EnvironmentHttpApi.groups.peerLink);
  const routes = HttpApiBuilder.layer(api).pipe(
    Layer.provide(PeerHttp.layer),
    Layer.provide(PeerClientPairing.layerIssuer),
    Layer.provide(Layer.succeed(HomeFailover.HomeFailover, service)),
    Layer.provide(Layer.succeedContext(authContext)),
    Layer.provide(Layer.succeed(Clock.Clock, yield* Clock.Clock)),
    Layer.provide(HttpPlatform.layer),
    Layer.provide(Etag.layerWeak),
    Layer.provide(NodeServices.layer),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  const sink = Context.get(ctx, EventSink.EventSinkV2);
  return {
    ctx,
    service,
    sql,
    settings,
    threads,
    sink,
    restart,
    caller,
    auth,
    handler,
    token,
    target,
  };
});

const unpaired = Effect.gen(function* () {
  const link = network();
  const b = yield* host(backup, link);
  const a = yield* host(primary, link, b);
  return { a, b, link };
});
const setup = Effect.gen(function* () {
  const { a, b, link } = yield* unpaired;
  const { sessionId } = b.caller;
  expect((yield* a.service.status).role).toBe("off");
  yield* a.service.tick;
  expect(link.requests).toEqual([]);
  yield* a.service.configure(offer);
  expect((yield* b.service.status).offers).toEqual([
    { sessionId, label: "Primary", primaryEnvironmentId: primary, homeThreadId },
  ]);
  expect((yield* b.service.configure({ ...incoming, sessionId })).state).toBe("waiting");
  expect((yield* a.service.configure(outgoing)).state).toBe("active");
  expect((yield* b.service.status).state).toBe("standby");
  return { a, b, link };
});

it.effect(
  "two hosts promote after owner loss, recover the latest history and decisions, fence rejoin and preserve receipts",
  () =>
    Effect.gen(function* () {
      const { a, b, link } = yield* setup;
      const decision = "decision";
      const count: string[] = [];
      yield* a.service.guard(
        homeThreadId,
        decision,
        Effect.gen(function* () {
          count.push("first");
          yield* a.sql`INSERT INTO home_activity(id,home_thread_id,kind,payload_json) VALUES ('attention',${homeThreadId},'approval','{"threadId":"job","attentionKeys":["approval:req"]}')`;
          yield* a.sql`INSERT INTO coordination_requests(request_message_id,requester_thread_id,responder_environment_id,responder_thread_id,owner,awaited)
            VALUES('message',${homeThreadId},'peer','worker','job',1)`;
          yield* a.sql`INSERT INTO home_delivery_keys VALUES ('activity:attention','command')`;
          yield* a.sql`INSERT INTO home_appearance VALUES (${primary},${homeThreadId},'Ada','Home','round','green','smile')`;
          yield* a.sql`INSERT INTO captain_workers(home_id,worker_id,mode,linked_at) VALUES
          (${primary},${backup},'preferred','1970-01-01T00:00:00.000Z'),
          (${primary},'new-peer','enabled','1970-01-01T00:00:00.000Z'),
          (${primary},'old-peer','enabled','1999-01-01T00:00:00.000Z')`;
          yield* a.sql`INSERT INTO captain_routes(home_id,thread_id,request_id,worker_id,role,delivery_run_id,imported_message_id,origin_home_id) VALUES (${primary},${homeThreadId},'work','peer','technical','run',${homeThreadId + ":000000"},'previous')`;
          yield* a.settings.updateSettings({
            home: {
              threadId: homeThreadId,
              watchAll: false,
              watches: [
                { environmentId: primary, threadId: ThreadId.make("job"), reason: "launched" },
              ],
            },
          });
        }),
      );
      yield* a.service
        .guard(
          homeThreadId,
          decision,
          Effect.sync(() => count.push("duplicate")),
        )
        .pipe(Effect.flip);
      link.online = false;
      yield* a.service
        .guard(
          homeThreadId,
          "blocked",
          Effect.sync(() => count.push("offline")),
        )
        .pipe(Effect.flip);
      const restarted = yield* b.restart;
      yield* restarted.start;
      yield* TestClock.adjust("35 seconds");
      expect((yield* restarted.status).state).toBe("promoted");
      expect((yield* b.settings.getSettings).home.watches).toEqual([
        { environmentId: primary, threadId: "job", reason: "launched" },
      ]);
      const records = yield* b.threads.getThreadRecords(homeThreadId, ["messages", "runs"]);
      expect(records.messages.map((m) => m.text)).toEqual(["Remember this", "Saved"]);
      expect(records.runs).toEqual([]);
      expect(yield* b.sql`SELECT name FROM home_appearance WHERE environment_id=${backup}`).toEqual(
        [{ name: "Ada" }],
      );
      expect(yield* b.sql`SELECT worker_id,mode FROM captain_workers ORDER BY worker_id`).toEqual([
        { worker_id: backup, mode: "preferred" },
        { worker_id: "new-peer", mode: "paused" },
      ]);
      expect(
        yield* b.sql`SELECT owner,responder_environment_id,awaited FROM coordination_requests`,
      ).toEqual([{ owner: "job", responder_environment_id: "peer", awaited: 1 }]);
      expect(yield* b.sql`SELECT id FROM home_delivery_keys`).toEqual([
        { id: "activity:attention" },
      ]);
      expect(yield* b.sql`SELECT kind FROM home_activity`).toEqual([{ kind: "approval" }]);
      expect(
        yield* b.sql`SELECT home_id,worker_id,delivery_run_id,imported_message_id,origin_home_id,home_run_id FROM captain_routes`,
      ).toEqual([
        {
          home_id: backup,
          worker_id: "peer",
          delivery_run_id: "run",
          imported_message_id: records.messages[0]!.id,
          origin_home_id: "previous",
          home_run_id: null,
        },
      ]);
      yield* restarted
        .guard(
          homeThreadId,
          decision,
          Effect.sync(() => count.push("replay")),
        )
        .pipe(Effect.flip);
      yield* restarted.confirm(homeThreadId);
      yield* a.service.confirm(homeThreadId).pipe(Effect.flip);
      yield* restarted.guard(
        homeThreadId,
        "next",
        Effect.sync(() => count.push("new owner")),
      );
      link.online = true;
      yield* a.service
        .guard(
          homeThreadId,
          "stale",
          Effect.sync(() => count.push("stale")),
        )
        .pipe(Effect.flip);
      expect((yield* a.service.status).state).toBe("retired");
      expect((yield* a.settings.getSettings).home.threadId).toBeNull();
      expect(count).toEqual(["first", "new owner"]);
    }),
);

it.effect.each(["request", "reply", "repeated request"])(
  "a lost begin permits an explicit retry after restart (%s)",
  (lost) =>
    Effect.gen(function* () {
      const { a, b, link } = yield* setup;
      let calls = 0;
      const invoke = Effect.sync(() => ++calls);
      link.online = lost !== "request";
      link.dropBeginReply = lost === "reply";
      link.repeatBegin = lost === "repeated request";
      yield* a.service.guard(homeThreadId, "launch", invoke).pipe(Effect.flip);
      const begin = link.requests.at(-1)!;
      expect(begin.action).toBe("begin");
      expect((yield* b.service.status).state).toBe(lost === "request" ? "standby" : "paused");
      link.online = true;
      link.dropBeginReply = false;
      const owner = yield* a.restart;
      yield* owner.tick;
      expect((yield* owner.status).state).toBe("active");
      expect((yield* b.service.status).state).toBe("standby");
      expect((yield* b.service.accept(b.caller, begin)).state).toBe("conflict");
      expect(calls).toBe(0);
      yield* owner.guard(homeThreadId, "launch", invoke);
      yield* owner.guard(homeThreadId, "launch", invoke).pipe(Effect.flip);
      expect(calls).toBe(1);
    }),
);

it.effect(
  "a delayed begin racing recovery and a lost cancellation reply never issue a command",
  () =>
    Effect.gen(function* () {
      const { a, b, link } = yield* setup;
      link.online = false;
      const crash = Effect.die("An unissued command must not run");
      yield* a.service.guard(homeThreadId, undefined, crash).pipe(Effect.flip);
      link.online = true;
      link.delayBegin = true;
      yield* a.service.tick.pipe(Effect.flip);
      expect((yield* b.service.status).state).toBe("paused");
      link.dropFinishReply = true;
      yield* (yield* a.restart).tick.pipe(Effect.flip);
      expect((yield* b.service.status).state).toBe("standby");
      link.dropFinishReply = false;
      const owner = yield* a.restart;
      yield* owner.tick;
      yield* owner.guard(homeThreadId, undefined, Effect.void);
    }),
);

it.effect("a crash during a reserved dispatch blocks takeover even after restart", () =>
  Effect.gen(function* () {
    const { a, b } = yield* setup;
    yield* Effect.exit(a.service.guard(homeThreadId, "launch", Effect.die("owner crashed")));
    yield* TestClock.adjust("2 minutes");
    const next = yield* b.restart;
    yield* next.tick;
    expect(yield* next.status).toMatchObject({
      state: "paused",
      canDisable: false,
      reason: expect.stringContaining("no confirmed outcome"),
    });
    expect((yield* b.settings.getSettings).home.threadId).toBeNull();
    const owner = yield* a.restart;
    yield* owner.tick.pipe(Effect.flip);
    yield* owner.tick.pipe(Effect.flip);
    yield* owner.guard(homeThreadId, "other", Effect.void).pipe(Effect.flip);
    expect(yield* owner.status).toMatchObject({
      state: "paused",
      canDisable: false,
      reason: expect.stringContaining("Do not retry"),
    });
    for (const host of [a, b])
      expect(yield* host.sql`SELECT pending_key FROM home_failover`).toEqual([
        { pending_key: "launch" },
      ]);
    expect((yield* next.status).state).toBe("paused");
    yield* next.configure({ role: "off" }).pipe(Effect.flip);
  }),
);

it.effect("both grants must match, stale checkpoints and revoked links cannot promote", () =>
  Effect.gen(function* () {
    const { b, link } = yield* setup;
    const { caller } = b;
    const initial = link.requests.find((request) => request.action === "sync")!;
    for (const grant of [
      { ...caller, access: "read-only" as const },
      { ...caller, peerLink: false },
      { ...caller, sessionId: AuthSessionId.make("other") },
    ])
      yield* b.service.accept(grant, initial).pipe(Effect.flip);
    yield* b.service
      .accept(caller, { ...initial, homeThreadId: ThreadId.make("home:other") })
      .pipe(Effect.flip);
    expect((yield* b.service.accept(caller, initial)).state).toBe("conflict");
    yield* b.auth.revokeSession(caller.sessionId);
    yield* TestClock.adjust("1 minute");
    yield* b.service.tick.pipe(Effect.flip);
    expect((yield* b.service.status).state).toBe("paused");
    expect((yield* b.settings.getSettings).home.threadId).toBeNull();
  }),
);

it.effect("a canceled waiting backup remembers the missing first checkpoint after restart", () =>
  Effect.gen(function* () {
    const { a, b, link } = yield* unpaired;
    const accept = { ...incoming, sessionId: b.caller.sessionId };
    yield* a.service.configure(offer);
    yield* b.service.configure(accept);
    link.dropFirstSync = true;
    yield* a.service.configure(outgoing).pipe(Effect.flip);
    const delayed = link.requests.at(-1)!;
    expect(delayed.action).toBe("sync");
    expect((yield* b.service.status).state).toBe("waiting");
    yield* (yield* b.restart).configure({ role: "off" });
    link.dropFirstSync = false;
    const owner = yield* a.restart;
    expect((yield* owner.configure({ role: "off" })).state).toBe("off");
    yield* owner.guard(homeThreadId, "local", Effect.void);
    yield* owner.configure(offer);
    yield* b.service.configure(accept);
    expect((yield* (yield* b.restart).accept(b.caller, delayed)).state).toBe("released");
    expect((yield* owner.configure(outgoing)).state).toBe("active");
    expect((yield* b.service.status).state).toBe("standby");
  }),
);

it.effect("pending message confirmation survives an attempted direct Home deletion", () =>
  Effect.gen(function* () {
    const { a, b, link } = yield* setup;
    yield* a.service
      .guard(
        homeThreadId,
        "message:pending",
        Effect.gen(function* () {
          yield* a.threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("pending"),
            threadId: homeThreadId,
            messageId: MessageId.make("pending"),
            text: "Confirm this message",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          link.online = false;
        }),
      )
      .pipe(Effect.flip);
    const remove = (id: string) =>
      a.threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make(id),
        threadId: homeThreadId,
      });
    yield* a.threads
      .dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive"),
        threadId: homeThreadId,
      })
      .pipe(Effect.flip);
    const blocked = yield* remove("blocked").pipe(Effect.result);
    link.online = true;
    const owner = yield* a.restart;
    yield* owner.tick;
    expect(blocked._tag).toBe("Failure");
    expect((yield* b.service.status).state).toBe("standby");
    expect(link.requests.at(-1)?.replica?.messages.at(-1)?.text).toBe("Confirm this message");
    yield* owner.configure({ role: "off" });
    yield* remove("allowed");
    expect((yield* b.service.status).state).toBe("off");
  }),
);

it.effect("disarming needs both hosts and prevents delayed heartbeats from reviving a pair", () =>
  Effect.gen(function* () {
    const { a, b, link } = yield* setup;
    link.online = false;
    yield* a.service.configure({ role: "off" }).pipe(Effect.flip);
    yield* b.service.configure({ role: "off" }).pipe(Effect.flip);
    link.online = true;
    expect((yield* a.service.configure({ role: "off" })).state).toBe("off");
    expect((yield* b.service.status).state).toBe("off");
    expect(
      (yield* b.service.accept(
        b.caller,
        link.requests.find((request) => request.action === "sync")!,
      )).state,
    ).toBe("released");
  }),
);

it.effect("only a definite refusal before dispatch returns the reserved id", () =>
  Effect.gen(function* () {
    const { a, b } = yield* setup;
    const key = "captain:one";
    const refused = Effect.fail("paused");
    const task = { captainCall: true };
    expect(yield* a.service.guard(homeThreadId, key, refused, task).pipe(Effect.flip)).toBe(
      "paused",
    );
    expect(yield* a.service.guard(homeThreadId, key, Effect.succeed("accepted"))).toBe("accepted");
    yield* a.service
      .guard(
        homeThreadId,
        "uncertain",
        CaptainRouting.dispatchStarted.pipe(Effect.andThen(Effect.fail("lost reply"))),
        task,
      )
      .pipe(Effect.flip);
    yield* TestClock.adjust("1 minute");
    yield* b.service.tick;
    expect(
      (yield* b.service.guard(homeThreadId, "uncertain", Effect.void).pipe(Effect.flip)).message,
    ).toContain("already reserved");
    yield* b.service.guard(homeThreadId, "later", refused, task).pipe(Effect.flip);
    yield* b.service.guard(homeThreadId, "later", Effect.void);
  }),
);

it.effect("another command cannot replace a pending captain refusal during reconnect", () =>
  Effect.gen(function* () {
    const { a, b, link } = yield* setup;
    const key = "captain:refused";
    const refusal = Effect.sync(() => {
      link.online = false;
    }).pipe(Effect.andThen(Effect.fail("refused")));
    yield* a.service.guard(homeThreadId, key, refusal, { captainCall: true }).pipe(Effect.flip);
    const owner = yield* a.restart;
    yield* owner.guard(homeThreadId, "other", Effect.void).pipe(Effect.flip);
    for (const server of [a, b])
      expect(yield* server.sql`SELECT pending_key FROM home_failover`).toEqual([
        { pending_key: key },
      ]);
    link.online = true;
    yield* owner.tick;
    yield* owner.guard(homeThreadId, key, Effect.void);
  }),
);

it.effect("standalone Home sends while an earlier tool is waiting, without replication", () =>
  Effect.gen(function* () {
    const link = network();
    const { service } = yield* host(primary, link);
    const entered = yield* Deferred.make<void>();
    const done = yield* Deferred.make<void>();
    const waiting = yield* service
      .guard(
        homeThreadId,
        undefined,
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(done))),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    yield* service.guard(homeThreadId, undefined, Deferred.succeed(done, undefined));
    yield* Fiber.join(waiting);
    expect(link.requests).toEqual([]);
  }),
);

it.live("the peer endpoint admits offers only through a real full-access peer session", () =>
  Effect.gen(function* () {
    const { auth, handler, service } = yield* host(backup, network());
    const issued = yield* auth.issueMcpClientSession({
      client: { deviceType: "bot" },
      access: "full-access",
      peerLink: true,
      label: "test peer",
    });
    const post = (token: string, browser = false) =>
      Effect.promise(() =>
        handler(
          new Request("https://peer.test/api/peer-link/home", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
              ...(browser ? { origin: "https://peer.test" } : {}),
            },
            body: JSON.stringify({
              action: "offer",
              primaryEnvironmentId: primary,
              backupEnvironmentId: backup,
              homeThreadId,
              pairing: "pair",
              revision: 0,
            }),
          }),
        ),
      );
    expect((yield* post(issued.token, true)).status).toBe(403);
    for (const [access, peerLink] of [
      ["auto", true],
      ["full-access", false],
    ] as const) {
      const other = yield* auth.issueMcpClientSession({
        client: { deviceType: "bot" },
        access,
        peerLink,
        label: "other",
      });
      expect((yield* post(other.token)).status).toBe(403);
    }
    expect((yield* post(issued.token)).status).toBe(200);
    expect((yield* service.status).offers.map((row) => row.sessionId)).toEqual([issued.sessionId]);
    yield* auth.revokeSession(issued.sessionId);
    expect((yield* post(issued.token)).status).toBe(401);
  }),
);

it.effect("a brief partition reconnects the original owner and sends the changes it missed", () =>
  Effect.gen(function* () {
    const { a, b, link } = yield* setup;
    link.online = false;
    yield* a.service.tick.pipe(Effect.flip);
    expect((yield* a.service.status).state).toBe("paused");
    yield* a.sql`INSERT INTO home_activity(id,home_thread_id,kind,payload_json) VALUES('waiting',${homeThreadId},'question','{}')`;
    yield* TestClock.adjust("20 seconds");
    yield* b.service.tick;
    expect((yield* b.service.status).state).toBe("standby");
    link.online = true;
    const owner = yield* a.restart;
    yield* owner.tick;
    expect((yield* owner.status).state).toBe("active");
    yield* TestClock.adjust("20 seconds");
    yield* b.service.tick;
    expect((yield* b.service.status).state).toBe("standby");
    yield* TestClock.adjust("11 seconds");
    yield* b.service.tick;
    expect(yield* b.sql`SELECT id FROM home_activity`).toEqual([{ id: "waiting" }]);
    expect((yield* a.settings.getSettings).home.backup).toEqual({
      environmentId: backup,
      threadId: homeThreadId,
    });
    expect((yield* b.settings.getSettings).home).toMatchObject({
      threadId: homeThreadId,
      promotedFrom: primary,
      backup: null,
    });
    yield* b.service.configure({ role: "off" });
    yield* owner.tick.pipe(Effect.flip);
    expect((yield* owner.status).state).toBe("retired");
  }),
);

it.effect("an offer expires, cannot authorize another Home and carries no conversation", () =>
  Effect.gen(function* () {
    const link = network();
    const b = yield* host(backup, link);
    const a = yield* host(primary, link, b);
    yield* a.service.configure(offer);
    expect(link.requests[0]?.replica).toBeUndefined();
    yield* b.service
      .configure({
        ...incoming,
        sessionId: b.caller.sessionId,
        homeThreadId: ThreadId.make("home:other"),
      })
      .pipe(Effect.flip);
    yield* TestClock.adjust("10 minutes");
    yield* b.service.configure({ ...incoming, sessionId: b.caller.sessionId }).pipe(Effect.flip);
    yield* a.service.configure(outgoing).pipe(Effect.flip);
    expect((yield* a.service.status).state).toBe("off");
    expect(link.requests.some((request) => request.replica)).toBe(false);
  }),
);

it.effect("web message dispatch checkpoints the user prompt on finish", () =>
  Effect.gen(function* () {
    const { a, b, link } = yield* setup;
    link.online = false;
    yield* a.service.tick.pipe(Effect.flip);
    link.online = true;
    yield* a.service.tick;
    yield* a.service.guard(
      homeThreadId,
      "message:web",
      a.threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("web"),
        threadId: homeThreadId,
        messageId: MessageId.make("web"),
        text: "Real web input",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      }),
    );
    expect(link.requests.at(-1)?.replica?.messages.at(-1)?.text).toBe("Real web input");
    expect((yield* b.service.status).state).toBe("standby");
    yield* TestClock.adjust("35 seconds");
    yield* b.service.tick;
    const records = yield* b.threads.getThreadRecords(homeThreadId, ["messages", "runs"]);
    expect(records.messages.at(-1)?.text).toBe("Real web input");
    expect(records.runs).toEqual([]);
  }),
);

it.effect("a lost finish reply stays pending until the promoted witness confirms retirement", () =>
  Effect.gen(function* () {
    const { a, b, link } = yield* setup;
    link.dropFinishReply = true;
    yield* a.service.guard(homeThreadId, "sent", Effect.void).pipe(Effect.flip);
    link.online = false;
    const owner = yield* a.restart;
    yield* TestClock.adjust("35 seconds");
    yield* b.service.tick;
    expect((yield* b.service.status).state).toBe("promoted");
    yield* owner.tick.pipe(Effect.flip);
    expect(yield* owner.status).toMatchObject({ state: "paused", canDisable: false });
    yield* owner.configure({ role: "off" }).pipe(Effect.flip);
    link.online = true;
    link.dropFinishReply = false;
    yield* owner.tick.pipe(Effect.flip);
    expect(yield* owner.status).toMatchObject({ state: "retired", canDisable: true });
    expect((yield* a.settings.getSettings).home.threadId).toBeNull();
    expect((yield* owner.configure({ role: "off" })).state).toBe("off");
    yield* b.service.guard(homeThreadId, "sent", Effect.void).pipe(Effect.flip);
  }),
);

it.effect("restart after losing either half of finish acknowledges without dispatching twice", () =>
  Effect.gen(function* () {
    for (const dropReply of [false, true]) {
      const { a, b, link } = yield* setup;
      let calls = 0;
      const invoke = Effect.sync(() => {
        calls++;
        link.online = dropReply;
        link.dropFinishReply = dropReply;
      });
      yield* a.service.guard(homeThreadId, "dispatch", invoke).pipe(Effect.flip);
      expect((yield* a.service.status).state).toBe("paused");
      expect((yield* b.service.status).state).toBe(dropReply ? "standby" : "paused");
      const owner = yield* a.restart;
      link.online = true;
      link.dropFinishReply = false;
      yield* owner.tick;
      yield* owner.tick;
      expect((yield* owner.status).state).toBe("active");
      expect((yield* b.service.status).state).toBe("standby");
      yield* owner.guard(homeThreadId, "dispatch", invoke).pipe(Effect.flip);
      expect(calls).toBe(1);
    }
  }),
);

const createWorker = ({ threads }: Effect.Success<typeof setup>["b"], threadId: ThreadId) =>
  threads.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId,
    projectId,
    title: threadId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });

it.effect.each([false, true])(
  "disarming a promoted Home preserves send, launch, decision and web receipts (pre-arm %s)",
  (before) =>
    Effect.gen(function* () {
      const { a, b, link } = yield* before ? unpaired : setup;
      const threadId = ThreadId.make("worker");
      yield* createWorker(b, threadId);
      const layer = FleetService.layer.pipe(
        Layer.provide(Layer.succeedContext(b.ctx)),
        Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "promoted-send" })),
      );
      const fleet = Context.get(yield* Layer.build(layer), FleetService.FleetService);
      const send = (environmentId: EnvironmentId) =>
        fleet.execute({
          actor: { environmentId, threadId: homeThreadId },
          request: {
            op: "threads.send",
            input: { threadId, message: "Inspect", mode: "queue", clientRequestId: "one" },
          },
        });
      const key = encodeActivity(["t3_thread_send", "one"]);
      yield* a.service.guard(homeThreadId, key, send(primary));
      const other = [
        encodeActivity(["t3_thread_launch", "one"]),
        encodeActivity(["t3_pending_request", backup, threadId, "request"]),
        "message:web",
      ];
      for (const id of other) yield* a.service.guard(homeThreadId, id, Effect.void);
      if (before) {
        const standalone = yield* a.restart;
        yield* standalone.guard(homeThreadId, key, send(primary));
        expect(link.requests).toEqual([]);
        expect((yield* b.threads.getThreadRecords(threadId, ["runs"])).runs).toHaveLength(1);
        yield* standalone.configure(offer);
        yield* b.service.configure({ ...incoming, sessionId: b.caller.sessionId });
        yield* standalone.configure(outgoing);
      }
      yield* TestClock.adjust("35 seconds");
      yield* b.service.tick;
      yield* b.service.guard(homeThreadId, "promoted", Effect.void);
      yield* b.service.configure({ role: "off" });
      const owner = yield* b.restart;
      const retry = yield* owner.guard(homeThreadId, key, send(backup)).pipe(Effect.result);
      const records = yield* b.threads.getThreadRecords(threadId, ["messages", "runs"]);
      expect(records.runs).toHaveLength(1);
      expect(records.messages[0]?.linkedSender?.environmentId).toBe(primary);
      expect(retry).toMatchObject({
        _tag: "Failure",
        failure: { message: expect.stringContaining("already reserved") },
      });
      for (const id of [...other, "promoted"])
        yield* owner.guard(homeThreadId, id, Effect.void).pipe(Effect.flip);
      yield* owner.guard(homeThreadId, "fresh", Effect.void);
      yield* owner.guard(ThreadId.make("home:other"), key, Effect.void);
    }),
);

it.effect(
  "a new witness inherits earlier pairings and standalone attempts without granting local replay",
  () =>
    Effect.gen(function* () {
      const { a, link } = yield* setup;
      yield* a.service.guard(homeThreadId, "first-pair", Effect.void);
      yield* a.service.configure({ role: "off" });
      const captain = { captainCall: true };
      const refused = Effect.fail("refused");
      yield* a.service.guard(homeThreadId, "unused", refused, captain).pipe(Effect.flip);
      yield* a.service.guard(homeThreadId, "private", Effect.succeed("cached"), captain);
      yield* a.service.guard(homeThreadId, "private", refused, captain).pipe(Effect.flip);
      expect(
        yield* a.service.guard(homeThreadId, "private", Effect.succeed("cached"), captain),
      ).toBe("cached");
      yield* a.service.guard(homeThreadId, "interrupted", Effect.die("crash")).pipe(Effect.exit);
      const replacement = yield* host(backup, link);
      Object.assign(a.target!, { handler: replacement.handler, token: replacement.token });
      const owner = yield* a.restart;
      yield* owner.configure(offer);
      yield* replacement.service.configure({
        ...incoming,
        sessionId: replacement.caller.sessionId,
      });
      link.legacy = true;
      yield* owner.configure(outgoing).pipe(Effect.flip);
      expect((yield* owner.status).state).toBe("off");
      link.legacy = false;
      yield* owner.configure(outgoing);
      yield* TestClock.adjust("35 seconds");
      yield* replacement.service.tick;
      for (const key of ["first-pair", "private", "interrupted"])
        yield* replacement.service.guard(homeThreadId, key, Effect.void).pipe(Effect.flip);
      yield* replacement.service.guard(homeThreadId, "unused", Effect.void);
    }),
);

it.effect("promotion follows a request running on the backup without sending it again", () =>
  Effect.gen(function* () {
    const { a, b } = yield* setup;
    const threadId = ThreadId.make("worker");
    const messageId = MessageId.make("work");
    const requestId = `home-request:${backup}:${messageId}`;
    yield* createWorker(b, threadId);
    const sent = yield* b.threads.sendToThread({
      threadId,
      projectId,
      messageId,
      commandId: CommandId.make("send"),
      text: "Inspect",
      mode: "queue",
      attachments: [],
      createdBy: "agent",
      creationSource: "mcp",
      linkedSender: { environmentId: primary, threadId: homeThreadId, title: "Home" },
    });
    if (sent.delivery === "recorded") return yield* Effect.die("No run");
    const run = sent.run;
    yield* a.sql`INSERT INTO coordination_requests(request_message_id,requester_thread_id,responder_environment_id,responder_thread_id,owner,awaited)
      VALUES(${requestId},${homeThreadId},${backup},${threadId},'job',1)`;
    yield* a.sql`INSERT INTO home_remote_requests(request_message_id,requester_thread_id,environment_id,thread_id,run_id)
      VALUES(${requestId},${homeThreadId},${backup},${threadId},${run.id}),
        ('home-request:backup:unrelated',${homeThreadId},${backup},${threadId},${run.id})`;
    yield* a.service.tick;
    yield* TestClock.adjust("35 seconds");
    yield* b.service.tick;
    expect(yield* b.sql`SELECT run_id,answered FROM home_remote_requests`).toEqual([
      { run_id: run.id, answered: 0 },
    ]);
    const now = yield* DateTime.now;
    yield* b.sink.write({
      events: [
        {
          id: EventId.make("answer"),
          type: "message.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            threadId,
            nodeId: null,
            createdBy: "agent",
            creationSource: "provider",
            attachments: [],
            id: MessageId.make("answer"),
            role: "assistant",
            runId: run.id,
            text: "Checked it.",
            createdAt: now,
            updatedAt: now,
            streaming: false,
          },
        },
        {
          id: EventId.make("done"),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        },
      ],
    });
    yield* b.threads
      .streamStoredEventsFrom({ threadId: homeThreadId, eventType: "message.updated" })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "message.updated" && event.payload.text.includes("Checked it."),
        ),
        Stream.take(1),
        Stream.runDrain,
      );
    expect(yield* b.sql`SELECT answered FROM home_remote_requests`).toEqual([{ answered: 1 }]);
    const records = yield* b.threads.getThreadRecords(homeThreadId, ["messages"]);
    expect(records.messages.at(-1)?.text).toContain("Checked it.");
    expect((yield* b.threads.getThreadRecords(threadId, ["runs"])).runs).toHaveLength(1);
  }),
);

const decodeConsultation = Schema.decodeUnknownSync(CaptainService.LinkedConsultation);
const captains = Effect.fn(function* (
  a: Effect.Success<typeof setup>["a"],
  onGenerate: () => void | Effect.Effect<void>,
  remote?: CaptainService.CaptainService["Service"],
) {
  const instance = {
    enabled: true,
    textGeneration: {
      generateCaptainReply: () => {
        return Effect.as(onGenerate() ?? Effect.void, { text: "Private reply", kind: "private" });
      },
    },
  } as unknown as ProviderInstance;
  const layer = CaptainService.layer.pipe(
    Layer.provide(Layer.succeed(HomeFailover.HomeFailover, a.service)),
    Layer.provide(
      Layer.succeed(PeerMcpClient.PeerMcpClient, {
        call: (input) => {
          if (!remote || !input.sender) return Effect.die("Unexpected peer");
          return remote
            .answer(input.sender, decodeConsultation(input.arguments))
            .pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
              ),
            );
        },
      }),
    ),
    Layer.provide(
      Layer.effect(
        ProviderInstanceRegistry.ProviderInstanceRegistry,
        Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (registry) => ({
          ...registry,
          getInstance: () => Effect.succeed(instance),
        })),
      ),
    ),
    Layer.provide(Layer.succeedContext(a.ctx)),
    Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "captain-ownership" })),
  );
  return Context.get(yield* Layer.build(layer), CaptainService.CaptainService);
});

it.effect("a linked private refusal returns the ID over the authenticated MCP socket", () =>
  Effect.gen(function* () {
    const { a, b } = yield* setup;
    let generated = 0;
    const service = yield* captains(b, () => {
      generated++;
    });
    const box = descriptorOf(backup, "Backup", { captains: true, homeOwnership: true });
    const tools = McpHttpServer.toolkitRegistration(HomeToolkit, HomeHandlers.layer).pipe(
      Layer.provide(Layer.succeed(CaptainService.CaptainService, service)),
      Layer.provide(notHomeLayer),
      Layer.provide(Layer.succeedContext(b.ctx)),
    );
    const remote = yield* servePeer(box, tools);
    const ctx = yield* Layer.build(layerLinkingEnvironment(descriptorOf(primary, "Primary")));
    yield* linkTo(Context.get(ctx, PeerLinks.PeerLinks), remote, "full-access");
    const threadId = ThreadId.make("captain");
    yield* createWorker(b, threadId);
    const call = Context.get(ctx, PeerMcpClient.PeerMcpClient).call({
      environmentId: backup,
      tool: "t3_captain",
      sender: { environmentId: primary, threadId: homeThreadId, title: "Home" },
      arguments: { threadId, clientRequestId: "same", message: "Private question" },
      limits: { runtimeMode: "full-access", interactionMode: "default" },
      success: CaptainConsultResult,
    });
    const send = a.service.guard(homeThreadId, "same", call, { captainCall: true });
    expect(yield* send.pipe(Effect.flip)).toMatchObject({ code: "captain_not_dispatched" });
    yield* service.set({
      threadId,
      captain: { name: "Captain", job: "Inspect", shape: "disk", color: "green", face: "pixel" },
    });
    expect(yield* send).toHaveProperty("reply");
    yield* send.pipe(Effect.flip);
    expect(generated).toBe(1);
    expect((yield* b.threads.getThreadRecords(threadId, ["runs"])).runs).toEqual([]);
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("checkpoints opt-out before acknowledging it even without another primary tick", () =>
  Effect.gen(function* () {
    const { a, b, link } = yield* setup;
    const routing = yield* CaptainRouting.make.pipe(Effect.provide(a.ctx));
    const host = { environmentId: primary, projectId: ProjectId.make("checkout") };
    const choice = { key: "app", members: [host], host, enabled: false, threadId: null };
    const enabled = { ...choice, enabled: true, threadId: ThreadId.make("captain:app") };
    yield* routing.configure({ homeThreadId, coordinator: choice });
    yield* routing.configure({ homeThreadId, coordinator: enabled });
    yield* a.service.tick;
    const disable = routing.configure(
      { homeThreadId, coordinator: { ...enabled, enabled: false } },
      { guard: a.service.guard },
    );
    link.online = false;
    yield* disable.pipe(Effect.flip);
    expect((yield* routing.read()).coordinators).toMatchObject([{ enabled: true }]);
    link.online = true;
    yield* disable;
    link.online = false;
    yield* TestClock.adjust("35 seconds");
    yield* b.service.tick;
    const promoted = yield* CaptainRouting.make.pipe(Effect.provide(b.ctx));
    expect((yield* promoted.read()).coordinators).toMatchObject([
      { host, enabled: false, threadId: enabled.threadId, revision: 1 },
    ]);
  }),
);

it.effect.each([false, true])(
  "a setup refusal leaves no pin to block a retry after promotion (pre-arm %s)",
  (before) =>
    Effect.gen(function* () {
      const { a, b } = yield* before ? unpaired : setup;
      const service = yield* captains(a, () => {});
      const routing = yield* CaptainRouting.make.pipe(Effect.provide(a.ctx));
      const actor = { environmentId: primary, threadId: homeThreadId };
      const task = {
        role: "coordinator",
        projectId: ProjectId.make("missing"),
        clientRequestId: "setup",
        task: "Inspect",
      } as const;
      const host = { environmentId: primary, projectId: task.projectId };
      const choice = { key: "missing", members: [host], host, enabled: false, threadId: null };
      yield* routing.configure({ homeThreadId, coordinator: choice });
      yield* routing.configure({
        homeThreadId,
        coordinator: { ...choice, enabled: true, threadId: ThreadId.make("captain:missing") },
      });
      const dispatch = Effect.gen(function* () {
        yield* routing.select(actor, task, true, null, () => Effect.succeed(choice.key));
        return yield* service.consult(actor, task);
      });
      const key = encodeActivity(["t3_captain", task.clientRequestId]);
      const error = yield* a.service
        .guard(homeThreadId, key, dispatch, { captainCall: true })
        .pipe(Effect.flip);
      expect(error.message).toContain("active project");
      yield* a.sql`INSERT INTO captain_routes(home_id,thread_id,request_id,worker_id,role,delivery_run_id)
      VALUES(${primary},${homeThreadId},'delivered',${backup},'technical','original-run')`;
      yield* routing.configure({
        homeThreadId,
        coordinator: {
          ...choice,
          enabled: false,
          threadId: ThreadId.make("captain:missing"),
        },
      });
      // A previous promotion can leave both a stale opt-in and an overlapping host.
      for (const key of [choice.key, "old-key"]) {
        const stale = { ...choice, key, enabled: true, threadId: "captain:stale" };
        yield* b.sql`INSERT INTO project_coordinators(home_id,project_key,route_json)
          VALUES(${backup},${key},${JSON.stringify(stale)})`;
      }
      if (before) {
        yield* a.service.configure(offer);
        yield* b.service.configure({ ...incoming, sessionId: b.caller.sessionId });
        yield* a.service.configure(outgoing);
      }
      yield* a.service.tick;
      yield* TestClock.adjust("35 seconds");
      yield* b.service.tick;
      expect(yield* b.sql`SELECT request_id FROM captain_routes`).toEqual([
        { request_id: "delivered" },
      ]);
      yield* b.service.guard(homeThreadId, key, Effect.void);
      yield* b.service.configure({ role: "off" });
      const promoted = yield* CaptainRouting.make.pipe(Effect.provide(b.ctx));
      yield* promoted.configure({ coordinationOnly: false, workers: [] });
      const next = { ...actor, environmentId: backup };
      const replay = { role: "technical", task: "Inspect", clientRequestId: "delivered" } as const;
      expect(
        (yield* promoted.select(next, replay, false, null).pipe(Effect.flip)).message,
      ).toContain("previous Home");
      expect((yield* promoted.read()).coordinators).toMatchObject([
        { host, enabled: false, threadId: "captain:missing" },
      ]);
      yield* promoted.select(next, task, false, null).pipe(Effect.flip);
      expect(
        (yield* promoted.select(
          next,
          { ...replay, clientRequestId: task.clientRequestId },
          false,
          null,
        )).environmentId,
      ).toBe(backup);
    }),
);

it.effect.each([false, true])(
  "opposite consultations make progress without a stale reply (linked %s)",
  (linked) =>
    Effect.gen(function* () {
      const { a, b } = yield* setup;
      const generating = yield* Deferred.make<void>();
      const guarded = yield* Deferred.make<void>();
      const home = yield* captains(a, () =>
        Deferred.succeed(generating, undefined).pipe(Effect.andThen(Deferred.await(guarded))),
      );
      const worker = linked ? b : a;
      const service = linked ? yield* captains(b, () => {}, home) : home;
      const threadId = ThreadId.make("captain");
      yield* createWorker(worker, threadId);
      yield* service.set({
        threadId,
        captain: { name: "Captain", job: "Inspect", shape: "disk", color: "green", face: "pixel" },
      });
      const actor = { environmentId: linked ? backup : primary, threadId };
      const reverse = service.consult(actor, {
        message: "Question",
        clientRequestId: "reverse",
        homeThreadId,
        homeEnvironmentId: primary,
      });
      const pending = yield* reverse.pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(generating);
      yield* a.service.guard(
        homeThreadId,
        "forward",
        Deferred.succeed(guarded, undefined).pipe(
          Effect.andThen(
            service.consult(
              { environmentId: primary, threadId: homeThreadId },
              { threadId, message: "Forward", clientRequestId: "forward" },
            ),
          ),
        ),
        { captainCall: true },
      );
      expect((yield* Fiber.join(pending))._tag).toBe("Failure");
      expect(
        yield* worker.sql`SELECT id FROM captain_messages WHERE request_id='captain:reverse' AND part='reply'`,
      ).toEqual([]);
      expect(yield* a.sql`SELECT request_id FROM captain_answers`).toEqual([]);
      expect(yield* reverse).toHaveProperty("reply");
      expect((yield* a.service.status).state).toBe("active");
    }),
);

it.effect("fences new and cached private answers when Home loses ownership", () =>
  Effect.gen(function* () {
    const { a, b, link } = yield* setup;
    let calls = 0;
    const service = yield* captains(a, () => {
      calls++;
      if (calls === 3) link.online = false;
    });
    const threadId = ThreadId.make("captain");
    yield* createWorker(a, threadId);
    yield* service.set({
      threadId,
      captain: { name: "Captain", job: "Inspect", shape: "disk", color: "green", face: "pixel" },
    });
    const local = { environmentId: primary, threadId };
    const actor = { environmentId: backup, threadId };
    const input = { message: "Question", clientRequestId: "local" };
    const question = { homeThreadId, name: "Captain", history: "Question", clientRequestId: "one" };
    yield* service.consult(local, input);
    yield* service.answer(actor, question);
    yield* service.answer(actor, { ...question, clientRequestId: "two" }).pipe(Effect.flip);
    expect(yield* a.sql`SELECT request_id FROM captain_answers`).toEqual([{ request_id: "one" }]);
    yield* TestClock.adjust("35 seconds");
    yield* b.service.tick;
    expect((yield* b.service.status).state).toBe("promoted");
    yield* service.answer(actor, question).pipe(Effect.flip);
    yield* service.answer(actor, { ...question, clientRequestId: "three" }).pipe(Effect.flip);
    yield* service.consult(local, input).pipe(Effect.flip);
    expect(calls).toBe(3);
  }),
);

it.effect("retiring a Home keeps confirmed local receipt history read-only after disarm", () =>
  Effect.gen(function* () {
    const { a, b, link } = yield* setup;
    const service = yield* captains(a, () => {});
    const threadId = ThreadId.make("captain");
    yield* createWorker(a, threadId);
    yield* service.set({
      threadId,
      captain: { name: "Captain", job: "Inspect", shape: "disk", color: "green", face: "pixel" },
    });
    const actor = { environmentId: primary, threadId: homeThreadId };
    const input = { threadId, clientRequestId: "receipt", message: "Local question" };
    yield* service.consult(actor, input);
    const pair = { threadId, homeThreadId, homeEnvironmentId: primary };
    const before = yield* service.activity(pair);
    expect(before.items).toHaveLength(2);
    yield* a.sql`INSERT INTO captain_routes(home_id,thread_id,request_id,worker_id,role,delivery_thread_id,delivery_name,delivery_run_id)
      VALUES (${primary},${homeThreadId},'r',${primary},'technical',${threadId},'Captain','run')`;
    yield* a.service.tick;
    link.online = false;
    yield* TestClock.adjust("35 seconds");
    yield* b.service.tick;
    expect((yield* b.service.status).state).toBe("promoted");
    link.online = true;
    yield* a.service.guard(homeThreadId, "late", Effect.void).pipe(Effect.flip);
    expect((yield* a.service.status).state).toBe("retired");
    yield* a.service.configure({ role: "off" });
    expect(yield* service.activity(pair)).toEqual(before);
    expect((yield* service.activity({ threadId })).items).toEqual([]);
    yield* service.list(pair).pipe(Effect.flip);
    yield* service.consult(actor, input).pipe(Effect.flip);
  }),
);

it.effect.each([true, false])(
  "promotion follows original local work over the rejoined peer once (awaited %s)",
  (awaited) =>
    Effect.gen(function* () {
      const { a, b, link } = yield* setup;
      const threadId = ThreadId.make("primary-worker");
      yield* createWorker(a, threadId);
      const fleet = Context.get(
        yield* Layer.build(
          FleetService.layer.pipe(
            Layer.provide(Layer.succeedContext(a.ctx)),
            Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "primary-worker" })),
          ),
        ),
        FleetService.FleetService,
      );
      yield* fleet.execute({
        actor: { environmentId: primary, threadId: homeThreadId },
        request: {
          op: "threads.send",
          input: {
            threadId,
            message: "Private worker input",
            mode: "queue",
            clientRequestId: "one",
          },
        },
      });
      if (awaited)
        yield* a.threads.awaitCoordinationResults(homeThreadId, {
          environmentId: primary,
          threadId,
        });
      const { runs } = yield* a.threads.getThreadRecords(threadId, ["runs"]);
      const run = runs[0]!;
      yield* a.service.tick;
      expect(JSON.stringify(link.requests.at(-1)?.replica)).not.toContain("Private worker input");
      link.online = false;
      const calls: string[] = [];
      const follower = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const client = Layer.succeed(PeerMcpClient.PeerMcpClient, {
        call: (input) => {
          if (!link.online)
            return Effect.fail(
              new OrchestratorMcpFailure({ code: "orchestration_error", message: "Offline" }),
            );
          expect(input.environmentId).toBe(primary);
          expect(input.sender).toMatchObject({ environmentId: backup, threadId: homeThreadId });
          calls.push(input.tool);
          if (input.tool === "t3_thread_wait") expect(input.arguments.runId).toBe(run.id);
          return Effect.gen(function* () {
            yield* Deferred.succeed(follower, yield* Effect.fiber);
            return yield* fleet.execute({
              actor: input.sender!,
              request:
                input.tool === "t3_thread_wait"
                  ? { op: "threads.wait", input: { threadId, runId: run.id } }
                  : { op: "threads.read", input: { threadId, view: "activity" } },
            });
          });
        },
      });
      const promoted = yield* Layer.build(
        HomeFailover.layer.pipe(
          Layer.provide(HomeRemoteRequests.layer),
          Layer.provide(PeerForwarding.layer),
          Layer.provide(client),
          Layer.provide(Layer.succeedContext(b.ctx)),
        ),
      );
      yield* TestClock.adjust("35 seconds");
      yield* Context.get(promoted, HomeFailover.HomeFailover).tick;
      expect(
        yield* b.sql`SELECT environment_id,thread_id,run_id,answered FROM home_remote_requests`,
      ).toEqual([{ environment_id: primary, thread_id: threadId, run_id: run.id, answered: 0 }]);
      link.online = true;
      yield* a.service.tick.pipe(Effect.flip);
      expect((yield* a.service.status).state).toBe("retired");
      const now = yield* DateTime.now;
      const { TurnItemId } = yield* Effect.promise(() => import("@t3tools/contracts/baseSchemas"));
      yield* a.sink.write({
        events: [
          {
            type: "turn-item.updated",
            id: EventId.make("worker-reply"),
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("reply"),
              type: "assistant_message",
              messageId: MessageId.make("reply"),
              threadId,
              runId: run.id,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              title: null,
              status: "completed",
              text: "Worker finished.",
              streaming: false,
              startedAt: now,
              updatedAt: now,
              completedAt: now,
            },
          },
          {
            id: EventId.make("worker-done"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });
      yield* TestClock.adjust("3 seconds");
      yield* Fiber.await(yield* Deferred.await(follower));
      expect(calls).toEqual(["t3_thread_wait", "t3_thread_read"]);
      expect(yield* b.sql`SELECT answered FROM home_remote_requests`).toEqual([{ answered: 1 }]);
      expect(
        yield* b.sql`SELECT kind, json_extract(payload_json,'$.text') AS text FROM home_activity`,
      ).toEqual([{ kind: awaited ? "result" : "send", text: "Worker finished." }]);
      const { messages } = yield* b.threads.getThreadRecords(homeThreadId, ["messages"]);
      expect(messages.filter((m) => m.text.includes("Worker finished."))).toHaveLength(
        awaited ? 1 : 0,
      );
      expect((yield* a.threads.getThreadRecords(threadId, ["runs"])).runs).toHaveLength(1);
    }),
);

it.effect("a checkpoint retains a finished local request until its reply reaches Home", () =>
  Effect.gen(function* () {
    const { a, link } = yield* setup;
    const threadId = ThreadId.make("finishing-worker");
    const requester = { environmentId: primary, threadId: homeThreadId };
    const responder = { environmentId: primary, threadId };
    const messageId = MessageId.make("finishing-request");
    yield* createWorker(a, threadId);
    yield* a.threads.registerCoordinationRequest({
      requesterThreadId: homeThreadId,
      responder,
      requestMessageId: messageId,
      awaited: true,
    });
    const sent = yield* a.threads.sendToThread({
      projectId,
      threadId,
      commandId: CommandId.make("finishing-command"),
      messageId,
      senderThreadId: homeThreadId,
      coordination: { kind: "request", requester },
      text: "Check",
      attachments: [],
      mode: "queue",
      createdBy: "agent",
      creationSource: "mcp",
    });
    if (sent.delivery === "recorded") return yield* Effect.die("Missing worker run");
    const now = yield* DateTime.now;
    yield* a.sink.write({
      events: [
        {
          id: EventId.make("finished"),
          type: "run.updated",
          threadId,
          runId: sent.run.id,
          occurredAt: now,
          payload: { ...sent.run, status: "completed", completedAt: now },
        },
      ],
    });
    yield* a.service.tick;
    expect(link.requests.at(-1)?.replica?.requests).toMatchObject([{ run_id: sent.run.id }]);
    yield* a.threads.deliverCoordinationResult(
      {
        threadId: homeThreadId,
        requestMessageId: messageId,
        sourceRunId: sent.run.id,
        routine: true,
        text: "Done.",
      },
      responder,
    );
    yield* a.service.tick;
    expect(link.requests.at(-1)?.replica?.requests).toEqual([]);
  }),
);

it.effect("cancel before captain dispatch releases both hosts and the unissued pin", () =>
  Effect.gen(function* () {
    const { a, b } = yield* setup;
    const ready = yield* Deferred.make<void>();
    const task = { role: "technical", task: "Review", clientRequestId: "cancel" } as const;
    const routing = yield* CaptainRouting.make.pipe(Effect.provide(a.ctx));
    const key = encodeActivity(["t3_captain", task.clientRequestId]);
    const fiber = yield* a.service
      .guard(
        homeThreadId,
        key,
        Effect.gen(function* () {
          yield* routing.select(
            { environmentId: primary, threadId: homeThreadId },
            task,
            false,
            null,
          );
          yield* Deferred.succeed(ready, undefined);
          return yield* Effect.never;
        }),
        { captainCall: true },
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(ready);
    yield* Fiber.interrupt(fiber);
    const owner = yield* a.restart;
    yield* owner.tick;
    expect((yield* owner.status).state).toBe("active");
    expect((yield* b.service.status).state).toBe("standby");
    expect(yield* a.sql`SELECT * FROM captain_routes`).toEqual([]);
    yield* owner.guard(homeThreadId, key, Effect.void);
  }),
);

it.effect("a lost captain reply can recover only at its pinned worker under the same owner", () =>
  Effect.gen(function* () {
    const { a, b } = yield* setup;
    const key = encodeActivity(["t3_captain", "lost"]);
    const options = { captainCall: true, captainTaskId: "lost" };
    const task = { role: "technical", task: "Review", clientRequestId: "lost" } as const;
    const routing = yield* CaptainRouting.make.pipe(Effect.provide(a.ctx));
    const actor = { environmentId: primary, threadId: homeThreadId };
    const select = routing.select(actor, task, false, null);
    const lost = select.pipe(
      Effect.andThen(CaptainRouting.dispatchStarted),
      Effect.andThen(Effect.fail("lost")),
    );
    yield* a.service.guard(homeThreadId, key, lost, options).pipe(Effect.flip);
    const owner = yield* a.restart;
    yield* owner
      .guard(homeThreadId, key, Effect.die("cannot reuse for a message"), { captainCall: true })
      .pipe(Effect.flip);
    yield* owner.guard(homeThreadId, key, Effect.fail("offline"), options).pipe(Effect.flip);
    expect((yield* owner.guard(homeThreadId, key, select, options)).environmentId).toBe(primary);
    yield* TestClock.adjust("35 seconds");
    yield* b.service.tick;
    expect(
      (yield* b.service.guard(homeThreadId, key, Effect.void, options).pipe(Effect.flip)).message,
    ).toContain("already reserved");
  }),
);

it.effect(
  "only the original Home can recover a missing worker receipt at the same destination",
  () =>
    Effect.gen(function* () {
      const { a, b } = yield* setup;
      const threadId = ThreadId.make("worker");
      yield* createWorker(b, threadId);
      const fleet = Context.get(
        yield* Layer.build(
          FleetService.layer.pipe(
            Layer.provide(Layer.succeedContext(b.ctx)),
            Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "lost-send" })),
          ),
        ),
        FleetService.FleetService,
      );
      const send = fleet.execute({
        actor: { environmentId: primary, threadId: homeThreadId },
        request: {
          op: "threads.send",
          input: { threadId, message: "Inspect", mode: "queue", clientRequestId: "sent" },
        },
      });
      const key = encodeActivity(["t3_thread_send", "sent"]);
      const same = { captainCall: false, retryTarget: encodeActivity([backup, threadId]) };
      yield* a.service
        .guard(homeThreadId, key, send.pipe(Effect.andThen(Effect.fail("lost"))), same)
        .pipe(Effect.flip);
      const owner = yield* a.restart;
      yield* owner
        .guard(homeThreadId, key, Effect.die("wrong thread"), { ...same, retryTarget: "other" })
        .pipe(Effect.flip);
      yield* owner.guard(homeThreadId, key, send, same);
      expect((yield* b.threads.getThreadRecords(threadId, ["runs"])).runs).toHaveLength(1);
      const decision = encodeActivity(["t3_pending_request", backup, threadId, "pending"]);
      yield* owner
        .guard(homeThreadId, decision, Effect.fail("An approval needs a decision."), same)
        .pipe(Effect.flip);
      yield* owner.guard(homeThreadId, decision, Effect.void, same);
      const refused = encodeActivity(["t3_pending_request", backup, threadId, "other"]);
      const response = { captainCall: false, pendingResponse: true };
      const offline = encodeActivity(["t3_pending_request", backup, threadId, "offline"]);
      const dropped = encodeActivity(["t3_pending_request", backup, threadId, "dropped"]);
      yield* owner
        .guard(homeThreadId, offline, Effect.fail("handshake failed"), response)
        .pipe(Effect.flip);
      yield* owner
        .guard(
          homeThreadId,
          dropped,
          CaptainRouting.dispatchStarted.pipe(Effect.andThen(Effect.fail("reply lost"))),
          response,
        )
        .pipe(Effect.flip);
      yield* owner
        .guard(
          homeThreadId,
          refused,
          Effect.fail(
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "An approval needs a decision.",
            }),
          ),
          response,
        )
        .pipe(Effect.flip);
      yield* TestClock.adjust("35 seconds");
      yield* b.service.tick;
      yield* b.service.guard(homeThreadId, refused, Effect.void, response);
      yield* b.service.guard(homeThreadId, offline, Effect.void, response);
      for (const request of [key, decision, refused, offline, dropped])
        yield* b.service
          .guard(homeThreadId, request, Effect.die("cannot replay after promotion"), same)
          .pipe(Effect.flip);
    }),
);
