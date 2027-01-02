import { preferencesAtom, preferencesLoadedAtom, savePreferences } from "./preferences.ts";
import { environmentServerConfigsAtom, workspaceConnections } from "./environments.ts";
import { environmentSession } from "./server.ts";
import * as Atom from "effect/reactivity/Atom";
import { createLegacyHomeLookup } from "@t3tools/client-runtime/state/home-shortcuts";
import { createPhoneHome, deniedHomeRead } from "../../../mobile/src/state/phoneHome.ts";
import { createCaptainCommands } from "../../../mobile/src/features/home/captainClient.ts";
import { createHomeEnvironmentAtoms } from "@t3tools/client-runtime/state/home";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const homeEnvironment = createHomeEnvironmentAtoms(connectionAtomRuntime);

export const captainCommands = createCaptainCommands(connectionAtomRuntime);
export const phoneHome = createPhoneHome(
  {
    ...workspaceConnections,
    configs: environmentServerConfigsAtom,
    canRead: captainCommands.list.permissionAtom,
    canOperate: captainCommands.enableHome.permissionAtom,
    denied: deniedHomeRead(environmentSession),
    legacy: createLegacyHomeLookup(connectionAtomRuntime),
    saved: Atom.make((get) => {
      return get(preferencesLoadedAtom) ? get(preferencesAtom).homeOwner : undefined;
    }),
  },
  (homeOwner) => void savePreferences({ homeOwner }).catch(() => undefined),
);
