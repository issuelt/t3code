import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import { isHomeThreadId, type CaptainListResult } from "@t3tools/contracts/home";
import type { HomeOwnership } from "@t3tools/contracts/homeSettings";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createGuardedEnvironmentRpcQuery } from "./runtime.ts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentConnectionSummary } from "./presentation.ts";

export type HomeShortcutEnvironment = Pick<
  EnvironmentConnectionSummary,
  "environmentId" | "environmentLabel" | "isEnabled" | "connectionState"
>;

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

export interface HomeConnections {
  environmentsAtom: Atom.Atom<readonly HomeShortcutEnvironment[]>;
  isReadyAtom: Atom.Atom<boolean>;
}

export function createLegacyHomeLookup<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createGuardedEnvironmentRpcQuery(runtime, {
    label: "personal-home:legacy",
    tag: "captain.list",
    idleTtlMs: 0,
  });
  return (environmentId: EnvironmentId) => list({ environmentId, input: {} });
}

function legacyOwnership(
  ref: ScopedThreadRef,
  roster: CaptainListResult,
): HomeOwnership | undefined {
  const { home, captains } = roster;
  if (
    !home ||
    home.environmentId !== ref.environmentId ||
    home.threadId !== ref.threadId ||
    home.status === "unavailable"
  )
    return;
  const technical = captains.filter(
    (c) =>
      c.environmentId === ref.environmentId &&
      c.role === "technical" &&
      c.pinned &&
      c.status !== "unavailable",
  );
  if (technical.length > 1) return;
  // .245 and .246 return the default portrait even for a never-used Home.
  const customized = home.shape !== "spark" || home.color !== "#ffd46a" || home.face !== "smile";
  return {
    threadId: ref.threadId,
    established: customized && technical.length === 1,
    technicalThreadId: technical[0]?.threadId ?? null,
  };
}

interface Candidate {
  ref: ScopedThreadRef;
  evidence: HomeOwnership | undefined;
  claimable: boolean;
}

function strongOwner(candidates: Candidate[], connected: readonly Candidate[]) {
  const explicit = candidates.filter((c) => c.evidence?.explicit);
  if (explicit.length) return explicit.length === 1 ? explicit[0] : undefined;
  // A live connected host without evidence still blocks ranking below explicit.
  if (connected.some((c) => !c.evidence)) return;
  const routed = candidates.filter(
    (c) => c.evidence?.technicalDelivery && c.evidence.technicalThreadId,
  );
  if (routed.length) return routed.length === 1 ? routed[0] : undefined;
  const established = candidates.filter((c) => c.evidence?.established);
  return established.length === 1 ? established[0] : undefined;
}

function uniqueOwner(candidates: Candidate[]) {
  if (candidates.length === 1) return candidates[0];
  return strongOwner(candidates, candidates);
}

const sameRef = (a: ScopedThreadRef | null, b: ScopedThreadRef | null) =>
  a?.environmentId === b?.environmentId && a?.threadId === b?.threadId;

type HomeConfig = Pick<ServerConfig, "homeWorkspaceRoot"> & {
  environment: {
    capabilities: Pick<
      ServerConfig["environment"]["capabilities"],
      "homeOwnership" | "captainHome"
    >;
  };
  settings: Pick<ServerSettings, "home">;
};

export function createPersonalHomeAtom(
  input: HomeConnections & {
    configs: Atom.Atom<ReadonlyMap<EnvironmentId, HomeConfig>>;
    canRead: (id: EnvironmentId) => Atom.Atom<boolean>;
    canOperate: (id: EnvironmentId) => Atom.Atom<boolean>;
    denied?: (id: EnvironmentId) => Atom.Atom<boolean>;
    saved: Atom.Atom<ScopedThreadRef | null | undefined>;
    backup?: Atom.Atom<{ primary: EnvironmentId; backup: EnvironmentId; thread: ThreadId } | null>;
    local?: Atom.Atom<EnvironmentId | null>;
    legacy?: (id: EnvironmentId) => Atom.Atom<AsyncResult.AsyncResult<CaptainListResult, unknown>>;
  },
) {
  return Atom.make((get) => {
    const saved = get(input.saved);
    const configs = get(input.configs);
    const settings = new Map<EnvironmentId, ServerSettings["home"]>();
    const ids = new Set<EnvironmentId>();
    const offlineIds = new Set<EnvironmentId>();
    const eligible: EnvironmentId[] = [];
    const initialized = get(input.isReadyAtom) && saved !== undefined;
    let allConnected = initialized;
    let settled = initialized;
    const hidden: ScopedThreadRef[] = [];
    for (const env of get(input.environmentsAtom)) {
      const id = env.environmentId;
      if (!env.isEnabled || (input.denied && get(input.denied(id)))) continue;
      const config = configs.get(id);
      const hiddenId = config?.settings.home.threadId ?? config?.settings.home.backup?.threadId;
      if (hiddenId) hidden.push({ environmentId: id, threadId: hiddenId });
      if (env.connectionState !== "connected") {
        allConnected = false;
        // Wait only through initial startup attempts, never forever for an offline or asleep peer.
        if (env.connectionState === "available" || env.connectionState === "connecting") {
          settled = false;
        }
        if (config && config.settings.home.threadId) {
          settings.set(id, config.settings.home);
          offlineIds.add(id);
        }
        continue;
      }
      if (!config || !get(input.canRead(id))) {
        allConnected = false;
        settled = false;
        continue;
      }
      const home = config.settings.home;
      settings.set(id, home);
      const supported = config.environment.capabilities.captainHome || config.homeWorkspaceRoot;
      if (supported || home.threadId) ids.add(id);
      if (supported && !home.threadId && get(input.canOperate(id))) eligible.push(id);
    }
    // A missing registration is not proof of removal. Only the explicit removal action forgets it.
    if (saved && !ids.has(saved.environmentId)) allConnected = false;
    const successors = promotedHomes(settings);
    const trusted = input.backup && get(input.backup);
    if (
      trusted &&
      saved?.environmentId === trusted.primary &&
      saved.threadId === trusted.thread &&
      (!settings.has(trusted.primary) || offlineIds.has(trusted.primary)) &&
      settings.get(trusted.backup)?.promotedFrom === trusted.primary &&
      settings.get(trusted.backup)?.threadId === trusted.thread &&
      ids.has(trusted.backup) &&
      !(input.denied && get(input.denied(trusted.primary)))
    ) {
      successors.set(trusted.backup, trusted.primary);
    }
    const retired = new Set(successors.values());
    const candidates: Candidate[] = [];
    const offlineCandidates: Candidate[] = [];
    for (const [environmentId, home] of settings) {
      const threadId = home.threadId;
      if (!threadId || retired.has(environmentId)) continue;
      const ref = { environmentId, threadId };
      const config = configs.get(environmentId);
      const caps = config?.environment.capabilities;
      let evidence = home.ownership?.threadId === threadId ? home.ownership : undefined;
      if (offlineIds.has(environmentId)) {
        offlineCandidates.push({ ref, evidence, claimable: false });
        continue;
      }
      if (!ids.has(environmentId)) continue;
      if (!caps?.homeOwnership && caps?.captainHome && input.legacy && isHomeThreadId(threadId)) {
        const roster = get(input.legacy(environmentId));
        if (roster.waiting || AsyncResult.isInitial(roster)) {
          allConnected = false;
          settled = false;
        } else if (AsyncResult.isSuccess(roster)) evidence = legacyOwnership(ref, roster.value);
      }
      candidates.push({
        ref,
        evidence,
        claimable:
          !!caps?.homeOwnership &&
          !!evidence &&
          isHomeThreadId(threadId) &&
          get(input.canOperate(environmentId)),
      });
    }
    const previous = saved ?? null;
    const denied = previous && input.denied && get(input.denied(previous.environmentId));
    const retained = candidates.find(
      (c) =>
        sameRef(c.ref, previous) ||
        (previous &&
          successors.get(c.ref.environmentId) === previous.environmentId &&
          c.ref.threadId === previous.threadId),
    );
    const previousPromoted =
      previous !== null &&
      retained !== undefined &&
      successors.get(retained.ref.environmentId) === previous.environmentId &&
      retained.ref.threadId === previous.threadId;
    const previousOffline =
      previous !== null && !denied && !previousPromoted && !ids.has(previous.environmentId);
    const allCandidates = [...candidates, ...offlineCandidates];
    const hasStrongEvidence = allCandidates.some(
      (c) =>
        c.evidence?.explicit ||
        (c.evidence?.technicalDelivery && c.evidence.technicalThreadId) ||
        c.evidence?.established,
    );
    let chosen: Candidate | undefined;
    let offlineOwner: ScopedThreadRef | null = null;
    if (!previousOffline && !denied) {
      if (allConnected) {
        chosen = uniqueOwner(candidates);
      } else if (settled) {
        const strong = strongOwner(allCandidates, candidates);
        if (strong) {
          if (ids.has(strong.ref.environmentId)) chosen = strong;
          else offlineOwner = strong.ref;
        } else if (retained && !hasStrongEvidence) {
          chosen = retained;
        }
      } else if (initialized) {
        chosen = retained;
      }
    }
    const home = chosen?.ref ?? null;
    const previousDisabled =
      previous !== null &&
      ids.has(previous.environmentId) &&
      settings.get(previous.environmentId)?.threadId === null;
    const owner =
      home ??
      offlineOwner ??
      (denied ||
      previousDisabled ||
      (allConnected && !previousOffline) ||
      (settled && hasStrongEvidence && !previousOffline)
        ? null
        : previous);
    const technicalId = chosen?.evidence?.technicalThreadId;
    const technical =
      home && technicalId ? { environmentId: home.environmentId, threadId: technicalId } : null;
    const conflict = settled && !owner && candidates.length > 0;
    const local = input.local && get(input.local);
    const setup =
      allConnected && !candidates.length
        ? local && eligible.includes(local)
          ? local
          : (eligible.sort()[0] ?? null)
        : null;
    const shouldRemember =
      !denied &&
      !sameRef(owner, previous) &&
      ((allConnected && !previousOffline) ||
        chosen !== undefined ||
        (previousDisabled && owner === null));
    const explicitCandidates = allCandidates.filter((c) => c.evidence?.explicit);
    const allVerified = allConnected && !candidates.some((c) => !c.evidence);
    return {
      home,
      owner,
      technical,
      ready: settled,
      complete: allVerified,
      conflict,
      setup,
      ids,
      hidden,
      technicalReady: !!chosen?.evidence,
      remember: shouldRemember ? owner : undefined,
      claims:
        allVerified && conflict && explicitCandidates.length === 0
          ? candidates.filter((c) => c.claimable).map((c) => c.ref)
          : [],
      disableable:
        allVerified && conflict && explicitCandidates.length > 1
          ? candidates
              .filter(
                (c) =>
                  c.evidence?.explicit &&
                  configs.get(c.ref.environmentId)?.environment.capabilities.homeOwnership ===
                    true &&
                  get(input.canOperate(c.ref.environmentId)),
              )
              .map((c) => c.ref)
          : [],
      histories: candidates.filter((c) => !sameRef(c.ref, owner)).map((c) => c.ref),
    };
  }).pipe(Atom.withLabel("client-runtime:personal-home"));
}

export function createListThreadShellsAtom<
  Thread extends { readonly environmentId: EnvironmentId; readonly id: string },
>(input: {
  readonly threadsAtom: Atom.Atom<ReadonlyArray<Thread>>;
  readonly ownerAtom: Atom.Atom<ScopedThreadRef | null>;
  readonly historiesAtom?: Atom.Atom<readonly ScopedThreadRef[]>;
}) {
  return Atom.make((get) => {
    const threads = get(input.threadsAtom);
    const owner = get(input.ownerAtom);
    const hidden = input.historiesAtom ? get(input.historiesAtom) : [];
    if (!owner && !hidden.length) return threads;
    const homes = new Map(hidden.map((ref) => [ref.environmentId, ref.threadId]));
    const listed = threads.filter(
      (thread) =>
        !(owner?.environmentId === thread.environmentId && owner.threadId === thread.id) &&
        homes.get(thread.environmentId) !== thread.id,
    );
    return listed.length === threads.length ? threads : listed;
  }).pipe(Atom.withLabel("client-runtime:list-thread-shells"));
}
