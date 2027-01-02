import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { CaptainListResult } from "@t3tools/contracts/home";
import type { HomeOwnership } from "@t3tools/contracts/homeSettings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import {
  createPersonalHomeAtom,
  createListThreadShellsAtom,
  type HomeShortcutEnvironment,
} from "./homeShortcuts.ts";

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

const worker = EnvironmentId.make("worker");
const bare = EnvironmentId.make("bare");
const ids = [mac, remote, worker, bare];
const technicalId = ThreadId.make("captain:pinned");
const ref = (environmentId: EnvironmentId) => ({
  environmentId,
  threadId: ThreadId.make("home:" + environmentId),
});
function machine(
  id: EnvironmentId,
  proof: Partial<HomeOwnership> | null = {},
  overrides: Partial<ServerSettings["home"]> = {},
) {
  const threadId = ref(id).threadId;
  return {
    environment: { capabilities: { captainHome: true, homeOwnership: !!proof } },
    settings: {
      home: {
        threadId,
        watchAll: false,
        watches: [],
        ...(proof
          ? { ownership: { threadId, established: false, technicalThreadId: null, ...proof } }
          : {}),
        ...overrides,
      },
    },
  };
}

function discovery() {
  const environmentsAtom = Atom.make<readonly HomeShortcutEnvironment[]>(ids.map(environment));
  const isReadyAtom = Atom.make(true);
  const saved = Atom.make<ScopedThreadRef | null | undefined>(null);
  const denied = Atom.family((_id: EnvironmentId) => Atom.make(false));
  const canOperate = Atom.family((_id: EnvironmentId) => Atom.make(true));
  const legacy = Atom.family((_id: EnvironmentId) =>
    Atom.make<AsyncResult.AsyncResult<CaptainListResult, unknown>>(AsyncResult.initial()),
  );
  const configs = Atom.make(new Map(ids.map((id) => [id, machine(id)])));
  const selection = createPersonalHomeAtom({
    environmentsAtom,
    isReadyAtom,
    saved,
    configs,
    legacy,
    denied,
    canRead: () => Atom.make(true),
    canOperate,
  });
  const registry = AtomRegistry.make();
  registry.mount(selection);
  return {
    registry,
    saved,
    configs,
    environmentsAtom,
    isReadyAtom,
    legacy,
    denied,
    canOperate,
    read: () => registry.get(selection),
    set: (id: EnvironmentId, config: ReturnType<typeof machine>) =>
      registry.update(configs, (m) => new Map(m).set(id, config)),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

it("finds the one established Home on four machines despite stale .246 preferences", () => {
  using h = discovery();
  h.set(remote, machine(remote, { established: true, technicalThreadId: technicalId }));
  h.set(worker, machine(worker, { technicalThreadId: ThreadId.make("captain:worker") }));
  for (const stale of [ref(mac), null, ref(worker)]) {
    h.registry.set(h.saved, stale);
    h.registry.set(h.environmentsAtom, [...ids].reverse().map(environment));
    expect(h.read()).toMatchObject({
      home: ref(remote),
      technical: { environmentId: remote, threadId: technicalId },
      conflict: false,
      setup: null,
      remember: ref(remote),
    });
  }
});

it("requires unique, exact evidence and honors explicit over delivered over cosmetic", () => {
  using h = discovery();
  const delivery = { established: true, technicalDelivery: true, technicalThreadId: technicalId };
  h.set(mac, machine(mac, { established: true }));
  h.set(remote, machine(remote, delivery));
  expect(h.read().home).toEqual(ref(remote));
  h.set(worker, machine(worker, delivery));
  expect(h.read()).toMatchObject({ home: null, conflict: true });
  h.set(bare, machine(bare, { explicit: true }));
  expect(h.read().home).toEqual(ref(bare));
  h.set(remote, machine(remote, { explicit: true }));
  expect(h.read()).toMatchObject({ home: null, claims: [], conflict: true });
  h.set(remote, machine(remote, { explicit: true, threadId: homeId }));
  h.set(bare, machine(bare));
  expect(h.read()).toMatchObject({ home: null, complete: false, claims: [], disableable: [] });
  h.set(mac, machine(mac, { established: false }));
  h.set(remote, machine(remote, { established: false }));
  h.set(worker, machine(worker, { established: false }));
  h.registry.set(h.canOperate(worker), false);
  expect(h.read().claims).toEqual([ref(mac), ref(remote), ref(bare)]);
});

it("waits for all four legacy rosters and ignores worker activity and a cosmetic change alone", () => {
  using h = discovery();
  for (const id of ids) h.set(id, machine(id, null));
  for (const id of ids) {
    expect(h.read()).toMatchObject({ ready: false, home: null, setup: null });
    const home = {
      ...ref(id),
      name: "Renamed",
      job: "Home",
      face: "smile",
      color: "#ffd46a",
      shape: id === remote || id === mac ? "disk" : "spark",
      status: "idle" as const,
    };
    h.registry.set(
      h.legacy(id),
      AsyncResult.success({
        home,
        captains:
          id === remote || id === worker
            ? [{ ...home, threadId: technicalId, role: "technical", pinned: true }]
            : [],
      }),
    );
  }
  expect(h.read()).toMatchObject({
    home: ref(remote),
    technical: { environmentId: remote, threadId: technicalId },
  });
  h.registry.set(h.legacy(worker), AsyncResult.success({ captains: [] }));
  expect(h.read()).toMatchObject({ conflict: true, home: null, complete: false, claims: [] });
  h.set(mac, machine(mac, { explicit: true }));
  expect(h.read().home).toEqual(ref(mac));
  h.set(mac, machine(mac, { established: false }));
  h.registry.set(h.legacy(worker), AsyncResult.fail(new Error("failed")));
  expect(h.read()).toMatchObject({ home: null, complete: false, claims: [] });
});

it("holds the exact proven owner through startup and a missing connection until explicit removal", () => {
  using h = discovery();
  h.set(remote, machine(remote, { established: true }));
  h.registry.set(h.saved, undefined);
  expect(h.read().home).toBeNull();
  h.registry.set(h.saved, null);
  h.registry.set(h.environmentsAtom, [
    environment(remote),
    { ...environment(mac), connectionState: "connecting" },
  ]);
  expect(h.read()).toMatchObject({ home: null, ready: false });
  h.registry.set(h.saved, ref(remote));
  expect(h.read().home).toEqual(ref(remote));
  h.registry.set(h.isReadyAtom, false);
  expect(h.read()).toMatchObject({ home: null, owner: ref(remote) });
  h.registry.set(h.isReadyAtom, true);
  h.registry.set(h.environmentsAtom, [
    environment(mac),
    { ...environment(remote), connectionState: "reconnecting" },
  ]);
  expect(h.read()).toMatchObject({ home: null, owner: ref(remote), technical: null, setup: null });
  h.registry.set(h.environmentsAtom, [environment(mac)]);
  expect(h.read()).toMatchObject({ home: null, owner: ref(remote), remember: undefined });
  h.registry.set(h.saved, null);
  expect(h.read().home).toEqual(ref(mac));
});

it("never reads an unauthorized roster or exposes a denied saved Home", () => {
  using h = discovery();
  h.set(mac, machine(mac, null));
  h.registry.set(h.denied(mac), true);
  h.set(remote, machine(remote, { established: true }));
  expect(h.read()).toMatchObject({ ready: true, home: ref(remote) });
  h.registry.set(h.saved, ref(mac));
  expect(h.read()).toMatchObject({ home: null, owner: null, technical: null, remember: undefined });
});

it("follows only a mutually confirmed promotion of the exact offline owner's thread", () => {
  using h = discovery();
  const primary = ref(mac);
  h.registry.set(h.saved, primary);
  h.registry.set(h.environmentsAtom, [
    { ...environment(mac), connectionState: "offline" },
    environment(remote),
  ]);
  h.set(mac, machine(mac, {}, { backup: { environmentId: remote, threadId: primary.threadId } }));
  h.set(remote, machine(remote, {}, { promotedFrom: mac }));
  expect(h.read().home).toBeNull();
  const promoted = { ...primary, environmentId: remote };
  h.set(
    remote,
    machine(
      remote,
      { threadId: primary.threadId },
      { promotedFrom: mac, threadId: primary.threadId },
    ),
  );
  expect(h.read()).toMatchObject({ home: promoted, remember: promoted });
  h.registry.set(h.environmentsAtom, [environment(mac), environment(remote)]);
  expect(h.read()).toMatchObject({ home: promoted, conflict: false });
});

it("offers fresh setup only after complete discovery of disabled Homes and only with operate", () => {
  using h = discovery();
  for (const id of ids) h.set(id, machine(id, {}, { threadId: null }));
  h.registry.set(h.isReadyAtom, false);
  expect(h.read().setup).toBeNull();
  h.registry.set(h.isReadyAtom, true);
  h.registry.set(h.canOperate(bare), false);
  expect(h.read().setup).toBe(mac);
  h.registry.set(h.environmentsAtom, [...ids].reverse().map(environment));
  expect(h.read().setup).toBe(mac);
});

it("resolves a uniquely established connected Home while secondary peers are offline, without electing bare Homes or offering setup", () => {
  using h = discovery();
  const delivery = { established: true, technicalDelivery: true, technicalThreadId: technicalId };
  h.set(remote, machine(remote, delivery));
  h.set(mac, machine(mac, { established: false }));
  // Initial transient startup still waits before choosing.
  h.registry.set(h.environmentsAtom, [
    environment(remote),
    { ...environment(mac), connectionState: "connecting" },
  ]);
  expect(h.read()).toMatchObject({
    ready: false,
    home: null,
    conflict: false,
    setup: null,
    remember: undefined,
  });
  // Settled offline/reconnecting/error peers never lock out the real Home.
  for (const state of ["offline", "reconnecting", "error"] as const) {
    h.registry.set(h.saved, null);
    h.registry.set(h.environmentsAtom, [
      environment(remote),
      { ...environment(mac), connectionState: state },
    ]);
    expect(h.read()).toMatchObject({
      ready: true,
      home: ref(remote),
      technical: { environmentId: remote, threadId: technicalId },
      conflict: false,
      setup: null,
      remember: ref(remote),
    });
  }
  // A stale saved choice on another connected bare Home still converges on the real owner.
  h.registry.set(h.saved, ref(worker));
  h.registry.set(h.environmentsAtom, [
    environment(remote),
    environment(worker),
    { ...environment(mac), connectionState: "offline" },
  ]);
  expect(h.read()).toMatchObject({
    home: ref(remote),
    technical: { environmentId: remote, threadId: technicalId },
    remember: ref(remote),
    conflict: false,
  });
  // An uncached offline legacy peer must not veto a unique connected delivered Home.
  h.registry.update(h.configs, (m) => {
    const next = new Map(m);
    next.delete(mac);
    return next;
  });
  h.registry.set(h.saved, null);
  expect(h.read()).toMatchObject({
    ready: true,
    home: ref(remote),
    conflict: false,
    remember: ref(remote),
  });
  // Bare Homes never auto-elect while a peer is offline, and incomplete discovery blocks claims.
  h.set(remote, machine(remote, { established: false }));
  expect(h.read()).toMatchObject({
    ready: true,
    complete: false,
    home: null,
    owner: null,
    conflict: true,
    setup: null,
    claims: [],
    disableable: [],
    remember: undefined,
  });
  expect(h.read().histories).toEqual([ref(remote), ref(worker)]);
  // Two explicit Homes block claims; disabling one is offered only after complete discovery.
  h.set(remote, machine(remote, { explicit: true }));
  h.set(worker, machine(worker, { explicit: true }));
  expect(h.read()).toMatchObject({
    ready: true,
    complete: false,
    home: null,
    owner: null,
    conflict: true,
    claims: [],
    disableable: [],
  });
  h.registry.set(h.environmentsAtom, [environment(remote), environment(worker)]);
  h.registry.set(h.canOperate(worker), false);
  expect(h.read()).toMatchObject({
    ready: true,
    complete: true,
    home: null,
    owner: null,
    conflict: true,
    claims: [],
    disableable: [ref(remote)],
  });
  h.set(remote, machine(remote, {}, { threadId: null }));
  expect(h.read()).toMatchObject({
    ready: true,
    complete: true,
    home: ref(worker),
    owner: ref(worker),
    conflict: false,
    disableable: [],
  });
  h.registry.set(h.canOperate(worker), true);
  h.set(worker, machine(worker, { established: false }));
  h.set(remote, machine(remote, { established: false }));
  h.registry.set(h.environmentsAtom, [
    environment(remote),
    environment(worker),
    environment(bare),
    { ...environment(mac), connectionState: "offline" },
  ]);
  // A stale saved bare Home must not win when two other online Homes tie at a higher tier.
  h.set(remote, machine(remote, delivery));
  h.set(bare, machine(bare, delivery));
  h.registry.set(h.saved, ref(worker));
  expect(h.read()).toMatchObject({
    ready: true,
    complete: false,
    home: null,
    owner: null,
    conflict: true,
    setup: null,
    claims: [],
    disableable: [],
    remember: undefined,
  });
  h.set(remote, machine(remote, { established: false }));
  h.set(bare, machine(bare, { established: false }));
  h.registry.set(h.saved, null);
  h.registry.set(h.environmentsAtom, [
    environment(remote),
    environment(worker),
    { ...environment(mac), connectionState: "offline" },
  ]);
  // Cached offline strong owner blocks switching to an online peer.
  h.set(mac, machine(mac, { explicit: true }));
  expect(h.read()).toMatchObject({
    home: null,
    owner: ref(mac),
    conflict: false,
    claims: [],
    remember: undefined,
  });
  // Zero connected Homes with an offline peer still never offers fresh setup.
  h.set(remote, machine(remote, {}, { threadId: null }));
  h.set(worker, machine(worker, {}, { threadId: null }));
  h.registry.update(h.configs, (m) => {
    const next = new Map(m);
    next.delete(mac);
    return next;
  });
  expect(h.read()).toMatchObject({ home: null, setup: null, conflict: false });
});

it("keeps a single Home shortcut, separates identical IDs and preserves other conversations in history and search", () => {
  using h = discovery();
  h.set(remote, machine(remote, { established: true }));
  h.set(mac, machine(mac, { threadId: ref(remote).threadId }, { threadId: ref(remote).threadId }));
  const { owner, hidden, histories } = h.read();
  expect(histories).toContainEqual({ environmentId: mac, threadId: ref(remote).threadId });
  const work = { environmentId: remote, id: ThreadId.make("work") };
  const older = { environmentId: remote, id: homeId };
  const threadsAtom = Atom.make([
    ...hidden.map((r) => ({ environmentId: r.environmentId, id: r.threadId })),
    work,
    older,
  ]);
  const ownerAtom = Atom.make(owner);
  const list = createListThreadShellsAtom({
    threadsAtom,
    ownerAtom,
    historiesAtom: Atom.make(hidden),
  });
  const search = createListThreadShellsAtom({ threadsAtom, ownerAtom });
  expect(h.registry.get(list)).toEqual([work, older]);
  expect(h.registry.get(search)).toContainEqual({ environmentId: mac, id: ref(remote).threadId });
  expect(h.registry.get(search)).not.toContainEqual({
    environmentId: remote,
    id: ref(remote).threadId,
  });
});

it("does not follow the old thread on replacement, disable or a revoked session", () => {
  using h = discovery();
  h.registry.set(h.saved, ref(remote));
  h.registry.set(h.environmentsAtom, [environment(remote)]);
  h.set(remote, machine(remote, { threadId: homeId, explicit: true }, { threadId: homeId }));
  expect(h.read().remember).toEqual({ environmentId: remote, threadId: homeId });
  h.set(remote, machine(remote, {}, { threadId: null }));
  expect(h.read()).toMatchObject({ home: null, remember: null, setup: remote });
});
