import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig, ServerConfigStreamEvent } from "@t3tools/contracts/server";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import { BearerConnectionProfile } from "./catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type ConnectionAttemptError,
  type ConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as RpcSession from "../rpc/session.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const RELAY_TARGET = new RelayConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
});

const TARGET_ENTRY: ConnectionCatalogEntry = {
  target: TARGET,
  profile: Option.none(),
  enabled: true,
};

const PREPARED_CONNECTION: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: null,
  target: TARGET,
};

const TEST_RPC_CLIENT = {} as WsRpcProtocolClient;

const LAN_TARGET = new BearerConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  connectionId: "bearer:lan",
});
const LAN_ROUTE = {
  target: LAN_TARGET,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: LAN_TARGET.connectionId,
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      httpBaseUrl: "http://192.168.1.10:3773/",
      wsBaseUrl: "ws://192.168.1.10:3773/",
    }),
  ),
} satisfies ConnectionRoute;
const LAN_THEN_RELAY_ENTRY: ConnectionCatalogEntry = {
  target: LAN_ROUTE.target,
  profile: LAN_ROUTE.profile,
  alternateRoutes: [{ target: RELAY_TARGET, profile: Option.none() }],
  enabled: true,
};

const PROBE_CAPABLE_CONFIG = {
  environment: { capabilities: { connectionProbe: true } },
} as ServerConfig;

function preparedFor(target: ConnectionTarget): PreparedConnection {
  return { ...PREPARED_CONNECTION, target };
}

function transient(message = "Connection failed.") {
  return new ConnectionTransientError({
    reason: "transport",
    detail: message,
  });
}

function awaitState(
  state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>,
  predicate: (value: SupervisorConnectionState) => boolean,
) {
  return SubscriptionRef.changes(state).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

const makeHarness = Effect.fn("TestConnectionHarness.make")(function* (options?: {
  readonly networkStatus?: NetworkStatus;
  readonly prepare?: (
    attempt: number,
    target: ConnectionTarget,
  ) => Effect.Effect<PreparedConnection, ConnectionAttemptError>;
  readonly ready?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly release?: (attempt: number) => Effect.Effect<void>;
  readonly probe?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly configEvents?: Stream.Stream<ServerConfigStreamEvent> | undefined;
  readonly initialConfig?: (attempt: number) => Effect.Effect<ServerConfig, ConnectionAttemptError>;
  readonly serverGetConfig?: (
    attempt: number,
  ) => Effect.Effect<ServerConfig, ConnectionAttemptError>;
  readonly checkRoute?: (route: ConnectionRoute) => Effect.Effect<ConnectionDriver.RouteCheck>;
  readonly checkHost?: (prepared: PreparedConnection) => Effect.Effect<ConnectionDriver.RouteCheck>;
  readonly preflight?: (route: ConnectionRoute) => Effect.Effect<ConnectionDriver.RoutePreflight>;
  readonly inboundFrames?: Effect.Effect<number>;
  readonly awaitingReply?: (attempt: number) => Effect.Effect<boolean>;
}) {
  const networkStatus = yield* SubscriptionRef.make<NetworkStatus>(
    options?.networkStatus ?? "online",
  );
  const prepareCount = yield* Ref.make(0);
  const sessionCount = yield* Ref.make(0);
  const releaseCount = yield* Ref.make(0);
  const wakeups = yield* SubscriptionRef.make<{
    readonly sequence: number;
    readonly reason: ConnectionWakeups.ConnectionWakeup;
  }>({
    sequence: 0,
    reason: "application-active",
  });
  const closedSessions = yield* Ref.make<
    ReadonlyArray<Deferred.Deferred<never, ConnectionTransientError>>
  >([]);

  const connectivity = Connectivity.Connectivity.of({
    status: SubscriptionRef.get(networkStatus),
    changes: SubscriptionRef.changes(networkStatus),
  });

  const prepare = Effect.fn("TestConnectionDriver.prepare")(function* (target: ConnectionTarget) {
    const attempt = yield* Ref.updateAndGet(prepareCount, (count) => count + 1);
    if (options?.prepare) {
      return yield* options.prepare(attempt, target);
    }
    return PREPARED_CONNECTION;
  });

  const checkRoute = (route: ConnectionRoute) =>
    options?.checkRoute?.(route) ?? Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");

  const connectRoute = Effect.fn("TestConnectionDriver.connectRoute")(function* (
    target: ConnectionTarget,
    reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    yield* reportProgress({ stage: "preparing" });
    const prepared = yield* prepare(target);
    yield* reportProgress({ stage: "opening", prepared });

    const attempt = yield* Ref.updateAndGet(sessionCount, (count) => count + 1);
    const closed = yield* Deferred.make<never, ConnectionTransientError>();
    yield* Ref.update(closedSessions, (sessions) => [...sessions, closed]);

    const session = yield* Effect.acquireRelease(
      Effect.succeed({
        client: options?.serverGetConfig
          ? ({
              [WS_METHODS.serverGetConfig]: () => options.serverGetConfig!(attempt),
            } as unknown as WsRpcProtocolClient)
          : TEST_RPC_CLIENT,
        initialConfig:
          options?.initialConfig?.(attempt) ??
          Effect.die(new Error("Initial config is not used by supervisor tests.")),
        subscribeServerConfig: () =>
          options?.configEvents ??
          Stream.fromEffect(
            (options?.initialConfig?.(attempt) ?? Effect.never).pipe(Effect.orDie),
          ).pipe(
            Stream.map((config) => ({ version: 1 as const, type: "snapshot" as const, config })),
          ),
        socketOpened: Effect.void,
        ready: options?.ready?.(attempt) ?? Effect.void,
        probe: options?.probe?.(attempt) ?? Effect.void,
        inboundFrames: options?.inboundFrames ?? Effect.succeed(0),
        awaitingReply: options?.awaitingReply?.(attempt) ?? Effect.succeed(false),
        closed: Deferred.await(closed),
      } satisfies RpcSession.RpcSession),
      () =>
        Ref.update(releaseCount, (count) => count + 1).pipe(
          Effect.andThen(options?.release?.(attempt) ?? Effect.void),
        ),
    );

    yield* reportProgress({ stage: "synchronizing", prepared });
    yield* session.ready;
    return { prepared, session } satisfies ConnectionDriver.RouteConnection;
  });

  const connect = Effect.fn("TestConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
    connectOptions?: ConnectionDriver.ConnectionConnectOptions,
  ) {
    yield* reportProgress({ stage: "preparing" });
    return yield* ConnectionDriver.connectOverRoutes(
      entry,
      checkRoute,
      (route) => connectRoute(route.target, reportProgress),
      "responsive",
      (ms) => Effect.sleep(ms),
      connectOptions,
    );
  });

  const layerDependencies = Layer.mergeAll(
    Layer.succeed(Random.Random, {
      nextDoubleUnsafe: () => 1 - Number.EPSILON,
      nextIntUnsafe: () => 0,
    }),
    Layer.succeed(Connectivity.Connectivity, connectivity),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({
        changes: SubscriptionRef.changes(wakeups).pipe(
          Stream.drop(1),
          Stream.map((event) => event.reason),
        ),
      }),
    ),
    Layer.succeed(
      ConnectionDriver.ConnectionDriver,
      ConnectionDriver.ConnectionDriver.of({
        connect,
        preflight: (_entry, route) =>
          options?.preflight?.(route) ??
          checkRoute(route).pipe(
            Effect.map((check): ConnectionDriver.RoutePreflight =>
              check === "answered" ? "ready" : check,
            ),
          ),
        checkHost: (prepared) =>
          options?.checkHost?.(prepared) ??
          Effect.succeed<ConnectionDriver.RouteCheck>("unchecked"),
      }),
    ),
  );

  return {
    dependencies: layerDependencies,
    prepareCount,
    sessionCount,
    releaseCount,
    setNetworkStatus: (status: NetworkStatus) => SubscriptionRef.set(networkStatus, status),
    wake: (reason: ConnectionWakeups.ConnectionWakeup) =>
      SubscriptionRef.update(wakeups, (event) => ({
        sequence: event.sequence + 1,
        reason,
      })),
    closeLatestSession: Effect.fn("TestConnectionHarness.closeLatestSession")(function* (
      exit: Exit.Exit<never, ConnectionTransientError> = Exit.fail(transient("Session closed.")),
    ) {
      const sessions = yield* Ref.get(closedSessions);
      const latest = sessions.at(-1);
      if (latest) {
        yield* Deferred.done(latest, exit);
      }
    }),
  };
});

describe("EnvironmentSupervisor", () => {
  it.effect("connects to the primary environment while the device reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ networkStatus: "offline" });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const settled = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" || state.phase === "offline",
      );

      expect(settled).toMatchObject({
        phase: "connected",
        network: "unknown",
        attempt: 1,
        lastFailure: null,
      });
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }),
  );
});

describe("EnvironmentSupervisor routes", () => {
  it.effect(
    "blocks when a direct route refuses this device even if another direct route timed out",
    () =>
      Effect.gen(function* () {
        const tailnetTarget = new BearerConnectionTarget({
          environmentId: TARGET.environmentId,
          label: TARGET.label,
          connectionId: "bearer:tailnet",
        });
        // Away from home: the LAN address times out while the tailnet address refuses the expired pairing.
        const entry: ConnectionCatalogEntry = {
          ...LAN_THEN_RELAY_ENTRY,
          alternateRoutes: [
            {
              target: tailnetTarget,
              profile: Option.some(
                new BearerConnectionProfile({
                  connectionId: tailnetTarget.connectionId,
                  environmentId: TARGET.environmentId,
                  label: TARGET.label,
                  httpBaseUrl: "http://100.100.1.2:3773/",
                  wsBaseUrl: "ws://100.100.1.2:3773/",
                  network: "tailscale",
                }),
              ),
            },
          ],
        };
        const harness = yield* makeHarness({
          checkRoute: () => Effect.succeed("answered"),
          prepare: (_attempt, target) =>
            target._tag === "BearerConnectionTarget" &&
            target.connectionId === tailnetTarget.connectionId
              ? Effect.fail(
                  new ConnectionBlockedError({
                    reason: "authentication",
                    detail: "T3 Code did not accept this device.",
                    via: "direct",
                  }),
                )
              : Effect.fail(transient("LAN address timed out.")),
        });
        const supervisor = yield* EnvironmentSupervisor.make(entry, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        const state = yield* awaitState(supervisor.state, (value) => value.phase === "blocked");
        expect(state.lastFailure).toMatchObject({ reason: "authentication", via: "direct" });
      }),
  );

  it.effect(
    "keeps retrying T3 Connect when it timed out and a direct route refused this device",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          checkRoute: () => Effect.succeed("answered"),
          prepare: (_attempt, target) =>
            target._tag === "RelayConnectionTarget"
              ? Effect.fail(transient("T3 Connect timed out."))
              : Effect.fail(
                  new ConnectionBlockedError({
                    reason: "authentication",
                    detail: "T3 Code did not accept this device.",
                    via: "direct",
                  }),
                ),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        const state = yield* awaitState(supervisor.state, (value) => value.phase === "backoff");
        expect(state.lastFailure?._tag).toBe("ConnectionTransientError");
      }),
  );

  it.effect("tries another route first while the preferred one keeps dropping its sessions", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("answered"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      const connectedTarget = Effect.gen(function* () {
        return Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag;
      });

      for (let generation = 1; generation <= 3; generation++) {
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === generation,
        );
        expect(yield* connectedTarget).toBe("BearerConnectionTarget");
        // Stay up past the stability threshold: upstream already cools a route that drops sooner.
        yield* TestClock.adjust("31 seconds");
        yield* harness.closeLatestSession();
        yield* TestClock.adjust("10 seconds");
      }

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 4,
      );
      expect(yield* connectedTarget).toBe("RelayConnectionTarget");

      yield* TestClock.adjust("6 minutes");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 5,
      );
      expect(yield* connectedTarget).toBe("BearerConnectionTarget");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("tries another route first while the preferred one's sockets keep going silent", () =>
    Effect.gen(function* () {
      // The first three sessions run over LAN and stop answering while the host still does.
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("answered"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        probe: (attempt) => (attempt <= 3 ? Effect.never : Effect.void),
        awaitingReply: (attempt) => Effect.succeed(attempt <= 3),
        checkHost: () => Effect.succeed("answered"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      yield* TestClock.adjust("10 seconds");

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 4,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "RelayConnectionTarget",
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps the preferred route when long resumes replace its silent sockets", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("answered"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        probe: () => Effect.never,
        checkHost: () => Effect.succeed("answered"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      for (let generation = 1; generation <= 3; generation++) {
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === generation,
        );
        yield* harness.wake("application-active-long");
        yield* TestClock.adjust("500 millis");
      }

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 4,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "BearerConnectionTarget",
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a cooling-down route deprioritized when a long resume dials a replacement", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("answered"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        probe: () => Effect.never,
        checkHost: () => Effect.succeed("answered"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      const connectedTarget = Effect.gen(function* () {
        return Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag;
      });

      for (let generation = 1; generation <= 3; generation++) {
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === generation,
        );
        expect(yield* connectedTarget).toBe("BearerConnectionTarget");
        // Stay up past the stability threshold: upstream already cools a route that drops sooner.
        yield* TestClock.adjust("31 seconds");
        yield* harness.closeLatestSession();
        yield* TestClock.adjust("10 seconds");
      }

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 4,
      );
      expect(yield* connectedTarget).toBe("RelayConnectionTarget");

      yield* harness.wake("application-active-long");
      yield* TestClock.adjust("500 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 5,
      );
      expect(yield* connectedTarget).toBe("RelayConnectionTarget");
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
