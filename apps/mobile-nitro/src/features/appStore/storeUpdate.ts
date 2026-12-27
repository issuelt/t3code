import {
  createHourlyCheck,
  fetchAppStoreUpdate,
  storePageUrl,
} from "@t3tools/client-runtime/app-store";
import * as Atom from "effect/reactivity/Atom";
import { Platform } from "nitro-ui-core";

import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { openUrl, t3Platform } from "../../platform/native.ts";
import { whenLaunchSettled } from "../../platform/startupTrace.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { checkForkUpdate, confirmForkUpdateStart, restartIntoForkUpdate } from "./forkUpdates.ts";

export const storePlatform = Platform.OS === "ios" ? "ios" : "android";

/** The newer store release this device can install, on Android the update its next start runs, or null. */
export const storeUpdateAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:store-update"),
);

async function readStoreUpdate(): Promise<string | null> {
  if (Platform.OS === "android") return checkForkUpdate();
  const build = t3Platform().getAppBuild();
  return fetchAppStoreUpdate({
    bundleId: build.bundleId,
    appVersion: build.version,
    osVersion: build.systemVersion,
  });
}

export function installStoreUpdateChecks(): () => void {
  const check = createHourlyCheck(async () => {
    appAtomRegistry.set(storeUpdateAtom, await readStoreUpdate());
  });
  // The lookup is a network call, so it stays out of cold launch, also when the app turns active
  // before launch has settled.
  const checkAfterLaunch = () => void whenLaunchSettled().then(check);
  checkAfterLaunch();
  const stopConfirming = confirmForkUpdateStart();
  const stopForegroundChecks = onAppStateChange((state) => {
    if (state === "active") checkAfterLaunch();
  });
  return () => {
    stopConfirming();
    stopForegroundChecks();
  };
}

export function installStoreUpdate(): void {
  if (Platform.OS === "android") void restartIntoForkUpdate();
  else openUrl(storePageUrl(storePlatform));
}
