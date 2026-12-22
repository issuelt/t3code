import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "./AnalyticsService.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "AnalyticsService env names (fork)",
  (it) => {
    it.effect.each([
      {
        name: "the pre-rename name alone",
        env: { T3CODE_POSTHOG_HOST: "http://old.invalid" },
        expected: "http://old.invalid/v2/events",
      },
      {
        name: "the new name over the pre-rename one",
        env: {
          T3CODE_POSTHOG_HOST: "http://old.invalid",
          T3CODE_TELEMETRY_HOST: "http://new.invalid",
        },
        expected: "http://new.invalid/v2/events",
      },
    ])("sends to the host from $name", ({ env, expected }) =>
      Effect.gen(function* () {
        const urls: Array<string> = [];
        const client = HttpClient.make((request) => {
          urls.push(request.url);
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })),
          );
        });
        yield* Effect.gen(function* () {
          const analytics = yield* AnalyticsService.AnalyticsService;
          yield* analytics.record("feature.used", { feature: "terminal.open" });
          yield* analytics.flush;
        }).pipe(
          Effect.provide(
            AnalyticsService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.ServerConfig.layerTest(process.cwd(), {
                    prefix: "t3-telemetry-names-",
                  }),
                  ConfigProvider.layer(ConfigProvider.fromUnknown(env)),
                  Layer.succeed(HostProcess.Environment, {}),
                  Layer.succeed(HostProcess.Platform, "linux"),
                  Layer.succeed(HostProcess.Architecture, "x64"),
                  Layer.succeed(HttpClient.HttpClient, client),
                  ManagedPolicy.layerTest(),
                  ServerSettings.layerTest({ telemetryTier: "full" }),
                ),
              ),
            ),
          ),
        );
        assert.deepEqual(urls, [expected]);
      }),
    );
  },
);
