import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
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

/** One row per enabled machine whose Home is on, labelled with the machine when there are several. */
export function createHomeShortcutsAtom<Thread extends HomeShortcutThread>(input: {
  readonly environmentsAtom: Atom.Atom<readonly HomeShortcutEnvironment[]>;
  readonly settingsValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerSettings, "home"> | null>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<Thread | null>;
}) {
  return Atom.make((get) => {
    const homes = get(input.environmentsAtom).flatMap((environment) => {
      // Cached Home stays reachable while its machine is offline; the list leaves it out either way.
      if (!environment.isEnabled) return [];
      const threadId = get(input.settingsValueAtom(environment.environmentId))?.home.threadId;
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
        homeThreadIdByEnvironment.set(
          environmentId,
          get(input.settingsValueAtom(environmentId))?.home.threadId ?? null,
        );
      }
      return homeThreadIdByEnvironment.get(environmentId);
    };
    const listed = threads.filter((thread) => homeThreadIdOf(thread.environmentId) !== thread.id);
    // Keep the source array when nothing is hidden, so its identity checks still hold.
    return listed.length === threads.length ? threads : listed;
  }).pipe(Atom.withLabel("client-runtime:list-thread-shells"));
}
