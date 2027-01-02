import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveHomeSelection } from "@t3tools/client-runtime/state/home-shortcuts";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { environmentCatalog } from "../connection/catalog";
import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";
import { environmentPresentations } from "./presentation";
import { localEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentSession, sessionHasScope } from "./session";

const storageKey = "captains.homeHost";
const HostPreference = Schema.NullOr(EnvironmentId);
export const chooseHome = (id: EnvironmentId | null) =>
  writeLocalStorageValue(storageKey, id, null, HostPreference, { keepRejected: true });
// Only a successful explicit removal releases this preference. Connection and
// permission snapshots can omit a registered host even after startup.
export function forgetRemovedHome(id: EnvironmentId) {
  if (readLocalStorageValue(storageKey, null, HostPreference) === id) chooseHome(null);
}
const preferenceAtom = Atom.make((get) => {
  const read = () => readLocalStorageValue(storageKey, null, HostPreference);
  if (typeof window !== "undefined")
    get.addFinalizer(subscribeLocalStorageKey(storageKey, () => get.setSelf(read())));
  return read();
});

export const homeSelectionAtom = Atom.make((get) => {
  const preference = get(preferenceAtom);
  const settings = new Map<EnvironmentId, ServerSettings["home"]>();
  const hosts = [];
  let complete = true;
  let ready = get(environmentCatalog.catalogValueAtom).isReady;
  for (const [id, { entry, serverConfig: config, connection }] of get(
    environmentPresentations.presentationsAtom,
  )) {
    if (!entry.enabled) continue;
    if (!config) complete = false;
    const connected = connection.phase === "connected";
    const session = get(environmentSession.sessionStateAtom(id));
    if (sessionDeniesScope(session, AuthOrchestrationReadScope)) continue;
    const readable = sessionHasScope(session, AuthOrchestrationReadScope);
    if (
      connection.phase === "connecting" ||
      connection.phase === "reconnecting" ||
      (connected && (!config || !readable)) ||
      (!readable && !!config?.settings.home.threadId)
    )
      ready = false;
    if (
      !config ||
      !readable ||
      (!config.settings.home.threadId &&
        !config.homeWorkspaceRoot &&
        !config.environment.capabilities.captainHome)
    )
      continue;
    settings.set(id, config.settings.home);
    hosts.push({
      id,
      enabled: !!config.settings.home.threadId,
      connected,
      canEnable: sessionHasScope(session, AuthOrchestrationOperateScope),
    });
  }
  const selection = resolveHomeSelection(
    preference,
    get(localEnvironmentIdAtom),
    hosts,
    settings,
    ready,
  );
  const { host, current } = selection;
  const threadId = host && settings.get(host)?.threadId;
  const home =
    current && threadId?.startsWith("home:") ? scopeThreadRef(current.id, threadId) : null;
  return {
    ...selection,
    canSetup: complete && selection.canSetup,
    preference,
    readableThreadId: threadId,
    home,
    ready,
    ids: new Set(hosts.filter((h) => h.connected).map((h) => h.id)),
  };
}).pipe(Atom.withLabel("web:home-selection"));
