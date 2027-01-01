import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as CaptainService from "./CaptainService.ts";
import * as FleetService from "./FleetService.ts";
import * as HomeFailover from "./HomeFailover.ts";
import * as HomeRemoteRequests from "./HomeRemoteRequests.ts";
import * as HomeService from "./HomeService.ts";
import * as HomeWatcher from "./HomeWatcher.ts";
import * as HomeWorkspace from "./HomeWorkspace.ts";

/** Home and fleet services, shared by the WebSocket and MCP transports. */
export const HomeLayer = Layer.mergeAll(
  CaptainService.layer,
  HomeWatcher.layer,
  FleetService.layer.pipe(Layer.provide(ProviderAdapterRegistry.layerFromProviderInstanceRegistry)),
).pipe(
  Layer.provideMerge(HomeService.layer),
  Layer.provideMerge(HomeFailover.layer),
  Layer.provideMerge(HomeRemoteRequests.layer),
  Layer.provideMerge(HomeWorkspace.layer),
);

/** Wakes Home for watched threads and follows its requests elsewhere until the scope closes. */
export const startHome = Effect.gen(function* () {
  yield* (yield* HomeFailover.HomeFailover).start;
  yield* (yield* HomeRemoteRequests.HomeRemoteRequests).start();
  yield* (yield* HomeWatcher.HomeWatcher).start();
});
