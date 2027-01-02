import { createPersonalHomeAtom } from "@t3tools/client-runtime/state/home-shortcuts";
import {
  sessionDeniesScope,
  type createEnvironmentSessionAtoms,
} from "@t3tools/client-runtime/state/session";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

export function createPhoneHome(
  input: Parameters<typeof createPersonalHomeAtom>[0],
  save: (owner: ScopedThreadRef | null) => void,
) {
  const selection = createPersonalHomeAtom(input);
  const shortcut = Atom.make((get) => {
    const { owner, home, technical, technicalReady, conflict } = get(selection);
    if (!owner) return conflict ? { kind: "history" as const } : null;
    const env = get(input.environmentsAtom).find(
      (e) => e.isEnabled && e.environmentId === owner.environmentId,
    );
    if (!env || (!home && env.connectionState === "connected")) return null;
    return {
      kind: "home" as const,
      ref: owner,
      connectionState: env.connectionState,
      technical,
      technicalReady,
    };
  });
  const ownerAtom = Atom.make((get) => {
    const row = get(shortcut);
    return row?.kind === "home" ? row.ref : null;
  });
  const visible = Atom.make((get) => !!get(shortcut));
  const remember = Atom.make((get) => get(selection).remember);
  return {
    selection,
    shortcut,
    ownerAtom,
    historiesAtom: Atom.map(selection, (state) => state.hidden),
    visible,
    subscribe: (registry: AtomRegistry.AtomRegistry) =>
      registry.subscribe(
        remember,
        (owner) => {
          if (owner === undefined) return;
          const previous = registry.get(input.saved);
          if (
            previous?.environmentId !== owner?.environmentId ||
            previous?.threadId !== owner?.threadId
          )
            save(owner);
        },
        { immediate: true },
      ),
    forget: (registry: AtomRegistry.AtomRegistry, id: EnvironmentId) => {
      if (registry.get(input.saved)?.environmentId === id) save(null);
    },
  };
}

export type PhoneHome = ReturnType<typeof createPhoneHome>;

export function deniedHomeRead(session: ReturnType<typeof createEnvironmentSessionAtoms>) {
  return Atom.family((id: EnvironmentId) =>
    Atom.make((get) =>
      sessionDeniesScope(get(session.sessionStateAtom(id)), AuthOrchestrationReadScope),
    ),
  );
}

export function homeAction(
  state: Atom.Type<PhoneHome["selection"]>,
  id: EnvironmentId | null,
  threadId: string | null | undefined,
) {
  if (!id || !threadId) return null;
  if (state.home?.environmentId === id && state.home.threadId === threadId) return "fresh";
  if (state.claims.some((c) => c.environmentId === id && c.threadId === threadId)) return "claim";
  return state.disableable.some((c) => c.environmentId === id && c.threadId === threadId)
    ? "disable"
    : null;
}
