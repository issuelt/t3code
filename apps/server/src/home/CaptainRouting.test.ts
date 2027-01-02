import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { HomeUnavailableError } from "@t3tools/contracts/home";
import { CaptainReceiptsInput, type CoordinatorRoute } from "@t3tools/contracts/captainRouting";
import * as DateTime from "effect/DateTime";
import type * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment } from "../peer/PeerLinks.testkit.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CaptainRouting from "./CaptainRouting.ts";
import * as HomeOwnership from "./HomeOwnership.ts";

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
      const coordHost = { environmentId: there, projectId: project.projectId };
      const remoteCoord = {
        key: "repo-link-check",
        host: coordHost,
        members: [coordHost],
        enabled: false,
        threadId: null,
      };
      const coordTask = { ...project, environmentId: there };
      const resolveKey = () => Effect.succeed(remoteCoord.key);
      expect((yield* routing.read()).workers[1]).toMatchObject({
        mode: "paused",
        eligible: false,
        online: true,
      });
      expect(
        (yield* routing.select(home, explicit, true, null).pipe(Effect.flip)).message,
      ).toContain("Technical CoS belongs to the current Home");
      yield* routing.configure({ coordinationOnly: false, workers: [preferred] });
      yield* routing.configure({ homeThreadId: home.threadId, coordinator: remoteCoord });
      yield* routing.configure({
        homeThreadId: home.threadId,
        coordinator: {
          ...remoteCoord,
          enabled: true,
          threadId: ThreadId.make("captain:link-check"),
        },
      });
      yield* routing.configure({
        coordinationOnly: false,
        workers: [{ ...preferred, mode: "paused" }],
      });
      expect(
        (yield* routing.select(home, coordTask, true, null, resolveKey).pipe(Effect.flip)).message,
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
      yield* routing.select(home, coordTask, false, null, resolveKey).pipe(Effect.flip);
      for (const unavailable of [
        { ...link, status: "expired" as const },
        { ...link, access: "read-only" as const },
        { ...link, supportsCaptainTasks: false },
        { ...link, linkedAt: DateTime.makeUnsafe(1) },
      ]) {
        peer = unavailable;
        yield* routing.select(home, coordTask, true, null, resolveKey).pipe(Effect.flip);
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
      const coordHost = { environmentId: there, projectId: project.projectId };
      const reservation = {
        key: "repo-retry-check",
        host: coordHost,
        members: [coordHost],
        enabled: false,
        threadId: null,
      };
      const coordinator = {
        ...reservation,
        enabled: true,
        threadId: ThreadId.make("captain:retry"),
      };
      const coordTask = { ...project, clientRequestId: "one", environmentId: there };
      const resolveKey = () => Effect.succeed(reservation.key);
      yield* routing.configure({ coordinationOnly: false, workers: [preferred] });
      yield* routing.configure({ homeThreadId: home.threadId, coordinator: reservation });
      yield* routing.configure({ homeThreadId: home.threadId, coordinator });
      const [first, concurrent] = yield* Effect.all(
        [
          routing.select(home, coordTask, true, runId, resolveKey),
          routing.select(home, coordTask, true, runId, resolveKey),
        ],
        { concurrency: 2 },
      );
      expect(first.environmentId).toBe(there);
      expect(concurrent.environmentId).toBe(there);
      yield* first.accept({ captains: [] }).pipe(Effect.flip);
      peer = { ...link, status: "unreachable" };
      expect((yield* routing.read()).workers[1]).toMatchObject({ online: false, eligible: false });
      expect(
        (yield* routing.select(home, coordTask, true, report, resolveKey).pipe(Effect.flip))
          .message,
      ).toContain("offline");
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
      yield* resumed.select(home, coordTask, true, report, resolveKey).pipe(Effect.flip);
      yield* resumed.configure({
        coordinationOnly: false,
        workers: [{ ...preferred, mode: "enabled" }],
      });
      expect((yield* resumed.read()).workers[1]).toMatchObject({ online: true, eligible: true });
      const retry = yield* resumed.select(home, coordTask, true, report, resolveKey);
      expect(retry.environmentId).toBe(there);
      yield* resumed
        .select(home, { ...task, clientRequestId: "one" }, true, runId)
        .pipe(Effect.flip);
      const result = {
        threadId: coordinator.threadId,
        name: "Coordinator",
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
        yield* sql`UPDATE captain_routes SET delivery_run_id=${delivery} WHERE request_id=${coordTask.clientRequestId}`;
        expect(
          (yield* resumed.select(home, coordTask, true, runId, resolveKey).pipe(Effect.flip))
            .message,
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

it.effect("reports only local evidence tied to the current Home and its active Technical CoS", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const current = (yield* (yield* ServerSettings.ServerSettingsService).getSettings).home;
    const read = HomeOwnership.forClient(sql, here, current, true);
    const technical = ThreadId.make("captain:original");
    for (const id of [home.threadId, technical]) {
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES (${id},'p','Home','test','full-access','default','now','now','{}')`;
    }
    yield* sql`INSERT INTO captains(thread_id,name,job,shape,color,face,active,revision,role,pinned,project_id)
      VALUES (${technical},'Custom','Custom','disk','blue','pixel',1,1,'technical',1,'p')`;
    yield* sql`INSERT INTO captain_workers(home_id,worker_id,mode) VALUES (${here},${there},'enabled')`;
    yield* sql`INSERT INTO captain_messages(home_environment_id,home_thread_id,environment_id,thread_id,sender,kind,text,request_id,part)
      VALUES (${here},${home.threadId},${there},${technical},'home','private','private','r','request')`;
    yield* sql`INSERT INTO home_appearance VALUES (${there},${home.threadId},'Name','Job','disk','blue','pixel'),
      (${here},'home:other','Name','Job','disk','blue','pixel')`;
    yield* sql`INSERT INTO captain_routes(home_id,thread_id,request_id,role,worker_id,home_run_id,delivery_thread_id,delivery_run_id)
      VALUES (${here},${home.threadId},'r','technical',${there},'run',${technical},'delivery')`;
    expect((yield* read).ownership).toMatchObject({
      threadId: home.threadId,
      established: false,
      technicalThreadId: technical,
      technicalDelivery: false,
    });
    yield* sql`INSERT INTO home_appearance VALUES (${here},${home.threadId},'Name','Job','disk','blue','pixel')`;
    expect((yield* read).ownership).toMatchObject({ established: true, technicalDelivery: false });
    yield* sql`DELETE FROM home_appearance`;
    yield* sql`UPDATE captain_routes SET worker_id=${here}, origin_home_id=${there}`;
    expect((yield* read).ownership?.established).toBe(false);
    yield* sql`UPDATE captain_routes SET origin_home_id=NULL,delivery_run_id=NULL`;
    expect((yield* read).ownership?.established).toBe(false);
    yield* sql`UPDATE captain_routes SET delivery_run_id='delivery'`;
    expect((yield* read).ownership).toMatchObject({ established: true, technicalDelivery: true });
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at='now' WHERE thread_id=${technical}`;
    expect((yield* read).ownership).toMatchObject({
      established: false,
      technicalThreadId: null,
      technicalDelivery: false,
    });
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at=NULL WHERE thread_id=${technical}`;
    yield* sql`UPDATE captain_routes SET delivery_run_id=NULL`;
    yield* sql`INSERT INTO project_coordinators(home_id,project_key,route_json)
      VALUES (${here},'k','{"enabled":false}')`;
    expect((yield* read).ownership).toMatchObject({ established: false, technicalDelivery: false });
    yield* sql`UPDATE project_coordinators SET route_json='{"enabled":true}' WHERE home_id=${here}`;
    expect((yield* read).ownership).toMatchObject({ established: true, technicalDelivery: false });
    yield* sql`DELETE FROM project_coordinators`;
    yield* sql`UPDATE captain_routes SET delivery_run_id='delivery'`;
    yield* sql`UPDATE captains SET active=0`;
    expect((yield* read).ownership).toMatchObject({ established: false, technicalThreadId: null });
    const explicit = {
      ...current,
      ownership: {
        threadId: home.threadId,
        explicit: true,
        established: true,
        technicalThreadId: technical,
      },
    };
    expect((yield* HomeOwnership.forClient(sql, here, explicit, false)).ownership).toBeUndefined();
    expect((yield* HomeOwnership.forClient(sql, here, explicit, true)).ownership?.explicit).toBe(
      true,
    );
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at='now' WHERE thread_id=${home.threadId}`;
    expect((yield* HomeOwnership.forClient(sql, here, explicit, true)).ownership).toBeUndefined();
  }).pipe(Effect.provide(layer(() => [link]))),
);

it.effect(
  "keeps the personal Technical CoS on Home, including for legacy Homes without profiles or appearance",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const routing = yield* CaptainRouting.make;
      yield* routing.configure({ coordinationOnly: false, workers: [preferred] });
      expect((yield* routing.select(home, task, true, null)).environmentId).toBe(here);
      yield* routing
        .select(home, { ...task, environmentId: there, clientRequestId: "redirect" }, true, null)
        .pipe(Effect.flip);
      yield* sql`INSERT INTO captain_routes(home_id,thread_id,request_id,role,project_id,worker_id,home_run_id)
        VALUES (${here},${home.threadId},'legacy-pin','technical',NULL,${there},NULL)`;
      expect(
        (yield* routing.select(home, { ...task, clientRequestId: "legacy-pin" }, true, null))
          .environmentId,
      ).toBe(there);
      yield* routing.configure({ coordinationOnly: true, workers: [preferred] });
      expect(
        (yield* routing
          .select(home, { ...task, clientRequestId: "paused" }, true, null)
          .pipe(Effect.flip)).message,
      ).toContain("coordination only");
      expect(yield* sql`SELECT request_id FROM captain_routes ORDER BY request_id`).toEqual([
        { request_id: "legacy-pin" },
        { request_id: "one" },
      ]);
    }).pipe(Effect.provide(layer(() => [link]))),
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
      const resolveKey = (ref: typeof host) =>
        Effect.succeed(
          [local, host].some(
            (m) => m.environmentId === ref.environmentId && m.projectId === ref.projectId,
          )
            ? reservation.key
            : undefined,
        );
      const save = (coordinator: typeof reservation | typeof enabled) =>
        routing.configure({ homeThreadId: home.threadId, coordinator });
      const enabled = { ...reservation, enabled: true, threadId: ThreadId.make("captain:shared") };
      yield* save(reservation);
      yield* save({ ...reservation, host: local }).pipe(Effect.flip);
      yield* routing.select(home, project, true, null, resolveKey).pipe(Effect.flip);
      yield* save(enabled);
      const resumed = yield* CaptainRouting.make;
      expect((yield* resumed.read()).coordinators).toEqual([enabled]);
      for (const member of [local, host]) {
        const routed = yield* resumed.select(
          home,
          { ...project, ...member },
          true,
          null,
          resolveKey,
        );
        expect(routed.environmentId).toBe(there);
        expect(routed.coordinator).toEqual({
          projectId: host.projectId,
          threadId: enabled.threadId,
        });
      }
      yield* resumed.select(home, project, false, null, resolveKey).pipe(Effect.flip);
      yield* resumed
        .select(home, { ...project, environmentId: there }, true, null, resolveKey)
        .pipe(Effect.flip);
      peer = { ...link, status: "unreachable" };
      yield* resumed
        .select(home, { ...project, clientRequestId: "new" }, true, null, resolveKey)
        .pipe(Effect.flip);
      const disabled = (yield* save({ ...enabled, enabled: false })).coordinators![0]!;
      peer = link;
      // The second client's in-flight activation was based on the old reservation.
      expect((yield* Effect.result(save(enabled)))._tag).toBe("Failure");
      yield* resumed.select(home, project, true, null, resolveKey).pipe(Effect.flip);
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
      expect(
        (yield* resumed.select(home, project, true, null, resolveKey)).coordinator?.threadId,
      ).toBe(recover.coordinator.threadId);
      const moved = { ...reservation, host: local, key: "other", members: [local] };
      const updated = yield* resumed.configure(
        { homeThreadId: home.threadId, coordinator: moved },
        { resolveKey: () => Effect.succeed(moved.key) },
      );
      expect(updated.coordinators).toHaveLength(2);
      expect(updated.coordinators).toContainEqual(recover.coordinator);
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
    const activation = {
      ...reservation,
      key,
      enabled: true,
      threadId: ThreadId.make("captain:stale"),
    };
    yield* routing
      .configure(
        { homeThreadId: home.threadId, coordinator: activation },
        { resolveKey: () => Effect.succeed("different") },
      )
      .pipe(Effect.flip);
    const failed = { ...host, projectId: ProjectId.make("missing") };
    yield* routing
      .configure(
        {
          homeThreadId: home.threadId,
          coordinator: {
            ...reservation,
            key: JSON.stringify(["project", here, failed.projectId]),
            host: failed,
            members: [failed],
          },
        },
        { resolveKey: () => Effect.undefined },
      )
      .pipe(Effect.flip);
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
      expect((yield* routing.read()).coordinators).toEqual([{ ...enabled, key }]);
    }).pipe(Effect.provide(layer(() => [link]))),
);

it.effect("binds a verified folder to its first remote without forking on a clone", () =>
  Effect.gen(function* () {
    const routing = yield* CaptainRouting.make;
    yield* routing.configure({ coordinationOnly: false, workers: [preferred] });
    const host = { environmentId: there, projectId: project.projectId };
    const clone = { environmentId: here, projectId: ProjectId.make("clone") };
    const scoped = JSON.stringify(["project", there, host.projectId]);
    const key = JSON.stringify(["repo", "github.com/example/app", ""]);
    let remote = scoped;
    const resolveKey = (ref: typeof host) =>
      Effect.succeed(ref.environmentId === there ? remote : key);
    const reservation = { key: scoped, host, members: [host], enabled: false, threadId: null };
    const active = { ...reservation, enabled: true, threadId: ThreadId.make("captain:original") };
    const configure = (coordinator: CoordinatorRoute) =>
      routing.configure({ homeThreadId: home.threadId, coordinator }, { resolveKey });
    yield* configure(reservation);
    yield* configure(active);
    expect((yield* routing.read()).coordinators?.[0]?.verifiedFolder).toBe(true);
    remote = key;
    const other = { ...reservation, key, host: clone, members: [clone] };
    // A reachable host with an unconfirmed remote may already own this clone.
    yield* routing
      .configure(
        { homeThreadId: home.threadId, coordinator: other },
        {
          resolveKey: (ref) =>
            ref.environmentId === there
              ? Effect.fail(new HomeUnavailableError({ message: "Git unavailable" }))
              : resolveKey(ref),
        },
      )
      .pipe(Effect.flip);
    yield* configure(other).pipe(Effect.flip);
    for (const ref of [clone, host]) {
      const result = yield* routing.select(home, { ...project, ...ref }, true, null, resolveKey);
      expect(result.coordinator).toEqual({ projectId: host.projectId, threadId: active.threadId });
    }
    yield* configure(other).pipe(Effect.flip);
    const [bound] = (yield* routing.read()).coordinators!;
    expect(bound).toMatchObject({ ...active, key });
    // A phone with the original scoped key can still turn the coordinator off.
    const disabled = yield* configure({ ...active, enabled: false });
    expect(disabled.coordinators).toEqual([{ ...active, key, enabled: false, revision: 1 }]);
    yield* configure({ ...active, revision: 1 });
    remote = JSON.stringify(["repo", "github.com/other/app", ""]);
    yield* routing.select(home, { ...project, ...host }, true, null, resolveKey).pipe(Effect.flip);
    yield* routing.select(home, { ...project, ...clone }, true, null, resolveKey).pipe(Effect.flip);
    expect((yield* routing.read()).coordinators).toEqual([{ ...active, key, revision: 1 }]);
  }).pipe(Effect.provide(layer(() => [link]))),
);

it.effect(
  "requires a scoped confirmation for an offline folder and never redirects it on a conflicting rejoin",
  () => {
    let peer = link;
    return Effect.gen(function* () {
      const routing = yield* CaptainRouting.make;
      yield* routing.configure({ coordinationOnly: false, workers: [preferred] });
      const folder = { environmentId: there, projectId: ProjectId.make("folder") };
      const scoped = JSON.stringify(["project", there, folder.projectId]);
      const key = JSON.stringify(["repo", "github.com/example/app", ""]);
      const host = { environmentId: here, projectId: project.projectId };
      const resolveKey = (ref: typeof host) =>
        ref.environmentId === here
          ? Effect.succeed(key)
          : peer.status === "reachable"
            ? Effect.succeed(scoped)
            : Effect.fail(new HomeUnavailableError({ message: "offline" }));
      const reserve = (host: typeof folder, key: string) => ({
        homeThreadId: home.threadId,
        coordinator: { key, host, members: [host], enabled: false, threadId: null },
      });
      const initial = reserve(folder, scoped);
      yield* routing.configure(initial, { resolveKey });
      const active = {
        ...initial.coordinator,
        enabled: true,
        threadId: ThreadId.make("captain:folder"),
      };
      yield* routing.configure({ ...initial, coordinator: active }, { resolveKey });
      peer = { ...link, status: "unreachable" };
      yield* routing
        .select(home, { ...project, ...folder }, true, null, resolveKey)
        .pipe(Effect.flip);
      const input = reserve(host, key);
      const refusal = yield* routing.configure(input, { resolveKey }).pipe(Effect.flip);
      expect(refusal.offlineConfirmation).toBeTruthy();
      expect(refusal.message).toContain(link.label);
      expect((yield* routing.read()).coordinators).toHaveLength(1);
      const other = { ...host, projectId: ProjectId.make("other") };
      yield* routing
        .configure(
          { ...reserve(other, key), offlineConfirmation: refusal.offlineConfirmation! },
          { resolveKey },
        )
        .pipe(Effect.flip);
      const next = yield* routing.configure(
        { ...input, offlineConfirmation: refusal.offlineConfirmation! },
        { resolveKey },
      );
      expect(next.coordinators).toHaveLength(2);
      expect(next.coordinators).toContainEqual(expect.objectContaining(active));
      const separate = {
        ...input.coordinator,
        enabled: true,
        threadId: ThreadId.make("captain:separate"),
      };
      yield* routing.configure({ ...input, coordinator: separate }, { resolveKey });
      expect(
        (yield* routing.select(
          home,
          { ...project, ...host, clientRequestId: "separate" },
          true,
          null,
          resolveKey,
        )).coordinator?.threadId,
      ).toBe(separate.threadId);
      peer = link;
      const conflict = () => Effect.succeed(key);
      yield* routing
        .select(home, { ...project, ...folder }, true, null, conflict)
        .pipe(Effect.flip);
      yield* routing
        .configure({ ...initial, coordinator: active }, { resolveKey: conflict })
        .pipe(Effect.flip);
      expect(
        (yield* routing.select(home, { ...project, ...folder }, true, null, resolveKey)).coordinator
          ?.threadId,
      ).toBe(active.threadId);
      peer = { ...link, status: "unreachable" };
      yield* routing.configure(
        { ...initial, coordinator: { ...active, enabled: false } },
        { resolveKey },
      );
      yield* routing
        .configure({ ...initial, coordinator: active }, { resolveKey })
        .pipe(Effect.flip);
    }).pipe(Effect.provide(layer(() => [peer])));
  },
);

it.effect("ignores an archived scoped project when reserving an unrelated Git coordinator", () =>
  Effect.gen(function* () {
    const routing = yield* CaptainRouting.make;
    yield* routing.configure({ coordinationOnly: false, workers: [preferred] });
    const host = { environmentId: there, projectId: project.projectId };
    const old = { environmentId: there, projectId: ProjectId.make("archived") };
    const reservation = {
      key: JSON.stringify(["project", there, old.projectId]),
      host: old,
      members: [old],
      enabled: false,
      threadId: null,
    };
    yield* routing.configure({ homeThreadId: home.threadId, coordinator: reservation });
    const key = JSON.stringify(["repo", "github.com/example/app", ""]);
    const peers: PeerMcpClient.PeerMcpClient["Service"] = {
      call: (input) => {
        const id = input.arguments.projectId;
        return Effect.succeed({
          id,
          title: "App",
          workspaceRoot: "/work",
          scripts: [],
          defaultModelSelection: null,
          deletedAt: null,
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:00.000Z",
          archivedAt: id === "archived" ? "2026-10-02T00:00:00.000Z" : null,
          repositoryIdentity:
            id === "archived"
              ? null
              : {
                  canonicalKey: "github.com/example/app",
                  rootPath: "/work",
                  locator: {
                    source: "git-remote" as const,
                    remoteName: "origin",
                    remoteUrl: "https://github.com/example/app.git",
                  },
                },
        });
      },
    };
    const next = yield* routing.configure(
      { homeThreadId: home.threadId, coordinator: { ...reservation, key, host, members: [host] } },
      {
        resolveKey: (ref) =>
          CaptainRouting.resolveProjectKey(
            undefined,
            peers,
            { ...home, title: "Home" },
            { runtimeMode: "full-access", interactionMode: "default" },
            ref,
          ),
      },
    );
    expect(next.coordinators).toHaveLength(2);
  }).pipe(Effect.provide(layer(() => [link]))),
);

it.effect("isolates the same repository in two unlinked T3 databases", () =>
  Effect.gen(function* () {
    const first = yield* CaptainRouting.make.pipe(
      Effect.provide(yield* Layer.build(layer(() => []))),
    );
    const second = yield* CaptainRouting.make.pipe(
      Effect.provide(yield* Layer.build(layer(() => []))),
    );
    const host = { environmentId: here, projectId: project.projectId };
    const choice = {
      key: JSON.stringify(["repo", "github.com/example/app", ""]),
      host,
      members: [host],
      enabled: false,
      threadId: null,
    };
    const resolveKey = () => Effect.succeed(choice.key);
    for (const [routing, id] of [
      [first, "one"],
      [second, "two"],
    ] as const) {
      expect((yield* routing.read()).coordinators).toEqual([]);
      yield* routing.configure(
        { homeThreadId: home.threadId, coordinator: choice },
        { resolveKey },
      );
      yield* routing.configure(
        {
          homeThreadId: home.threadId,
          coordinator: { ...choice, enabled: true, threadId: ThreadId.make(id) },
        },
        { resolveKey },
      );
    }
    expect(
      (yield* first.select(home, project, false, null, resolveKey)).coordinator?.threadId,
    ).toBe("one");
    expect(
      (yield* second.select(home, project, false, null, resolveKey)).coordinator?.threadId,
    ).toBe("two");
  }).pipe(Effect.scoped),
);
