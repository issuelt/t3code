import {
  createLegacyHomeLookup,
  createPersonalHomeAtom,
} from "@t3tools/client-runtime/state/home-shortcuts";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";
import { environmentPresentations } from "./presentation";
import { localEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentSession, sessionHasScope } from "./session";
import { expectsPrimaryEnvironment } from "./shell";

const storageKey = "captains.homeOwner";
const Owner = Schema.NullOr(ScopedThreadRef);
const readOwner = () => readLocalStorageValue(storageKey, null, Owner);
export const rememberHome = (ref: ScopedThreadRef | null) =>
  writeLocalStorageValue(storageKey, ref, null, Owner, { keepRejected: true });

export function forgetRemovedHome(id: EnvironmentId) {
  if (readOwner()?.environmentId === id) rememberHome(null);
}

const saved = Atom.make((get) => {
  if (typeof window !== "undefined")
    get.addFinalizer(subscribeLocalStorageKey(storageKey, () => get.setSelf(readOwner())));
  return readOwner();
});

export const BackupPreference = Schema.NullOr(
  Schema.Struct({ primary: EnvironmentId, backup: EnvironmentId, thread: ThreadId }),
);
const backup = Atom.make((get) => {
  const read = () => readLocalStorageValue("captains.backup", null, BackupPreference);
  if (typeof window !== "undefined")
    get.addFinalizer(subscribeLocalStorageKey("captains.backup", () => get.setSelf(read())));
  return read();
});

const personalHome = createPersonalHomeAtom({
  saved,
  backup,
  local: localEnvironmentIdAtom,
  isReadyAtom: Atom.make(
    (get) =>
      get(environmentCatalog.catalogValueAtom).isReady &&
      (!expectsPrimaryEnvironment() ||
        Array.from(get(environmentPresentations.presentationsAtom).values()).some(
          (p) => p.entry.target._tag === "PrimaryConnectionTarget",
        )),
  ),
  environmentsAtom: Atom.make((get) =>
    Array.from(
      get(environmentPresentations.presentationsAtom),
      ([environmentId, { entry, connection }]) => ({
        environmentId,
        environmentLabel: entry.target.label,
        isEnabled: entry.enabled,
        connectionState: connection.phase,
      }),
    ),
  ),
  configs: Atom.make(
    (get) =>
      new Map(
        Array.from(get(environmentPresentations.presentationsAtom)).flatMap(([id, p]) =>
          p.serverConfig ? [[id, p.serverConfig] as const] : [],
        ),
      ),
  ),
  canRead: Atom.family((id: EnvironmentId) =>
    Atom.map(environmentSession.sessionStateAtom(id), (s) =>
      sessionHasScope(s, AuthOrchestrationReadScope),
    ),
  ),
  denied: Atom.family((id: EnvironmentId) =>
    Atom.map(environmentSession.sessionStateAtom(id), (s) =>
      sessionDeniesScope(s, AuthOrchestrationReadScope),
    ),
  ),
  canOperate: Atom.family((id: EnvironmentId) =>
    Atom.map(environmentSession.sessionStateAtom(id), (s) =>
      sessionHasScope(s, AuthOrchestrationOperateScope),
    ),
  ),
  legacy: createLegacyHomeLookup(connectionAtomRuntime),
});

export const homeSelectionAtom = Atom.make((get) => {
  const selection = get(personalHome);
  return {
    ...selection,
    host: selection.owner?.environmentId ?? selection.setup,
    canSetup: selection.setup !== null,
    readableThreadId:
      selection.owner &&
      get(environmentPresentations.presentationsAtom).get(selection.owner.environmentId)
        ?.serverConfig?.settings.home.threadId === selection.owner.threadId
        ? selection.owner.threadId
        : null,
  };
}).pipe(Atom.withLabel("web:home-selection"));

export function isPersonalHome(ref: ScopedThreadRef) {
  const current = appAtomRegistry.get(homeSelectionAtom).home;
  return current?.environmentId === ref.environmentId && current.threadId === ref.threadId;
}
