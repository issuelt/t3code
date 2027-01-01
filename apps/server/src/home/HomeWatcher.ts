/**
 * Tracks completions, failures, questions and approvals for watched threads,
 * here and on linked environments. This server's threads are read again when they change. A
 * linked environment cannot tell this one, so while Home watches anything there its thread
 * list is read on every `LinkedLookTicks` tick, every 15 seconds.
 */
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FleetRequestsListResult } from "@t3tools/contracts/home";
import type { HomeSettings, HomeWatch } from "@t3tools/contracts/homeSettings";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadListInput,
  OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadListRow,
} from "@t3tools/contracts/orchestratorMcp";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as SqlClient from "effect/sql/SqlClient";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import { encodeActivity, expireActivity } from "./homeDelivery.ts";
import * as HomeRemoteRequests from "./HomeRemoteRequests.ts";
import * as HomeService from "./HomeService.ts";
import {
  diffWatchedThreads,
  type HomeWatchEvent,
  homeWatchKey,
  type ListedRequests,
  listViews,
  shellViews,
  type WatchedThreadState,
  type WatchedThreadView,
} from "./homeWatch.ts";

/** Pages read per linked environment and look; threads past them go unwatched there. */
const MAX_PAGES = 10;

/** When linked environments' threads are read again; tests drive it by hand. */
export const LinkedLookTicks = Context.Reference<Stream.Stream<void>>(
  "t3/home/HomeWatcher/LinkedLookTicks",
  { defaultValue: () => Stream.tick(Duration.seconds(15)) },
);

/** How long changes gather before Home is woken with all of them; tests gather none. */
export const GatherDelay = Context.Reference<Duration.Duration>("t3/home/HomeWatcher/GatherDelay", {
  defaultValue: () => Duration.millis(1_500),
});

export class HomeWatcher extends Context.Service<
  HomeWatcher,
  {
    /** Watches until the scope closes. Does nothing while Home is off. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/home/HomeWatcher") {}

// Their toolkits route Home's calls through this module's services, so they are described here.
const RemoteThreadListTool = Tool.make("t3_thread_list", {
  parameters: OrchestratorMcpThreadListInput,
  success: OrchestratorMcpThreadListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});
const RemotePendingRequestTool = Tool.make("t3_pending_request", {
  parameters: Schema.Struct({ action: Schema.Literal("list"), threadId: ThreadId }),
  success: FleetRequestsListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

/** Events that can change what a thread shows Home. */
const changesWatchedThread = (event: OrchestrationV2DomainEvent) => {
  switch (event.type) {
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.metadata-updated":
    case "run.created":
    case "run.updated":
    case "runtime-request.updated":
    case "subagent.updated":
    // Background work that holds a completed run back can end with only these or a turn item.
    case "provider-thread.updated":
    case "thread.pull-request-link-updated":
    case "thread.pull-request-synced":
      return true;
    case "turn-item.updated":
      return turnItemUpdateCanEndBackgroundWork(event.payload);
    default:
      return false;
  }
};

const sameWatches = (left: ReadonlyArray<HomeWatch>, right: ReadonlyArray<HomeWatch>) =>
  left.length === right.length &&
  left.every(
    (watch, index) =>
      watch.environmentId === right[index]!.environmentId &&
      watch.threadId === right[index]!.threadId &&
      watch.reason === right[index]!.reason,
  );

const watchesIn = (home: HomeSettings, environmentId: EnvironmentId) =>
  home.watchAll || home.watches.some((watch) => watch.environmentId === environmentId);

interface Watching {
  readonly home: HomeSettings;
  readonly homeThreadId: ThreadId;
  /** Existing watches reconcile events missed while the server was offline. */
  readonly known: ReadonlySet<string>;
}

const cursor = Schema.fromJsonString(
  Schema.Struct({
    threadId: ThreadId,
    title: Schema.String,
    attention: Schema.NullOr(Schema.Array(Schema.String)),
    completion: Schema.NullOr(RunId),
    ended: Schema.Boolean,
    launchSeen: Schema.Boolean,
  }),
);
const decodeCursor = Schema.decodeUnknownEffect(cursor);
const encodeCursor = Schema.encodeEffect(cursor);
const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const home = yield* HomeService.HomeService;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const hereId = (yield* environment.getDescriptor).environmentId;
  const linkedLookTicks = yield* LinkedLookTicks;
  const gatherDelay = yield* GatherDelay;

  // What each environment's watched threads showed last, and what each waiting thread there
  // listed until it changes. Both are forgotten when Home is turned off.
  const previous = new Map<EnvironmentId, ReadonlyMap<ThreadId, WatchedThreadState>>();
  const stored = yield* sql<{
    environment_id: string;
    state: string;
  }>`SELECT environment_id,state FROM home_watch_cursors`.pipe(Effect.orDie);
  const restored = new Map<EnvironmentId, Map<ThreadId, WatchedThreadState>>();
  for (const row of stored) {
    const id = EnvironmentId.make(row.environment_id);
    const state = yield* decodeCursor(row.state).pipe(Effect.orDie);
    const states = restored.get(id) ?? new Map<ThreadId, WatchedThreadState>();
    // Earlier versions could baseline a pending manual approval without reporting it.
    // Recheck only missing receipts against the next live sample.
    const attention = state.attention;
    if (attention?.some((key) => key.startsWith("approval:"))) {
      const reported = yield* sql<{
        key: string;
      }>`SELECT value AS key FROM json_each(${encodeActivity(attention)})
        WHERE value NOT LIKE 'approval:%' OR EXISTS (
          SELECT 1 FROM home_delivery_keys WHERE id='activity:' || json_array(${id},${state.threadId},'approval',value)
        )`.pipe(Effect.orDie);
      states.set(state.threadId, { ...state, attention: reported.map((row) => row.key) });
    } else states.set(state.threadId, state);
    restored.set(id, states);
  }
  for (const [id, states] of restored) previous.set(id, states);
  restored.clear();
  const persist = Effect.fn("HomeWatcher.persist")(function* (before: typeof previous) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const [env, states] of previous) {
          for (const [id, state] of states) {
            const old = before.get(env)?.get(id);
            if (
              old &&
              old.completion === state.completion &&
              old.ended === state.ended &&
              old.launchSeen === state.launchSeen &&
              old.title === state.title &&
              old.attention?.length === state.attention?.length &&
              !state.attention?.some((key, i) => old.attention?.[i] !== key)
            )
              continue;
            // Keep answers final even when a link disappears and its cursor is removed.
            for (const key of old?.attention ?? []) {
              if (!state.ended && state.attention?.includes(key)) continue;
              const kind = key.split(":")[0];
              if (kind !== "approval" && kind !== "question") continue;
              yield* sql`UPDATE home_activity SET payload_json=json_set(payload_json,'$.reviewed',1)
                WHERE id=json_array(${env},${id},${kind},${key})`;
            }
            const value = yield* encodeCursor(state);
            yield* sql`INSERT OR REPLACE INTO home_watch_cursors(environment_id,thread_id,state) VALUES(${env},${id},${value})`;
          }
        }
        for (const [env, states] of before)
          for (const id of states.keys()) {
            if (!previous.get(env)?.has(id))
              yield* sql`DELETE FROM home_watch_cursors WHERE environment_id=${env} AND thread_id=${id}`;
          }
      }),
    );
  });
  const listedRequests = new Map<string, { readonly updatedAt: string } & ListedRequests>();
  let known: ReadonlySet<string> | undefined;

  /** Home and its watches, or None while Home is off. */
  const watching = Effect.gen(function* () {
    const current = (yield* settings.getSettings).home;
    if (current.threadId === null) {
      previous.clear();
      listedRequests.clear();
      known = undefined;
      return Option.none<Watching>();
    }
    const active = new Set(
      current.watches.map((watch) => homeWatchKey(watch.environmentId, watch.threadId)),
    );
    known = known === undefined ? active : new Set([...known].filter((key) => active.has(key)));
    return Option.some<Watching>({ home: current, homeThreadId: current.threadId, known });
  });

  const diff = (
    environmentId: EnvironmentId,
    label: string | undefined,
    looked: { readonly views: ReadonlyArray<WatchedThreadView>; readonly complete: boolean },
    current: Watching,
  ) => {
    const { next, events } = diffWatchedThreads({
      environmentId,
      label,
      previous: previous.get(environmentId) ?? new Map(),
      ...looked,
      home: current.home,
      knownWatchKeys: current.known,
    });
    previous.set(environmentId, next);
    return events;
  };

  const lookHere = Effect.fn("HomeWatcher.lookHere")(function* (current: Watching) {
    if (!watchesIn(current.home, hereId)) {
      previous.delete(hereId);
      return [];
    }
    // A watched thread a settle or archive took out of this list has ended.
    const snapshot = yield* threads.getShellSnapshot({ location: "active", unsettledOnly: true });
    const { label } = yield* environment.getDescriptor;
    return diff(hereId, label, { views: shellViews(snapshot.threads), complete: true }, current);
  });

  const listThere = Effect.fn("HomeWatcher.listThere")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
  ) {
    const items: Array<OrchestratorMcpThreadListRow> = [];
    let cursor: number | null = 0;
    for (let page = 0; cursor !== null && page < MAX_PAGES; page += 1) {
      const listed: OrchestratorMcpThreadListResult = yield* forwarding.call(
        scope,
        RemoteThreadListTool,
        environmentId,
        { allProjects: true, settled: false, includeSubagents: true, limit: 100, cursor },
      );
      items.push(...listed.threads);
      cursor = listed.nextCursor;
    }
    const requests = new Map<ThreadId, ListedRequests>();
    const used = new Set<string>();
    for (const item of items) {
      if (item.status !== "waiting") continue;
      const key = homeWatchKey(environmentId, item.threadId);
      used.add(key);
      const cached = listedRequests.get(key);
      if (cached?.updatedAt === item.updatedAt) {
        requests.set(item.threadId, cached);
        continue;
      }
      const listed = yield* forwarding.call(scope, RemotePendingRequestTool, environmentId, {
        action: "list",
        threadId: item.threadId,
      });
      const entry = {
        updatedAt: item.updatedAt,
        questions: listed.requestIds,
        approvals: listed.approvalRequestIds ?? [],
      };
      listedRequests.set(key, entry);
      requests.set(item.threadId, entry);
    }
    const prefix = homeWatchKey(environmentId, "");
    for (const key of listedRequests.keys()) {
      if (key.startsWith(prefix) && !used.has(key)) listedRequests.delete(key);
    }
    const captains = new Set(items.filter((item) => item.captain).map((item) => item.threadId));
    return { views: listViews(items, requests), complete: cursor === null, captains };
  });

  const lookThere = Effect.fn("HomeWatcher.lookThere")(function* (current: Watching) {
    const named =
      links.disabled === undefined ? yield* links.names.pipe(Effect.orElseSucceed(() => [])) : [];
    const watched = named.filter(
      (link) => link.environmentId !== hereId && watchesIn(current.home, link.environmentId),
    );
    for (const environmentId of previous.keys()) {
      if (environmentId === hereId || watched.some((link) => link.environmentId === environmentId))
        continue;
      // Unlinking is not an answer. Compare the first complete look on reconnect to the last one.
      if (!watchesIn(current.home, environmentId)) previous.delete(environmentId);
      const prefix = homeWatchKey(environmentId, "");
      for (const key of listedRequests.keys())
        if (key.startsWith(prefix)) listedRequests.delete(key);
    }
    if (watched.length === 0) return [];
    const scope = yield* HomeRemoteRequests.homeCallScope(threads, hereId, current.homeThreadId);
    if (scope === undefined) return [];
    const events: Array<HomeWatchEvent> = [];
    for (const link of watched) {
      // An environment that does not answer proves nothing about its threads: they keep the
      // state last seen until it answers again.
      const looked = yield* listThere(scope, link.environmentId).pipe(
        Effect.tapError((cause) =>
          Effect.logDebug("Home could not read a linked environment's threads", {
            environmentId: link.environmentId,
            cause,
          }),
        ),
        Effect.option,
      );
      if (Option.isSome(looked))
        events.push(
          ...diff(link.environmentId, link.label, looked.value, current).map((event) =>
            looked.value.captains.has(event.threadId) ? { ...event, captain: true } : event,
          ),
        );
    }
    return events;
  });

  const report = (events: ReadonlyArray<HomeWatchEvent>, observed: HomeSettings) =>
    home.report({ events, observed }).pipe(
      Effect.tapError((cause) => Effect.logWarning("Home could not be woken", { cause })),
      Effect.retry({ times: 2, schedule: Schedule.spaced(Duration.seconds(5)) }),
    );

  return HomeWatcher.of({
    start: Effect.fn("HomeWatcher.start")(function* () {
      yield* expireActivity(sql).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not expire Home activity", { cause }),
        ),
        Effect.repeat(Schedule.spaced(Duration.hours(1))),
        Effect.forkScoped,
      );
      const wake = yield* Queue.sliding<void>(1);

      let lookHereNext = true;
      let lookThereNext = true;
      const ask = (here: boolean, there: boolean) =>
        Effect.suspend(() => {
          lookHereNext ||= here;
          lookThereNext ||= there;
          return Queue.offer(wake, undefined);
        }).pipe(Effect.asVoid);
      yield* threads.streamDomainEvents.pipe(
        Stream.filter(changesWatchedThread),
        Stream.runForEach(() => ask(true, false)),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped,
      );
      // A new watch, a fresh start or Home turned on looks again everywhere.
      yield* settings.streamChanges.pipe(
        Stream.map((current) => current.home),
        Stream.changesWith(
          (left, right) =>
            left.threadId === right.threadId &&
            left.watchAll === right.watchAll &&
            sameWatches(left.watches, right.watches),
        ),
        Stream.runForEach(() => ask(true, true)),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped,
      );
      yield* linkedLookTicks.pipe(
        Stream.runForEach(() => ask(false, true)),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped,
      );
      yield* ask(true, false);
      yield* Effect.gen(function* () {
        yield* Queue.take(wake);
        // Changes keep arriving while a run moves; they wait a moment and go together.
        if (Duration.isGreaterThan(gatherDelay, Duration.zero)) yield* Effect.sleep(gatherDelay);
        yield* Queue.clear(wake);
        const here = lookHereNext;
        const there = lookThereNext;
        lookHereNext = false;
        lookThereNext = false;
        const before = new Map(previous);
        yield* Effect.gen(function* () {
          const current = yield* watching;
          if (Option.isNone(current)) {
            if (before.size > 0) yield* persist(before);
            return;
          }
          const events = [
            ...(here ? yield* lookHere(current.value) : []),
            ...(there ? yield* lookThere(current.value) : []),
          ];
          // A signal can leave pending work after a transient dispatch failure with no new events.
          if (events.length > 0 || there) yield* report(events, current.value.home);
          yield* persist(before).pipe(
            Effect.retry({ times: 2, schedule: Schedule.spaced(Duration.seconds(5)) }),
          );
        }).pipe(
          Effect.tapCause(() =>
            Effect.sync(() => {
              // Reconcile from the last committed cursors on the next event or linked tick.
              previous.clear();
              for (const [id, states] of before) previous.set(id, states);
              lookHereNext = true;
              lookThereNext = true;
            }),
          ),
        );
      }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Home's watch missed a look", { cause })),
        Effect.forever,
        Effect.forkScoped,
      );
    }),
  });
});

export const layer = Layer.effect(HomeWatcher, make);
