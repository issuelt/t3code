import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CaptainActivityInput,
  CaptainActivityResult,
  CaptainConsultResult,
  CaptainListInput,
  CaptainListResult,
  CaptainSetInput,
} from "@t3tools/contracts/home";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import retiredPairs from "../persistence/ForkMigrations/020_RetiredCaptainPairs.ts";
import projectRoles from "../persistence/ForkMigrations/015_CaptainProjects.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import migrate from "../persistence/ForkMigrations/013_Captains.ts";
import appearance from "../persistence/ForkMigrations/014_HomeAppearance.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HttpClient from "effect/http/HttpClient";
import { layerEnvironmentAuth } from "../peer/PeerLinks.testkit.ts";
import * as HomeFailover from "./HomeFailover.ts";
import * as Captains from "./CaptainService.ts";

const isListInput = Schema.is(CaptainListInput);
const isActivityInput = Schema.is(CaptainActivityInput);
const decodeSet = Schema.decodeEffect(CaptainSetInput);
const encodeList = Schema.encodeEffect(CaptainListResult);
const decodeConsultation = Schema.decodeUnknownSync(Captains.LinkedConsultation);
const encodeConsultation = Schema.encodeSync(CaptainConsultResult);
const encodeActivity = Schema.encodeEffect(CaptainActivityResult);
const environmentId = EnvironmentId.make("captain-host");
const threadId = ThreadId.make("captain");
const home = { environmentId, threadId: ThreadId.make("home:one") };
const linkedHome = { ...home, environmentId: EnvironmentId.make("linked") };
const linkedScope = {
  homeEnvironmentId: linkedHome.environmentId,
  homeThreadId: linkedHome.threadId,
};
const captain = {
  name: "Library",
  job: "Check references",
  shape: "disk",
  color: "#abcdef",
  face: "pixel",
};
const request = { threadId, clientRequestId: "request", message: "private local question" };

const setup = (
  filename: string,
  remote?: Captains.CaptainService["Service"],
  here = environmentId,
  kinds: ReadonlyArray<"decision" | "private" | "result"> = [],
) => {
  const prompts: string[] = [];
  const link = { connected: true, dropReply: false, waiting: false };
  const instance = {
    enabled: true,
    textGeneration: {
      generateCaptainReply: ({ prompt }: { prompt: string }) => {
        prompts.push(prompt);
        return Effect.succeed({
          text: "reply " + prompts.length,
          kind: kinds[prompts.length - 1] ?? "private",
        });
      },
    },
  } as unknown as ProviderInstance;
  const layer = Captains.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.effectDiscard(
          Effect.andThen(
            Effect.andThen(Effect.andThen(migrate, appearance), projectRoles),
            retiredPairs,
          ),
        ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename }))),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(here),
        }),
        ServerSettings.layerTest({ home: { threadId: home.threadId } }),
        Layer.effect(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (registry) => ({
            ...registry,
            getInstance: () => Effect.succeed(instance),
          })),
        ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (threads) => ({
            ...threads,
            getThreadShell: (id) =>
              Effect.succeed(
                link.waiting
                  ? { ...liveThreadShell(id), status: "waiting" as const }
                  : liveThreadShell(id),
              ),
          })),
        ),
        Layer.succeed(PeerMcpClient.PeerMcpClient, {
          call: (input) => {
            expect(input.environmentId).toBe(linkedHome.environmentId);
            expect(input.tool).toBe("t3_captain_answer");
            expect(input.sender).toEqual({ environmentId: here, threadId, title: captain.name });
            if (!link.connected)
              return Effect.fail(
                new OrchestratorMcpFailure({ code: "orchestration_error", message: "offline" }),
              );
            if (!remote || !input.sender) return Effect.die("missing peer");
            return remote.answer(input.sender, decodeConsultation(input.arguments)).pipe(
              Effect.filterOrFail(
                () => !link.dropReply,
                () =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "reply lost",
                  }),
              ),
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
              ),
            );
          },
        }),
      ),
    ),
    Layer.provide(
      HomeFailover.layer.pipe(
        Layer.provide(layerEnvironmentAuth("captain-private-")),
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("Unexpected peer")),
          ),
        ),
      ),
    ),
    Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "captain-private" })),
  );
  return { layer, prompts, instance, link };
};

it.layer(NodeServices.layer)("Private consultations", (it) => {
  it.effect(
    "limits retired Home history to confirmed local receipt pairs without reactivating the sender",
    () =>
      Effect.gen(function* () {
        const service = yield* Captains.CaptainService;
        const settings = yield* ServerSettings.ServerSettingsService;
        const sql = yield* SqlClient.SqlClient;
        const input = { threadId, homeEnvironmentId: environmentId, homeThreadId: home.threadId };
        yield* service.set({ threadId, captain });
        yield* service.consult(home, request);
        yield* settings.updateSettings({
          home: { ...(yield* settings.getSettings).home, threadId: null },
        });
        yield* service.activity(input).pipe(Effect.flip);
        yield* sql`INSERT INTO retired_captain_pairs VALUES (${environmentId},${home.threadId},${threadId})`;
        expect((yield* service.activity(input)).items).toHaveLength(2);
        expect((yield* service.activity({ threadId })).items).toEqual([]);
        yield* service.activity({ ...input, threadId: ThreadId.make("other") }).pipe(Effect.flip);
        yield* service
          .activity({ ...input, homeThreadId: ThreadId.make("home:other") })
          .pipe(Effect.flip);
        yield* service.list(input).pipe(Effect.flip);
        yield* service.consult(home, request).pipe(Effect.flip);
      }).pipe(Effect.provide(setup(":memory:").layer)),
  );

  it.effect("upgrades existing captains and keeps their original history and revisions", () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const filename = dir + "/upgrade.sqlite";
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* migrate;
        yield* sql`INSERT INTO captains VALUES('captain','Existing','job','disk','red','pixel',1,7)`;
        yield* sql`INSERT INTO captain_messages(home_environment_id,home_thread_id,environment_id,thread_id,sender,kind,text,request_id,part)
          VALUES(${environmentId},${home.threadId},${environmentId},${threadId},'captain','decision','saved','home:a','reply')`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
      yield* Effect.gen(function* () {
        const service = yield* Captains.CaptainService;
        expect((yield* service.list()).captains).toMatchObject([
          {
            threadId,
            name: "Existing",
            role: "specialist",
            projectId: "project:mcp-test",
            pinned: false,
            status: "attention",
          },
        ]);
        expect((yield* service.activity({ threadId })).items).toMatchObject([{ text: "saved" }]);
        const sql = yield* SqlClient.SqlClient;
        expect(yield* sql`SELECT revision FROM captains`).toEqual([{ revision: 7 }]);
      }).pipe(Effect.provide(setup(filename).layer));
    }),
  );

  it.effect(
    "serializes duplicate calls, isolates pairs, and reopens the same history after restart",
    () =>
      Effect.gen(function* () {
        const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        const filename = dir + "/test.sqlite";
        const first = setup(filename);
        yield* Effect.gen(function* () {
          const service = yield* Captains.CaptainService;
          const defaults = {
            ...home,
            name: "Home",
            job: "Home",
            shape: "spark",
            color: "#ffd46a",
            face: "smile",
            status: "working",
          };
          expect(yield* service.list(linkedScope)).toEqual({ captains: [], home: defaults });
          const edit = yield* decodeSet({
            threadId: home.threadId,
            captain,
            homeAppearance: true,
          });
          const edited = yield* service.set(edit);
          expect(yield* encodeList(edited)).toEqual({
            captains: [],
            home: { ...home, ...captain, status: "working" },
          });
          const sql = yield* SqlClient.SqlClient;
          expect(yield* sql`SELECT thread_id FROM captains`).toEqual([]);
          yield* service.set({ threadId, captain, pinned: true });
          expect((yield* service.set({ threadId, captain })).captains[0]?.pinned).toBe(true);
          expect((yield* service.set({ threadId, captain, pinned: false })).captains).toEqual([
            {
              ...captain,
              environmentId,
              threadId,
              status: "working",
              role: "specialist",
              pinned: false,
              projectId: "project:mcp-test",
            },
          ]);
          const answers = yield* Effect.all(
            [service.consult(home, request), service.consult(home, request)],
            { concurrency: 2 },
          );
          expect(answers.map((answer) => encodeConsultation(answer))).toEqual([
            answers[0],
            answers[0],
          ]);
          expect(first.prompts).toHaveLength(1);
          expect(first.prompts[0]).toContain("You are captain");
          expect(first.prompts[0]).toContain(captain.job);
          yield* service.consult(home, { ...request, message: "conflicting" }).pipe(Effect.flip);
          yield* service.consult(linkedHome, { ...request, message: "other machine" });
          expect(first.prompts[1]).not.toContain(request.message);
          const other = ThreadId.make("other");
          yield* service.set({ threadId: other, captain });
          yield* service.consult(home, { ...request, threadId: other, message: "other captain" });
          expect(first.prompts[2]).not.toContain(request.message);
          expect(first.prompts[2]).not.toContain("other machine");
        }).pipe(Effect.provide(first.layer));
        const next = setup(filename);
        yield* Effect.gen(function* () {
          const service = yield* Captains.CaptainService;
          expect((yield* service.list()).home).toEqual({ ...home, ...captain, status: "working" });
          yield* service.consult(home, request);
          expect(next.prompts).toHaveLength(0);
          yield* service.consult(
            { environmentId, threadId },
            { clientRequestId: "request", message: "local follow up" },
          );
          expect(next.prompts[0]).toContain("You are Home");
          expect(next.prompts[0]).toContain(request.message);
          expect(next.prompts[0]).not.toContain("other machine");
          const activity = yield* service.activity({ threadId });
          expect((yield* encodeActivity(activity)).items).toHaveLength(4);
          expect(
            (yield* service.activity({ threadId, ...linkedScope })).items.map((r) => r.text),
          ).toEqual(["reply 2", "other machine"]);
          expect(
            (yield* service.activity({ threadId, before: activity.items[1]!.id })).items,
          ).toHaveLength(2);
          expect(
            (yield* service.set({ threadId, captain: null })).captains.map((row) => row.threadId),
          ).toEqual(["other"]);
          yield* service.consult(home, request).pipe(Effect.flip);
          expect(yield* service.activity({ threadId })).toEqual(activity);
        }).pipe(Effect.provide(next.layer));
      }),
  );

  it.effect("replays the same linked decision after a lost response and restart", () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const send = (drop: boolean) =>
        Effect.gen(function* () {
          const host = setup(dir + "/home.sqlite", undefined, linkedHome.environmentId, [
            "decision",
          ]);
          yield* Effect.gen(function* () {
            const remote = yield* Captains.CaptainService;
            const local = setup(dir + "/captain.sqlite", remote);
            local.link.dropReply = drop;
            yield* Effect.gen(function* () {
              const service = yield* Captains.CaptainService;
              yield* service.set({ threadId, captain });
              const ask = service.consult(
                { environmentId, threadId },
                { ...linkedScope, message: "confirm", clientRequestId: "same" },
              );
              if (drop) yield* ask.pipe(Effect.flip);
              else {
                expect(yield* ask).toMatchObject({ reply: { text: "reply 1", kind: "decision" } });
                expect((yield* service.list(linkedScope)).captains[0]?.status).toBe("attention");
                expect((yield* service.list()).captains[0]?.status).toBe("working");
              }
            }).pipe(Effect.provide(Layer.fresh(local.layer)));
            expect(host.prompts).toHaveLength(drop ? 1 : 0);
            if (!drop) {
              const question = {
                homeThreadId: linkedHome.threadId,
                clientRequestId: "same",
                name: captain.name,
                history: "different",
              };
              yield* remote.answer({ environmentId, threadId }, question).pipe(Effect.flip);
              expect(host.prompts).toHaveLength(0);
              const other = { environmentId, threadId: ThreadId.make("another-captain") };
              yield* Effect.all([remote.answer(other, question), remote.answer(other, question)], {
                concurrency: 2,
              });
              expect(host.prompts).toHaveLength(1);
              yield* remote.answer(
                { ...other, environmentId: EnvironmentId.make("another-host") },
                question,
              );
              expect(host.prompts).toHaveLength(2);
            }
          }).pipe(Effect.provide(host.layer));
        });
      yield* send(true);
      yield* send(false);
    }),
  );

  it.effect(
    "a captain can initiate and follow up through a return link without mixing in local Home",
    () =>
      Effect.gen(function* () {
        const remote = setup(":memory:", undefined, linkedHome.environmentId);
        yield* Effect.gen(function* () {
          const target = yield* Captains.CaptainService;
          const remoteSettings = yield* ServerSettings.ServerSettingsService;
          const local = setup(":memory:", target);
          yield* Effect.gen(function* () {
            const service = yield* Captains.CaptainService;
            yield* service.set({ threadId, captain });
            yield* service.consult(home, request);
            const toPeer = {
              ...linkedScope,
              clientRequestId: "a",
              message: "outbound",
            };
            local.link.connected = false;
            yield* service.consult({ environmentId, threadId }, toPeer).pipe(Effect.flip);
            expect(local.prompts).toHaveLength(1);
            expect(remote.prompts).toEqual([]);
            expect((yield* service.list()).captains[0]?.status).toBe("working");
            expect((yield* service.list(linkedScope)).captains[0]?.status).toBe("working");
            local.link.connected = true;
            const reply = yield* service.consult({ environmentId, threadId }, toPeer);
            expect(reply).toMatchObject({
              reply: { ...linkedScope, environmentId, threadId, sender: "home" },
            });
            expect(yield* service.consult({ environmentId, threadId }, toPeer)).toEqual(reply);
            expect((yield* service.list(linkedScope)).captains[0]?.status).toBe("working");
            expect(remote.prompts).toHaveLength(1);
            expect(remote.prompts[0]).toContain("outbound");
            expect(remote.prompts[0]).not.toContain(request.message);
            yield* service.consult(linkedHome, { ...request, message: "inbound" });
            expect(local.prompts[1]).toContain("outbound");
            expect(local.prompts[1]).not.toContain(request.message);
            yield* service.consult(
              { environmentId, threadId },
              { ...toPeer, clientRequestId: "b", message: "again" },
            );
            expect(remote.prompts[1]).toContain("inbound");
            expect(remote.prompts[1]).not.toContain(request.message);
            const log = yield* service.activity({ threadId, ...linkedScope });
            expect(log.items).toHaveLength(7);
            expect(log.items[0]).toMatchObject({
              sender: "home",
              kind: "private",
              text: "reply 2",
            });
            expect(log.items.filter((row) => row.text === "outbound")).toHaveLength(1);
            const fresh = ThreadId.make("home:fresh");
            yield* remoteSettings.updateSettings({
              home: { ...(yield* remoteSettings.getSettings).home, threadId: fresh },
            });
            const followUp = { ...toPeer, clientRequestId: "c", message: "new request" };
            yield* service.consult({ environmentId, threadId }, followUp).pipe(Effect.flip);
            expect(remote.prompts).toHaveLength(2);
            expect(local.prompts).toHaveLength(2);
            yield* service.consult(
              { environmentId, threadId },
              { ...followUp, homeThreadId: fresh },
            );
            expect(remote.prompts[2]).toContain("new request");
            expect(remote.prompts[2]).not.toContain("outbound");
            expect((yield* service.list(linkedScope)).captains[0]?.status).toBe("working");
            expect(
              (yield* service.list({ ...linkedScope, homeThreadId: fresh })).captains[0]?.status,
            ).toBe("working");
            expect((yield* service.activity({ threadId })).items).toHaveLength(2);
          }).pipe(Effect.provide(Layer.fresh(local.layer)));
        }).pipe(Effect.provide(remote.layer));
      }),
  );

  it.effect(
    "rejects the former Home after a fresh start or disable without switching to a linked Home",
    () => {
      const { layer, prompts } = setup(":memory:", undefined, environmentId, ["decision"]);
      return Effect.gen(function* () {
        const service = yield* Captains.CaptainService;
        const settings = yield* ServerSettings.ServerSettingsService;
        const original = (yield* settings.getSettings).home;
        const localScope = { homeEnvironmentId: environmentId, homeThreadId: home.threadId };
        const edit = { threadId: home.threadId, captain, homeAppearance: true } as const;
        yield* service.set(edit);
        yield* service.set({ threadId, captain });
        yield* service.consult(home, request);
        yield* service.consult(linkedHome, { ...request, message: "linked" });
        expect((yield* service.list(localScope)).captains[0]).toMatchObject({
          status: "attention",
          privateAttention: true,
          privateDecision: true,
        });
        for (const next of [ThreadId.make("home:new"), null]) {
          yield* settings.updateSettings({ home: { ...original, threadId: next } });
          const current = yield* service.list();
          expect(current.captains[0]?.status).toBe("working");
          expect(current.captains[0]?.privateAttention).toBeUndefined();
          if (next)
            expect(current.home).toMatchObject({ threadId: next, name: "Home", shape: "spark" });
          else expect(current.home).toBeNull();
          expect(yield* service.activity({ threadId })).toEqual({ items: [], next: null });
          yield* service.list(localScope).pipe(Effect.flip);
          yield* service.activity({ threadId, ...localScope }).pipe(Effect.flip);
          yield* service.consult(home, {}).pipe(Effect.flip);
          yield* service
            .consult(
              { environmentId, threadId },
              { ...localScope, clientRequestId: "stale", message: "stale" },
            )
            .pipe(Effect.flip);
          yield* service.set(edit).pipe(Effect.flip);
          expect(
            (yield* service.activity({ threadId, ...linkedScope })).items.map((row) => row.text),
          ).toEqual(["reply 2", "linked"]);
        }
        yield* service
          .consult({ environmentId, threadId }, { clientRequestId: "off", message: "off" })
          .pipe(Effect.flip);
        expect(prompts).toHaveLength(2);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("filters by both Home IDs before paging even when the other Home fills a page", () => {
    const { layer } = setup(":memory:");
    return Effect.gen(function* () {
      const service = yield* Captains.CaptainService;
      const other = { ...linkedHome, threadId: ThreadId.make("home:other") };
      yield* service.set({ threadId, captain });
      for (let i = 0; i < 26; i++) {
        const question = { ...request, clientRequestId: String(i) };
        yield* service.consult(linkedHome, question);
        yield* service.consult(other, { ...question, message: "other" });
      }
      const input = { threadId, ...linkedScope };
      const page = yield* service.activity(input);
      expect(page.items).toHaveLength(50);
      expect(page.next).toBe(page.items.at(-1)?.id);
      const tail = yield* service.activity({ ...input, before: page.next! });
      expect(tail.items).toHaveLength(2);
      expect(tail.next).toBeNull();
      for (const row of [...page.items, ...tail.items]) expect(row).toMatchObject(linkedScope);
      expect(yield* service.activity({ threadId })).toEqual({ items: [], next: null });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "keeps .245 private blockers inspectable without alerting a working or waiting Technical CoS",
    () => {
      const { layer, link } = setup(":memory:");
      return Effect.gen(function* () {
        const service = yield* Captains.CaptainService;
        const sql = yield* SqlClient.SqlClient;
        yield* service.set({ threadId, captain });
        yield* sql`UPDATE captains SET role='technical',pinned=1 WHERE thread_id=${threadId}`;
        for (const part of ["failure", "reply"]) {
          yield* sql`INSERT INTO captain_messages(home_environment_id,home_thread_id,environment_id,thread_id,sender,kind,text,request_id,part)
          VALUES(${environmentId},${home.threadId},${environmentId},${threadId},'captain','blocker','private error',${"home:" + part},${part})`;
        }
        for (const waiting of [false, true, false]) {
          link.waiting = waiting;
          const row = (yield* service.list()).captains[0];
          expect(row).toMatchObject({ role: "technical", status: "working" });
          expect(row?.privateAttention).toBeUndefined();
        }
        expect((yield* service.activity({ threadId })).items.map((i) => i.kind)).toEqual([
          "blocker",
          "blocker",
        ]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("keeps decisions open until that Home and captain report a result", () => {
    const { layer } = setup(":memory:", undefined, environmentId, [
      "decision",
      "private",
      "result",
      "private",
      "result",
    ]);
    return Effect.gen(function* () {
      const service = yield* Captains.CaptainService;
      yield* service.set({ threadId, captain });
      yield* service.consult(home, request);
      yield* service.consult(linkedHome, request);
      expect((yield* service.list()).captains[0]?.status).toBe("attention");
      expect((yield* service.list(linkedScope)).captains[0]?.status).toBe("working");
      expect(yield* service.consult(linkedHome, {})).toEqual({
        captains: [
          {
            ...captain,
            environmentId,
            threadId,
            status: "working",
            role: "specialist",
            pinned: false,
            projectId: "project:mcp-test",
          },
        ],
      });
      yield* service.consult(linkedHome, { ...request, clientRequestId: "done" });
      yield* service.consult(home, { ...request, clientRequestId: "update" });
      expect((yield* service.list()).captains[0]?.status).toBe("attention");
      yield* service.consult(home, { ...request, clientRequestId: "done" });
      expect((yield* service.list()).captains[0]?.status).toBe("working");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "rejects partial scopes, agent identity overrides and attempts to change Home's role",
    () => {
      const { layer, prompts } = setup(":memory:");
      return Effect.gen(function* () {
        const service = yield* Captains.CaptainService;
        yield* service.set({ threadId, captain });
        for (const partial of [
          { homeThreadId: linkedHome.threadId },
          { homeEnvironmentId: linkedHome.environmentId },
        ]) {
          expect(isListInput(partial)).toBe(false);
          expect(isActivityInput({ threadId, ...partial })).toBe(false);
          yield* service.list(partial).pipe(Effect.flip);
          yield* service.activity({ threadId, ...partial }).pipe(Effect.flip);
          yield* service
            .consult(
              { environmentId, threadId },
              { ...partial, message: "ambiguous", clientRequestId: "partial" },
            )
            .pipe(Effect.flip);
        }
        yield* service.consult(home, linkedScope).pipe(Effect.flip);
        yield* service.consult(linkedHome, { ...request, ...linkedScope }).pipe(Effect.flip);
        yield* service.consult(home, { ...request, threadId: home.threadId }).pipe(Effect.flip);
        yield* service.set({ threadId: home.threadId, captain: null }).pipe(Effect.flip);
        yield* service
          .set({ threadId: home.threadId, captain: null, homeAppearance: true })
          .pipe(Effect.flip);
        yield* service.set({ threadId, captain: null, homeAppearance: true }).pipe(Effect.flip);
        yield* service
          .set({ threadId, captain: { ...captain, name: "changed" }, homeAppearance: true })
          .pipe(Effect.flip);
        expect((yield* service.list()).captains).toMatchObject([{ threadId, name: captain.name }]);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE captains SET role='technical' WHERE thread_id=${threadId}`;
        const denied = yield* service
          .consult(linkedHome, {
            threadId,
            message: "remote",
            clientRequestId: "remote-technical",
          })
          .pipe(Effect.flip);
        expect(denied.message).toContain("Technical CoS belongs to the current Home");
        expect(prompts).toEqual([]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "refuses stale Home, noncaptains and Home promotion, keeps failed consultations inspectable",
    () => {
      const { layer, prompts, instance } = setup(":memory:");
      return Effect.gen(function* () {
        const service = yield* Captains.CaptainService;
        yield* service.set({ threadId: home.threadId, captain }).pipe(Effect.flip);
        yield* service
          .consult({ environmentId, threadId }, { message: "not a captain", clientRequestId: "a" })
          .pipe(Effect.flip);
        yield* service.set({ threadId, captain });
        yield* service
          .consult({ ...home, threadId: ThreadId.make("home:old") }, request)
          .pipe(Effect.flip);
        yield* service.consult({ ...linkedHome, threadId }, request).pipe(Effect.flip);
        expect(prompts).toHaveLength(0);
        expect((yield* service.activity({ threadId })).items).toEqual([]);
        Object.assign(instance, { enabled: false });
        yield* service.consult(home, request).pipe(Effect.flip);
        yield* service.consult(home, request).pipe(Effect.flip);
        expect((yield* service.activity({ threadId })).items.map((row) => row.kind)).toEqual([
          "blocker",
          "private",
        ]);
        expect((yield* service.list()).captains[0]?.status).toBe("working");
      }).pipe(Effect.provide(layer));
    },
  );
});
