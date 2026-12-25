import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  DEFAULT_SERVER_SETTINGS,
  SecretProviderKind,
  ServerSettings,
} from "@t3tools/contracts/settings";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  deriveProviderInstanceConfigMap,
  layerSettingsWatcher,
  withMirroredPrimaryCustomModels,
} from "./ProviderInstanceRegistryHydration.ts";
import { ProviderInstanceRegistryMutator } from "./ProviderInstanceRegistryMutator.ts";
import * as Schema from "effect/Schema";

const decodeSettings = Schema.decodeUnknownSync(ServerSettings);

const readCustomModels = (config: unknown): ReadonlyArray<string> =>
  (config as { customModels?: ReadonlyArray<string> } | undefined)?.customModels ?? [];

const at = (map: ProviderInstanceConfigMap, id: string) => map[ProviderInstanceId.make(id)];

const projectId = ProjectId.make("project-a");
const instanceId = ProviderInstanceId.make("codex_work");

function settingsWith(overrides: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

describe("withMirroredPrimaryCustomModels", () => {
  it("mirrors the primary instance's custom models onto non-primary siblings by default", () => {
    const settings = decodeSettings({
      providerInstances: {
        codex: { driver: "codex", config: { customModels: ["my-custom", "another"] } },
        "codex-2": { driver: "codex", config: { homePath: "/homes/codex-2" } },
      },
    });
    const derived = deriveProviderInstanceConfigMap(settings);
    const mirrored = readCustomModels(at(derived, "codex-2")?.config);
    expect(mirrored).toEqual(["my-custom", "another"]);
    // Primary keeps its own list untouched.
    expect(readCustomModels(at(derived, "codex")?.config)).toEqual(["my-custom", "another"]);
  });

  it("unions with the sibling's own custom models without duplicates", () => {
    const settings = decodeSettings({
      providerInstances: {
        codex: { driver: "codex", config: { customModels: ["shared", "primary-only"] } },
        "codex-2": { driver: "codex", config: { customModels: ["shared", "own-only"] } },
      },
    });
    const derived = deriveProviderInstanceConfigMap(settings);
    expect(readCustomModels(at(derived, "codex-2")?.config)).toEqual([
      "shared",
      "own-only",
      "primary-only",
    ]);
  });

  it("does not mirror when the sibling opted out", () => {
    const settings = decodeSettings({
      providerInstances: {
        codex: { driver: "codex", config: { customModels: ["my-custom"] } },
        "codex-2": {
          driver: "codex",
          mirrorPrimaryCustomModels: false,
          config: {},
        },
      },
    });
    const derived = deriveProviderInstanceConfigMap(settings);
    expect(readCustomModels(at(derived, "codex-2")?.config)).toEqual([]);
  });

  it("never mirrors across drivers", () => {
    const settings = decodeSettings({
      providerInstances: {
        codex: { driver: "codex", config: { customModels: ["codex-custom"] } },
        "claude-2": { driver: "claudeAgent", config: {} },
      },
    });
    const derived = deriveProviderInstanceConfigMap(settings);
    expect(readCustomModels(at(derived, "claude-2")?.config)).toEqual([]);
  });

  it("returns the same map reference when nothing needs mirroring", () => {
    const settings = decodeSettings({
      providerInstances: {
        codex: { driver: "codex", config: {} },
        "codex-2": { driver: "codex", config: {} },
      },
    });
    const map = settings.providerInstances;
    expect(withMirroredPrimaryCustomModels(map)).toBe(map);
  });
});

describe("deriveProviderInstanceConfigMap", () => {
  it("turns a machine-disabled instance on when a project enables it", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({ driver: ProviderDriverKind.make("codex"), enabled: true });
  });

  it("ignores a project override that disables an instance, leaving the machine's config in charge", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBe(settings.providerInstances[instanceId]);
  });
});

describe("layerSettingsWatcher", () => {
  const provider = (label: string) => ({
    [SecretProviderId.make("personal")]: {
      kind: SecretProviderKind.make("one_password"),
      label,
      config: { account: "my" },
    },
  });

  const watch = (initial: ServerSettings | undefined) =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettings>();
      const reconciled = yield* Queue.unbounded<void>();
      let reloads = 0;
      const mutator = Layer.succeed(ProviderInstanceRegistryMutator, {
        reconcile: () => Queue.offer(reconciled, undefined),
        reloadSecrets: () => Effect.sync(() => void reloads++),
        rebuild: () => Effect.void,
        applySecret: () => Effect.succeed([]),
      });
      yield* Layer.build(
        layerSettingsWatcher(Stream.fromQueue(changes), initial).pipe(Layer.provide(mutator)),
      );
      return {
        reloads: () => reloads,
        // Changes run one at a time, so the repeat's reconcile means the first one's reload decision is done.
        change: (settings: ServerSettings) =>
          Queue.offerAll(changes, [settings, settings]).pipe(
            Effect.andThen(Queue.take(reconciled)),
            Effect.andThen(Queue.take(reconciled)),
          ),
      };
    });

  effectIt.effect(
    "retries unreadable secrets when a secret provider changes, not when it is renamed",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const { reloads, change } = yield* watch(yield* settings.getSettings);

        yield* change(yield* settings.updateSettings({ secretProviders: provider("Personal") }));
        expect(reloads()).toBe(1);

        // A label is not read by any vault, so renaming a provider retries nothing.
        yield* change(yield* settings.updateSettings({ secretProviders: provider("Renamed") }));
        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );
});
