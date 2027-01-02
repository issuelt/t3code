import * as AsyncResult from "effect/reactivity/AsyncResult";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { appAtomRegistry } from "./atom-registry";
import { workspaceConnections } from "./workspace";
import { environmentServerConfigsAtom } from "./server";
import { environmentSession } from "./session";
import * as Atom from "effect/reactivity/Atom";
import { createLegacyHomeLookup } from "@t3tools/client-runtime/state/home-shortcuts";
import { createPhoneHome, deniedHomeRead } from "./phoneHome";
import { createCaptainCommands } from "../features/home/captainClient";
import { createHomeEnvironmentAtoms } from "@t3tools/client-runtime/state/home";

import { connectionAtomRuntime } from "../connection/runtime";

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
      const result = get(mobilePreferencesAtom);
      return AsyncResult.isSuccess(result) ? (result.value.homeOwner ?? null) : undefined;
    }),
  },
  (homeOwner) => void runAtomCommand(appAtomRegistry, saveMobilePreferences, { homeOwner }),
);
