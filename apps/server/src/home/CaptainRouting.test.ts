import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { CaptainReceiptsInput } from "@t3tools/contracts/captainRouting";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment } from "../peer/PeerLinks.testkit.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CaptainRouting from "./CaptainRouting.ts";

const descriptor = descriptorOf("local", "Here");
const here = descriptor.environmentId;
const home = { environmentId: here, threadId: ThreadId.make("home:current") };
const there = EnvironmentId.make("linked");
const link: PeerLinks.ListedPeer = {
  environmentId: there,
  label: "Worker",
  status: "reachable",
  supportsCaptainTasks: true,
  access: "full-access",
  linkedAt: DateTime.makeUnsafe(0),
  expiresAt: DateTime.makeUnsafe("2100-01-01T00:00:00Z"),
  urls: ["https://example.invalid"],
  lastError: null,
  lastReachedAt: null,
};
const layer = (links: () => PeerLinks.ListedPeer[]) =>
  Layer.effect(
    PeerLinks.PeerLinks,
    Effect.map(PeerLinks.PeerLinks, (peers) => ({ ...peers, list: Effect.sync(links) })),
  ).pipe(
    Layer.provideMerge(
      layerLinkingEnvironment(
        descriptor,
        undefined,
        undefined,
        ServerSettings.layerTest({ home: { threadId: home.threadId } }),
      ),
    ),
    Layer.merge(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(here),
      }),
    ),
  );

const task = { role: "technical", task: "Inspect changes", clientRequestId: "one" } as const;
const preferred = { environmentId: there, mode: "preferred" } as const;
const project = {
  role: "coordinator",
  projectId: ProjectId.make("project"),
  task: task.task,
  clientRequestId: "two",
} as const;
const runId = RunId.make("user-run");
const receipts = { homeThreadId: home.threadId, runIds: [runId] };
const validBatch = Schema.is(CaptainReceiptsInput);

it.effect(
  "defaults to local, fails closed with zero workers and checks the receiver even for remote Home",
  () =>
    Effect.gen(function* () {
      const routing = yield* CaptainRouting.make;
      expect((yield* routing.read()).workers).toEqual([
        { environmentId: here, label: "Here", mode: "enabled", eligible: true, online: true },
      ]);
      expect((yield* routing.select(home, task, true, null)).environmentId).toBe(here);
      yield* routing.configure({ coordinationOnly: true, workers: [] });
      const remoteHome = { ...home, environmentId: there };
      for (const input of [task, { ...task, environmentId: here }]) {
        expect(
          (yield* routing.select(home, input, true, null).pipe(Effect.flip)).message,
        ).toContain("coordination only");
      }
      expect((yield* CaptainRouting.requireWorker(remoteHome).pipe(Effect.flip)).message).toContain(
        "coordination only",
      );
      yield* routing.configure({
        coordinationOnly: false,
        workers: [{ environmentId: here, mode: "paused" }],
      });
      expect((yield* CaptainRouting.requireWorker(remoteHome).pipe(Effect.flip)).message).toContain(
        "paused",
      );
      yield* routing.configure({ coordinationOnly: false, workers: [] });
      yield* CaptainRouting.requireWorker(remoteHome);
    }).pipe(Effect.provide(layer(() => []))),
);

it.effect(
  "requires explicit current full-access links, keeps projects on their machine and respects policy",
  () => {
    let peer = link;
    return Effect.gen(function* () {
      const routing = yield* CaptainRouting.make;
      const explicit = { ...task, environmentId: there };
      expect((yield* routing.read()).workers[1]).toMatchObject({
        mode: "paused",
        eligible: false,
        online: true,
      });
      expect(
        (yield* routing.select(home, explicit, true, null).pipe(Effect.flip)).message,
      ).toContain("paused");
      yield* CaptainRouting.requireLink(here, link).pipe(Effect.flip);
      for (const workers of [
        [preferred, preferred],
        [{ ...preferred, environmentId: EnvironmentId.make("unknown") }],
      ]) {
        yield* routing.configure({ coordinationOnly: false, workers }).pipe(Effect.flip);
      }
      peer = { ...link, access: "auto" };
      expect(
        (yield* routing
          .configure({ coordinationOnly: true, workers: [preferred] })
          .pipe(Effect.flip)).message,
      ).toContain("full access");
      expect((yield* routing.read()).coordinationOnly).toBe(false);
      peer = link;
      yield* routing.configure({ coordinationOnly: false, workers: [preferred] });
      yield* CaptainRouting.requireLink(here, link);
      yield* routing.select(home, project, true, null).pipe(Effect.flip);
      yield* routing.select(home, explicit, false, null).pipe(Effect.flip);
      for (const unavailable of [
        { ...link, status: "expired" as const },
        { ...link, access: "read-only" as const },
        { ...link, supportsCaptainTasks: false },
        { ...link, linkedAt: DateTime.makeUnsafe(1) },
      ]) {
        peer = unavailable;
        yield* routing.select(home, explicit, true, null).pipe(Effect.flip);
      }
      yield* CaptainRouting.requireLink(here, peer).pipe(Effect.flip);
      expect((yield* routing.read()).workers[1]).toMatchObject({ mode: "paused", eligible: false });
    }).pipe(Effect.provide(layer(() => [peer])));
  },
);

it.effect(
  "keeps retries on one worker and records success once for the original user turn only",
  () => {
    let peer = link;
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const report = RunId.make("report");
      yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id,thread_id,ordinal,provider,status,requested_at,payload_json) VALUES
      (${runId},${home.threadId},1,'test','running','now','{"startedByUser":true}'),
      (${report},${home.threadId},2,'test','running','now','{"startedByUser":false}')`;
      const routing = yield* CaptainRouting.make;
      yield* routing.configure({ coordinationOnly: false, workers: [preferred] });
      const [first, concurrent] = yield* Effect.all(
        [routing.select(home, task, true, runId), routing.select(home, task, true, runId)],
        { concurrency: 2 },
      );
      expect(first.environmentId).toBe(there);
      expect(concurrent.environmentId).toBe(there);
      yield* first.accept({ captains: [] }).pipe(Effect.flip);
      peer = { ...link, status: "unreachable" };
      expect((yield* routing.read()).workers[1]).toMatchObject({ online: false, eligible: false });
      expect((yield* routing.select(home, task, true, report).pipe(Effect.flip)).message).toContain(
        "offline",
      );
      expect(
        (yield* routing.select(home, { ...task, clientRequestId: "other" }, true, report))
          .environmentId,
      ).toBe(here);
      expect(yield* routing.receipts(receipts)).toEqual({ items: [] });
      peer = link;
      const resumed = yield* CaptainRouting.make;
      yield* resumed.configure({
        coordinationOnly: false,
        workers: [{ ...preferred, mode: "paused" }],
      });
      yield* resumed.select(home, task, true, report).pipe(Effect.flip);
      yield* resumed.configure({
        coordinationOnly: false,
        workers: [{ ...preferred, mode: "enabled" }],
      });
      expect((yield* resumed.read()).workers[1]).toMatchObject({ online: true, eligible: true });
      const retry = yield* resumed.select(home, task, true, report);
      expect(retry.environmentId).toBe(there);
      yield* resumed.select(home, { ...task, environmentId: here }, true, runId).pipe(Effect.flip);
      const result = {
        threadId: ThreadId.make("technical"),
        name: "Technical",
        runId: RunId.make("delivery"),
        environmentId: there,
        delivery: "queued",
        projectId: project.projectId,
        link: "thread",
      };
      yield* retry.accept({ ...result, environmentId: here }).pipe(Effect.flip);
      yield* retry.accept(result);
      yield* retry.accept({ ...result, name: "renamed" });
      const automatic = yield* resumed.select(
        home,
        { ...task, clientRequestId: "other" },
        true,
        runId,
      );
      yield* automatic.accept({ ...result, environmentId: here });
      expect(yield* resumed.receipts({ ...receipts, runIds: [runId, report] })).toEqual({
        items: [
          {
            runId,
            environmentId: there,
            name: result.name,
            threadId: result.threadId,
            deliveryRunId: result.runId,
          },
        ],
      });
      expect(yield* resumed.receipts({ ...receipts, runIds: [] })).toEqual({ items: [] });
      const messageId = MessageId.make("home:prior:000001");
      yield* sql`UPDATE captain_routes SET home_run_id=NULL,imported_message_id=${messageId},origin_home_id='original' WHERE home_run_id=${runId}`;
      expect(yield* resumed.receipts({ ...receipts, importedMessageIds: [messageId] })).toEqual({
        items: [],
        imported: [
          {
            messageId,
            homeEnvironmentId: "original",
            environmentId: there,
            name: result.name,
            threadId: result.threadId,
            deliveryRunId: result.runId,
          },
        ],
      });
      for (const delivery of [result.runId, null]) {
        yield* sql`UPDATE captain_routes SET delivery_run_id=${delivery} WHERE request_id=${task.clientRequestId}`;
        expect(
          (yield* resumed.select(home, task, true, runId).pipe(Effect.flip)).message,
        ).toContain("previous Home");
      }
      expect(validBatch({ ...receipts, runIds: Array.from({ length: 101 }, () => runId) })).toBe(
        false,
      );
      yield* resumed
        .receipts({ ...receipts, homeThreadId: ThreadId.make("home:old") })
        .pipe(Effect.flip);
      expect(yield* sql`SELECT COUNT(*) AS count FROM captain_routes`).toEqual([{ count: 2 }]);
    }).pipe(Effect.provide(layer(() => [peer])));
  },
);

it.effect("does not create a project coordinator implicitly on a .245 upgrade", () =>
  Effect.gen(function* () {
    const routing = yield* CaptainRouting.make;
    expect((yield* Effect.result(routing.select(home, project, true, null)))._tag).toBe("Failure");
    const sql = yield* SqlClient.SqlClient;
    expect(yield* sql`SELECT * FROM captain_routes`).toEqual([]);
  }).pipe(Effect.provide(layer(() => [link]))),
);

it.effect(
  "routes both checkouts to one conversation and refuses a competing host, offline fallback or disabled route",
  () => {
    let peer = link;
    return Effect.gen(function* () {
      const routing = yield* CaptainRouting.make;
      yield* routing.configure({ coordinationOnly: false, workers: [preferred] });
      const local = { environmentId: here, projectId: project.projectId };
      const host = { environmentId: there, projectId: ProjectId.make("checkout") };
      const reservation = {
        key: "repo",
        host,
        members: [local, host],
        enabled: false,
        threadId: null,
      };
      const save = (coordinator: typeof reservation | typeof enabled) =>
        routing.configure({ homeThreadId: home.threadId, coordinator });
      const enabled = { ...reservation, enabled: true, threadId: ThreadId.make("captain:shared") };
      yield* save(reservation);
      yield* save({ ...reservation, host: local }).pipe(Effect.flip);
      yield* routing.select(home, project, true, null).pipe(Effect.flip);
      yield* save(enabled);
      const resumed = yield* CaptainRouting.make;
      expect((yield* resumed.read()).coordinators).toEqual([enabled]);
      for (const member of [local, host]) {
        const routed = yield* resumed.select(home, { ...project, ...member }, true, null);
        expect(routed.environmentId).toBe(there);
        expect(routed.coordinator).toEqual({
          projectId: host.projectId,
          threadId: enabled.threadId,
        });
      }
      yield* resumed.select(home, project, false, null).pipe(Effect.flip);
      yield* resumed
        .select(home, { ...project, environmentId: there }, true, null)
        .pipe(Effect.flip);
      peer = { ...link, status: "unreachable" };
      yield* resumed
        .select(home, { ...project, clientRequestId: "new" }, true, null)
        .pipe(Effect.flip);
      const disabled = (yield* save({ ...enabled, enabled: false })).coordinators![0]!;
      peer = link;
      // The second client's in-flight activation was based on the old reservation.
      expect((yield* Effect.result(save(enabled)))._tag).toBe("Failure");
      yield* resumed.select(home, project, true, null).pipe(Effect.flip);
      const recover = {
        homeThreadId: home.threadId,
        coordinator: { ...disabled, enabled: true, threadId: ThreadId.make("captain:replacement") },
        replacesThreadId: enabled.threadId,
      };
      yield* resumed
        .configure({ ...recover, replacesThreadId: ThreadId.make("wrong") })
        .pipe(Effect.flip);
      yield* resumed.configure(recover);
      yield* resumed.configure(recover);
      yield* save(enabled).pipe(Effect.flip);
      expect((yield* resumed.select(home, project, true, null)).coordinator?.threadId).toBe(
        recover.coordinator.threadId,
      );
    }).pipe(Effect.provide(layer(() => [peer])));
  },
);

it.effect("resolves the cold host identity before another clone can reserve the same repo", () =>
  Effect.gen(function* () {
    const routing = yield* CaptainRouting.make;
    yield* routing.configure({ coordinationOnly: false, workers: [preferred] });
    const host = { environmentId: here, projectId: project.projectId };
    const key = JSON.stringify(["repo", "github.com/example/app", ""]);
    const reservation = {
      key: JSON.stringify(["project", here, host.projectId]),
      host,
      members: [host],
      threadId: null,
      enabled: false,
    };
    const saved = yield* routing.configure(
      { homeThreadId: home.threadId, coordinator: reservation },
      {
        resolveKey: () => Effect.succeed(key),
      },
    );
    expect(saved.coordinators).toMatchObject([{ key, host }]);
    const other = { environmentId: there, projectId: ProjectId.make("late") };
    const competing = { ...reservation, key, host: other, members: [other] };
    yield* routing
      .configure({ homeThreadId: home.threadId, coordinator: competing })
      .pipe(Effect.flip);
    expect((yield* routing.read()).coordinators).toHaveLength(1);
  }).pipe(Effect.provide(layer(() => [link]))),
);

it.effect(
  "matches a legacy scoped reservation after Git identifies its host without changing the original chat",
  () =>
    Effect.gen(function* () {
      const routing = yield* CaptainRouting.make;
      yield* routing.configure({ coordinationOnly: false, workers: [preferred] });
      const host = { environmentId: here, projectId: project.projectId };
      const key = JSON.stringify(["repo", "github.com/example/app", ""]);
      const reservation = {
        key: JSON.stringify(["project", here, host.projectId]),
        host,
        members: [host],
        threadId: null,
        enabled: false,
      };
      const enabled = {
        ...reservation,
        enabled: true,
        threadId: ThreadId.make("captain:existing"),
      };
      yield* routing.configure({ homeThreadId: home.threadId, coordinator: reservation });
      yield* routing.configure({ homeThreadId: home.threadId, coordinator: enabled });
      const other = { environmentId: there, projectId: ProjectId.make("late") };
      const resolveKey = () => Effect.succeed(key);
      const resolved = yield* routing.select(
        home,
        { ...project, ...other },
        true,
        null,
        resolveKey,
      );
      expect(resolved.coordinator).toEqual({
        projectId: host.projectId,
        threadId: enabled.threadId,
      });
      const competing = { ...reservation, key, host: other, members: [other] };
      yield* routing
        .configure({ homeThreadId: home.threadId, coordinator: competing }, { resolveKey })
        .pipe(Effect.flip);
      expect((yield* routing.read()).coordinators).toEqual([enabled]);
    }).pipe(Effect.provide(layer(() => [link]))),
);
