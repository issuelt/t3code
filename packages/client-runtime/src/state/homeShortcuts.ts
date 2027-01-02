import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import { scheduledTaskDefaultModel } from "../scheduledTaskModel.ts";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentConnectionSummary } from "./presentation.ts";

export type HomeShortcutEnvironment = Pick<
  EnvironmentConnectionSummary,
  "environmentId" | "environmentLabel" | "isEnabled" | "connectionState"
>;

interface HomeShortcutThread {
  readonly environmentId: EnvironmentId;
  readonly id: string;
  readonly archivedAt: string | null;
}

/** Map each promoted host to the server that authorized it for this exact thread. */
function promotedHomes(settings: ReadonlyMap<EnvironmentId, ServerSettings["home"] | undefined>) {
  const successors = new Map<EnvironmentId, EnvironmentId>();
  for (const [id, home] of settings) {
    const next = home?.backup;
    if (!next || next.environmentId === id || (home.threadId && home.threadId !== next.threadId))
      continue;
    const promoted = settings.get(next.environmentId);
    if (promoted?.threadId === next.threadId && promoted.promotedFrom === id)
      successors.set(next.environmentId, id);
  }
  return successors;
}

interface HomeHost {
  id: EnvironmentId;
  enabled: boolean;
  canEnable?: boolean;
  connected?: boolean;
}

/** A remembered machine may be offline. Only a connected server can confirm it turned Home off. */
export function selectHomeHost(
  preference: EnvironmentId | null,
  local: EnvironmentId | null,
  hosts: readonly HomeHost[],
  ready = true,
) {
  if (preference) {
    const saved = hosts.find((h) => h.id === preference);
    if (!saved || saved.connected === false || saved.enabled) return preference;
  }
  if (!ready) return null;
  const enabled = hosts.filter((h) => h.enabled);
  if (enabled.length) return enabled.length === 1 ? enabled[0]!.id : null;
  const eligible = hosts.filter((h) => h.connected !== false && h.canEnable !== false);
  return eligible.find((h) => h.id === local)?.id ?? eligible.map((h) => h.id).sort()[0] ?? null;
}

export function resolveHomeSelection<H extends HomeHost>(
  preference: EnvironmentId | null,
  local: EnvironmentId | null,
  hosts: readonly H[],
  settings: ReadonlyMap<EnvironmentId, ServerSettings["home"]>,
  ready: boolean,
) {
  const successors = promotedHomes(settings);
  const retired = new Set(successors.values());
  const available = hosts.filter((h) => !retired.has(h.id));
  const primary = selectHomeHost(preference, local, available, ready);
  const host = available.find((h) => successors.get(h.id) === primary)?.id ?? primary;
  const current = available.find((h) => h.id === host && h.connected);
  const enabled = available.filter((h) => h.enabled);
  return {
    primary,
    host,
    current,
    successors,
    canSetup: ready && !!current?.canEnable && !enabled.length,
    conflict: enabled.length > 1 || (!current && !!preference && enabled.some((h) => h.connected)),
  };
}

export interface HomeConnections {
  environmentsAtom: Atom.Atom<readonly HomeShortcutEnvironment[]>;
  isReadyAtom: Atom.Atom<boolean>;
}

export function createHomeSetupAtom(
  connections: HomeConnections,
  configs: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>,
  preference: Atom.Atom<EnvironmentId | null>,
  canRead: (id: EnvironmentId) => Atom.Atom<boolean>,
  canOperate: (id: EnvironmentId) => Atom.Atom<boolean>,
  saved: EnvironmentId | null = null,
) {
  return Atom.make((get) => {
    if (!get(connections.isReadyAtom)) return null;
    const servers = get(configs);
    let complete = true;
    const hosts = [];
    const settings = new Map<EnvironmentId, ServerSettings["home"]>();
    for (const env of get(connections.environmentsAtom)) {
      if (!env.isEnabled) continue;
      const id = env.environmentId;
      const config = servers.get(id);
      const connected = env.connectionState === "connected";
      if (!config) complete = false;
      if (
        env.connectionState === "connecting" ||
        env.connectionState === "reconnecting" ||
        (connected && !config)
      )
        return null;
      if (
        !config ||
        (!config.environment.capabilities.captainHome && !config.settings.home.threadId)
      )
        continue;
      if (connected && !get(canRead(id))) {
        if (config.settings.home.threadId) return null;
        continue;
      }
      const home = config.settings.home;
      settings.set(id, home);
      const writable =
        !!config.environment.capabilities.captainHome && connected && get(canOperate(id));
      const model =
        writable && !home.threadId && config.providers?.length
          ? scheduledTaskDefaultModel(config, null)
          : null;
      hosts.push({
        id,
        enabled: !!home.threadId,
        canEnable: !!model,
        connected,
        model,
        writable,
        label: env.environmentLabel,
        threadId: home.threadId,
      });
    }
    const { current, canSetup, conflict, successors, host } = resolveHomeSelection(
      saved ?? get(preference),
      null,
      hosts,
      settings,
      true,
    );
    const retired = new Set(successors.values());
    return {
      current: current?.writable && (current.enabled || (complete && canSetup)) ? current : null,
      host,
      alternatives: conflict ? hosts.filter((h) => h.enabled && !retired.has(h.id)) : [],
    };
  });
}

/** A temporarily missing host does not transfer ownership to the first server to connect. */
export function personalHome<T extends { thread: { environmentId: EnvironmentId } }>(
  shortcuts: readonly T[],
  host: EnvironmentId | undefined,
) {
  return shortcuts.find((s) => s.thread.environmentId === host);
}

/** One row per enabled machine whose Home is on, labelled with the machine when there are several. */
export function createHomeShortcutsAtom<Thread extends HomeShortcutThread>(input: {
  readonly environmentsAtom: Atom.Atom<readonly HomeShortcutEnvironment[]>;
  readonly isReadyAtom?: Atom.Atom<boolean>;
  readonly settingsValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerSettings, "home"> | null>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<Thread | null>;
}) {
  return Atom.make((get) => {
    const environments = get(input.environmentsAtom).filter((env) => env.isEnabled);
    const settings = new Map(
      environments.map(({ environmentId }) => [
        environmentId,
        get(input.settingsValueAtom(environmentId))?.home,
      ]),
    );
    const successors = promotedHomes(settings);
    const retired = new Set(successors.values());
    const enabled = environments.filter(
      (e) => !retired.has(e.environmentId) && settings.get(e.environmentId)?.threadId,
    );
    const soleHome =
      enabled.length === 1 &&
      (!input.isReadyAtom || get(input.isReadyAtom)) &&
      environments.every(
        (e) =>
          settings.get(e.environmentId) ||
          (e.connectionState !== "connected" &&
            e.connectionState !== "connecting" &&
            e.connectionState !== "reconnecting"),
      );
    const disabledHomes = environments
      .filter(
        (e) =>
          e.connectionState === "connected" &&
          settings.get(e.environmentId)?.threadId === null &&
          !retired.has(e.environmentId),
      )
      .map((e) => e.environmentId);
    const homes = environments.flatMap((environment) => {
      // Cached Home stays reachable while its machine is offline; the list leaves it out either way.
      if (retired.has(environment.environmentId)) return [];
      const threadId = settings.get(environment.environmentId)?.threadId;
      if (!threadId) return [];
      const thread = get(
        input.threadShellAtom({ environmentId: environment.environmentId, threadId }),
      );
      if (!thread || thread.archivedAt !== null) return [];
      return [{ environment, thread }];
    });
    return homes.map(({ environment, thread }) => ({
      // oxlint-disable-next-line t3code/no-untranslated-copy -- Home is the feature's name, like a product name.
      label: homes.length > 1 ? `Home · ${environment.environmentLabel}` : "Home",
      soleHome,
      disabledHomes,
      previousHost: successors.get(environment.environmentId),
      connectionState: environment.connectionState,
      thread,
    }));
  }).pipe(Atom.withLabel("client-runtime:home-shortcuts"));
}

/**
 * The thread list leaves each environment's current Home thread to the Home
 * shortcuts. Older Home threads stay in history, as on web.
 */
export function createListThreadShellsAtom<
  Thread extends { readonly environmentId: EnvironmentId; readonly id: string },
>(input: {
  readonly threadsAtom: Atom.Atom<ReadonlyArray<Thread>>;
  readonly settingsValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerSettings, "home"> | null>;
}) {
  return Atom.make((get) => {
    const threads = get(input.threadsAtom);
    const homeThreadIdByEnvironment = new Map<EnvironmentId, string | null>();
    const homeThreadIdOf = (environmentId: EnvironmentId) => {
      if (!homeThreadIdByEnvironment.has(environmentId)) {
        const home = get(input.settingsValueAtom(environmentId))?.home;
        homeThreadIdByEnvironment.set(
          environmentId,
          home?.threadId ?? home?.backup?.threadId ?? null,
        );
      }
      return homeThreadIdByEnvironment.get(environmentId);
    };
    const listed = threads.filter((thread) => homeThreadIdOf(thread.environmentId) !== thread.id);
    // Keep the source array when nothing is hidden, so its identity checks still hold.
    return listed.length === threads.length ? threads : listed;
  }).pipe(Atom.withLabel("client-runtime:list-thread-shells"));
}
