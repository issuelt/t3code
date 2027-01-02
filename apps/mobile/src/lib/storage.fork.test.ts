import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => {
  const values = new Map<string, string>();
  let preferencesJson: string | null = null;
  let preferencesUpdatedAt = 0;
  let loadPreferencesFails = false;
  let savePreferencesFails = false;
  return {
    clear: () => {
      values.clear();
      preferencesJson = null;
      preferencesUpdatedAt = 0;
      loadPreferencesFails = false;
      savePreferencesFails = false;
    },
    getStoredValue: (key: string) => values.get(key) ?? null,
    getPreferencesJson: () => preferencesJson,
    setPreferencesJson: (value: string, updatedAt: number) => {
      preferencesJson = value;
      preferencesUpdatedAt = updatedAt;
    },
    setDatabaseFailures: (load: boolean, save: boolean) => {
      loadPreferencesFails = load;
      savePreferencesFails = save;
    },
    getItemAsync: vi.fn((key: string) => Promise.resolve(values.get(key) ?? null)),
    setItemAsync: vi.fn((key: string, value: string) => {
      values.set(key, value);
      return Promise.resolve();
    }),
    deleteItemAsync: vi.fn((key: string) => {
      values.delete(key);
      return Promise.resolve();
    }),
    database: {
      closeAsync: vi.fn(() => Promise.resolve()),
      execAsync: vi.fn(() => Promise.resolve()),
      withExclusiveTransactionAsync: vi.fn(
        (run: (transaction: { execAsync: () => Promise<void> }) => Promise<void>) =>
          run({ execAsync: () => Promise.resolve() }),
      ),
      getFirstAsync: vi.fn((sql: string) => {
        if (sql.includes("PRAGMA user_version")) {
          return Promise.resolve({ user_version: 1 });
        }
        if (loadPreferencesFails) {
          return Promise.reject(new Error("database unavailable"));
        }
        return Promise.resolve(
          preferencesJson === null
            ? null
            : { payload: preferencesJson, updatedAt: preferencesUpdatedAt },
        );
      }),
      runAsync: vi.fn((_sql: string, payload?: unknown, updatedAt?: unknown) => {
        if (savePreferencesFails) {
          return Promise.reject(new Error("database unavailable"));
        }
        if (typeof payload === "string") {
          preferencesJson = payload;
        }
        if (typeof updatedAt === "number") {
          preferencesUpdatedAt = updatedAt;
        }
        return Promise.resolve();
      }),
    },
  };
});

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => null,
}));

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: mocks.deleteItemAsync,
  getItemAsync: mocks.getItemAsync,
  setItemAsync: mocks.setItemAsync,
}));

vi.mock("expo-sqlite", () => ({
  openDatabaseAsync: vi.fn(() => Promise.resolve(mocks.database)),
}));

vi.mock("expo-crypto", () => ({
  getRandomBytes: vi.fn(() => new Uint8Array(16)),
}));

vi.mock("expo-constants", () => ({
  default: { expoConfig: { extra: {} } },
}));

vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
  Platform: {
    OS: "ios",
  },
}));

import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as MobileDatabase from "../persistence/mobile-database";
import * as MobilePreferences from "../persistence/mobile-preferences";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage";
import { DEFAULT_WIDGET_CONFIGURATION } from "@t3tools/client-runtime/usage-widget-preferences";

// Provided per test: the store caches its last clean read, as upstream's storage.test.ts notes.
const PreferencesLayer = MobilePreferences.layer.pipe(
  Layer.provide(Layer.merge(MobileDatabase.layer, MobileSecureStorage.layer)),
);
const Store = MobilePreferences.MobilePreferencesStore;
const loadPreferences = Store.pipe(Effect.flatMap((store) => store.load));
const savePreferencesPatch = (patch: Partial<MobilePreferences.Preferences>) =>
  Store.pipe(Effect.flatMap((store) => store.savePatch(patch)));

describe("mobile connection storage (fork preferences)", () => {
  beforeEach(() => {
    mocks.clear();
    vi.clearAllMocks();
  });

  effectIt.effect("ignores .246 host choices and retains only a verified Home conversation", () =>
    Effect.gen(function* () {
      mocks.setPreferencesJson(JSON.stringify({ homeHost: "previous" }), 10);
      expect(yield* loadPreferences).toEqual({});
      const homeOwner = {
        environmentId: EnvironmentId.make("owner"),
        threadId: ThreadId.make("home:established"),
      };
      yield* savePreferencesPatch({ homeOwner });
      expect(yield* loadPreferences).toEqual({ homeOwner });
      yield* savePreferencesPatch({ homeOwner: null });
      const saved = yield* savePreferencesPatch({ projectGroupingMode: "separate" });
      expect(saved).toEqual({ homeOwner: null, projectGroupingMode: "separate" });
      expect(yield* loadPreferences).toEqual(saved);
    }).pipe(Effect.provide(PreferencesLayer)),
  );

  effectIt.effect("ignores an incomplete saved Home conversation", () =>
    Effect.gen(function* () {
      mocks.setPreferencesJson(JSON.stringify({ homeOwner: { environmentId: "incomplete" } }), 10);
      expect(yield* loadPreferences).toEqual({});
    }).pipe(Effect.provide(PreferencesLayer)),
  );

  effectIt.effect("persists independent light and dark theme choices", () =>
    Effect.gen(function* () {
      mocks.setPreferencesJson(
        JSON.stringify({
          themeId: "grove",
          lightThemeId: "iris",
          darkThemeId: "ocean",
          themeMode: "system",
        }),
        10,
      );
      expect(yield* loadPreferences).toEqual({
        themeId: "grove",
        lightThemeId: "iris",
        darkThemeId: "ocean",
        themeMode: "system",
      });
    }).pipe(Effect.provide(PreferencesLayer)),
  );

  effectIt.effect(
    "retains independent usage widget profiles across preference reloads and other edits",
    () =>
      Effect.gen(function* () {
        const subscriptionWidgets = {
          defaults: DEFAULT_WIDGET_CONFIGURATION,
          widgets: {
            "12": {
              ...DEFAULT_WIDGET_CONFIGURATION,
              accountIds: ["codex:personal@example.com"],
              resetDisplay: "remaining" as const,
              quotaResetDisplays: { session: "both" as const },
              showEnvironment: true,
              theme: "dark" as const,
            },
            "13": {
              ...DEFAULT_WIDGET_CONFIGURATION,
              grouping: "pooled" as const,
              showResetTimes: false,
              showEnvironment: false,
            },
          },
        };
        yield* savePreferencesPatch({ subscriptionWidgets });
        yield* savePreferencesPatch({ baseFontSize: 17 });
        expect(yield* loadPreferences).toEqual({ subscriptionWidgets, baseFontSize: 17 });
      }).pipe(Effect.provide(PreferencesLayer)),
  );

  effectIt.effect("persists Material You independently for each appearance", () =>
    Effect.gen(function* () {
      const themes = { lightThemeId: "material-you", darkThemeId: "ocean" } as const;
      yield* savePreferencesPatch(themes);
      expect(yield* loadPreferences).toEqual(themes);
      yield* savePreferencesPatch({ lightThemeId: "t3-chat" });
      expect(yield* loadPreferences).toEqual({ ...themes, lightThemeId: "t3-chat" });
    }).pipe(Effect.provide(PreferencesLayer)),
  );

  effectIt.effect.each([true, false])(
    "drops the removed Android layout preference (%s)",
    (enabled) =>
      Effect.gen(function* () {
        mocks.setPreferencesJson(
          JSON.stringify({ materialYouStyleLayoutEnabled: enabled, lightThemeId: "t3-chat" }),
          10,
        );
        expect(yield* loadPreferences).toEqual({ lightThemeId: "t3-chat" });
      }).pipe(Effect.provide(PreferencesLayer)),
  );

  effectIt.effect("drops the removed theme transition preference", () =>
    Effect.gen(function* () {
      mocks.setPreferencesJson(JSON.stringify({ themeTransition: "circle-bottom-left" }), 10);
      expect(yield* loadPreferences).toEqual({});
    }).pipe(Effect.provide(PreferencesLayer)),
  );
});
