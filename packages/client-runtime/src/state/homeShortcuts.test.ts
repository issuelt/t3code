import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  createHomeShortcutsAtom,
  resolveHomeSelection,
  personalHome,
  createListThreadShellsAtom,
  type HomeShortcutEnvironment,
} from "./homeShortcuts.ts";

interface Shell {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly title: string;
  readonly archivedAt: string | null;
}

function makeThreadShellFixture(
  overrides: Partial<Shell> & Pick<Shell, "environmentId" | "id">,
): Shell {
  return { title: "Conversation", archivedAt: null, ...overrides };
}

const mac = EnvironmentId.make("mac");
const remote = EnvironmentId.make("remote");
const homeId = ThreadId.make("home:authoritative");

function environment(environmentId = mac): HomeShortcutEnvironment {
  return {
    environmentId,
    environmentLabel: environmentId,
    isEnabled: true,
    connectionState: "connected",
  };
}

function harness() {
  const environments = Atom.make<readonly HomeShortcutEnvironment[]>([environment()]);
  const settings = Atom.family((_id: EnvironmentId) =>
    Atom.make<Pick<ServerSettings, "home"> | null>({
      home: { threadId: homeId, watches: [], watchAll: false },
    }),
  );
  const shells = Atom.family((key: string) => {
    const [environmentId, id] = key.split("/");
    return Atom.make<Shell | null>(
      makeThreadShellFixture({
        environmentId: EnvironmentId.make(environmentId!),
        id: ThreadId.make(id!),
        title: "Renamed conversation",
      }),
    );
  });
  const shortcuts = createHomeShortcutsAtom({
    environmentsAtom: environments,
    settingsValueAtom: settings,
    threadShellAtom: (ref) => shells(`${ref.environmentId}/${ref.threadId}`),
  });
  const registry = AtomRegistry.make();
  const unmount = registry.mount(shortcuts);
  return {
    environments,
    settings,
    shells,
    shortcuts,
    registry,
    [Symbol.dispose]: () => {
      unmount();
      registry.dispose();
    },
  };
}

it("requires a choice between distinct Homes and follows only the verified backup of an offline owner", () => {
  const owner = { id: mac, connected: false, enabled: true, canEnable: false };
  const peer = { id: remote, connected: true, enabled: true, canEnable: true };
  const machines = [owner, peer];
  const chosen = resolveHomeSelection(mac, null, machines, new Map(), true);
  expect(chosen).toMatchObject({ host: mac, conflict: true, canSetup: false });
  expect(chosen.current).toBeUndefined();
  expect(resolveHomeSelection(null, remote, machines, new Map(), true)).toMatchObject({
    host: null,
    conflict: true,
    canSetup: false,
  });
  const primary = {
    threadId: homeId,
    backup: { environmentId: remote, threadId: homeId },
    watches: [],
    watchAll: false,
  };
  const promoted = { threadId: homeId, promotedFrom: mac, watches: [], watchAll: false };
  const settings = new Map<EnvironmentId, ServerSettings["home"]>([
    [mac, primary],
    [remote, promoted],
  ]);
  expect(resolveHomeSelection(mac, null, machines, settings, true)).toMatchObject({
    host: remote,
    conflict: false,
    canSetup: false,
    current: peer,
  });
  settings.set(remote, { ...promoted, threadId: ThreadId.make("home:unrelated") });
  expect(resolveHomeSelection(mac, null, machines, settings, true).current).toBeUndefined();
});

describe("Home shortcuts", () => {
  it("does not elect the first shell while another Home is loading or disabled", () => {
    using h = harness();
    h.registry.set(h.environments, [environment(), environment(remote)]);
    h.registry.set(h.settings(remote), null);
    expect(h.registry.get(h.shortcuts)[0]?.soleHome).toBe(false);
    h.registry.set(h.settings(remote), { home: { threadId: null, watches: [], watchAll: false } });
    expect(h.registry.get(h.shortcuts)[0]?.soleHome).toBe(true);

    h.registry.set(h.shells(remote + "/" + homeId), null);
    h.registry.set(h.settings(remote), {
      home: { threadId: homeId, watches: [], watchAll: false },
    });
    expect(h.registry.get(h.shortcuts)[0]?.soleHome).toBe(false);
  });
  it("opens the authoritative thread even when its title is not Home", () => {
    using h = harness();
    expect(
      h.registry.get(h.shortcuts).map(({ thread }) => [thread.environmentId, thread.id]),
    ).toEqual([[mac, homeId]]);
  });

  it("keeps identical thread IDs in different environments separate and labels both hubs", () => {
    using h = harness();
    h.registry.set(h.environments, [environment(), environment(remote)]);
    expect(
      h.registry
        .get(h.shortcuts)
        .map(({ label, thread }) => [label, thread.environmentId, thread.id]),
    ).toEqual([
      ["Home · mac", mac, homeId],
      ["Home · remote", remote, homeId],
    ]);
    const remoteHomeId = ThreadId.make("home:remote-only");
    h.registry.set(h.settings(remote), {
      home: { threadId: remoteHomeId, watches: [], watchAll: false },
    });
    expect(
      h.registry.get(h.shortcuts).map(({ thread }) => [thread.environmentId, thread.id]),
    ).toEqual([
      [mac, homeId],
      [remote, remoteHomeId],
    ]);
  });

  it("keeps one promoted Home through a partition, reconnect and retirement", () => {
    using h = harness();
    const home = { threadId: homeId, watches: [], watchAll: false };
    const backup = { environmentId: remote, threadId: homeId };
    h.registry.set(h.environments, [
      { ...environment(), connectionState: "offline" },
      environment(remote),
    ]);
    h.registry.set(h.settings(mac), { home: { ...home, backup } });
    expect(h.registry.get(h.shortcuts)).toHaveLength(2);
    h.registry.set(h.settings(remote), { home: { ...home, promotedFrom: mac } });
    const single = () =>
      expect(h.registry.get(h.shortcuts)).toMatchObject([
        { label: "Home", thread: { environmentId: remote }, previousHost: mac },
      ]);
    single();
    h.registry.set(h.environments, [environment(), environment(remote)]);
    single();
    h.registry.set(h.settings(mac), { home: { ...home, threadId: null, backup } });
    single();
    h.registry.set(h.environments, [
      environment(),
      { ...environment(remote), connectionState: "offline" },
    ]);
    single();
  });

  it("lists each environment's current Home thread only as its shortcut", () => {
    using h = harness();
    const remoteHomeId = ThreadId.make("home:remote-current");
    h.registry.set(h.environments, [environment(), environment(remote)]);
    h.registry.set(h.settings(remote), {
      home: { threadId: remoteHomeId, watches: [], watchAll: false },
    });
    const thread = (environmentId: EnvironmentId, id: string) =>
      makeThreadShellFixture({ environmentId, id: ThreadId.make(id) });
    const list = createListThreadShellsAtom({
      threadsAtom: Atom.make<ReadonlyArray<Shell>>([
        thread(mac, homeId),
        thread(mac, "work"),
        thread(mac, "home:superseded"),
        thread(remote, remoteHomeId),
        thread(remote, "work"),
      ]),
      settingsValueAtom: h.settings,
    });

    expect(h.registry.get(list).map((shell) => [shell.environmentId, shell.id])).toEqual([
      [mac, "work"],
      [mac, "home:superseded"],
      [remote, "work"],
    ]);
    expect(
      h.registry
        .get(h.shortcuts)
        .map(({ label, thread }) => [label, thread.environmentId, thread.id]),
    ).toEqual([
      ["Home · mac", mac, homeId],
      ["Home · remote", remote, remoteHomeId],
    ]);
  });

  it("keeps an offline or reconnecting machine's cached Home reachable, marked by its state", () => {
    using h = harness();
    h.registry.set(h.environments, [
      environment(),
      { ...environment(remote), connectionState: "reconnecting" },
    ]);
    expect(
      h.registry
        .get(h.shortcuts)
        .map(({ label, connectionState, thread }) => [
          label,
          connectionState,
          thread.environmentId,
        ]),
    ).toEqual([
      ["Home · mac", "connected", mac],
      ["Home · remote", "reconnecting", remote],
    ]);
    h.registry.set(h.environments, [{ ...environment(), connectionState: "offline" }]);
    expect(
      h.registry
        .get(h.shortcuts)
        .map(({ connectionState, thread }) => [connectionState, thread.id]),
    ).toEqual([["offline", homeId]]);
  });

  it("hides unconfigured, unloaded, missing and archived Home conversations", () => {
    using h = harness();
    h.registry.set(h.settings(mac), null);
    expect(h.registry.get(h.shortcuts)).toEqual([]);
    h.registry.set(h.settings(mac), { home: { threadId: null, watches: [], watchAll: false } });
    expect(h.registry.get(h.shortcuts)).toEqual([]);
    h.registry.set(h.settings(mac), { home: { threadId: homeId, watches: [], watchAll: false } });
    h.registry.set(h.shells(`${mac}/${homeId}`), null);
    expect(h.registry.get(h.shortcuts)).toEqual([]);
    h.registry.set(
      h.shells(`${mac}/${homeId}`),
      makeThreadShellFixture({
        environmentId: mac,
        id: homeId,
        archivedAt: "2026-10-28T00:00:00.000Z",
      }),
    );
    expect(h.registry.get(h.shortcuts)).toEqual([]);
  });

  it("replaces the destination on settings updates and removes it on disable", () => {
    using h = harness();
    const replacement = ThreadId.make("home:replacement");
    h.registry.set(h.settings(mac), {
      home: { threadId: replacement, watches: [], watchAll: false },
    });
    expect(h.registry.get(h.shortcuts)[0]?.thread.id).toBe(replacement);
    h.registry.set(h.environments, [{ ...environment(), isEnabled: false }]);
    expect(h.registry.get(h.shortcuts)).toEqual([]);
    h.registry.set(h.environments, [environment(remote)]);
    expect(h.registry.get(h.shortcuts)[0]?.thread.environmentId).toBe(remote);
    h.registry.set(h.environments, []);
    expect(h.registry.get(h.shortcuts)).toEqual([]);
  });
});

it("keeps exactly the chosen Home on the main list through mixed versions, late peers and reconnect", () => {
  using h = harness();
  const current = (host = remote) => personalHome(h.registry.get(h.shortcuts), host);
  h.registry.set(h.environments, [environment(), environment(remote)]);
  h.registry.set(h.settings(remote), null);
  expect(current()).toBeUndefined();
  h.registry.set(h.settings(remote), { home: { threadId: homeId, watches: [], watchAll: false } });
  expect(personalHome(h.registry.get(h.shortcuts), undefined)).toBeUndefined();
  for (const connectionState of ["connected", "offline", "reconnecting", "connected"] as const) {
    h.registry.set(h.environments, [{ ...environment(remote), connectionState }, environment()]);
    expect(current()?.thread.environmentId).toBe(remote);
    expect(h.registry.get(h.shortcuts)).toHaveLength(2);
  }
  h.registry.set(h.shells(remote + "/" + homeId), null);
  expect(current()).toBeUndefined();
});
