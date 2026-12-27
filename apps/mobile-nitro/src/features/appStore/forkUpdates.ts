import { T3ForkUpdates } from "app-t3platform";
import { Platform } from "nitro-ui-core";

import { whenLaunchSettled } from "../../platform/startupTrace.ts";
import { flushComposerDrafts } from "../../state/composerDrafts.ts";

/** A bundle that breaks right after its first screen must not count as started. */
const CONFIRM_DELAY_MS = 5_000;

let native: T3ForkUpdates | undefined;
const forkUpdates = () => (native ??= new T3ForkUpdates());

export async function checkForkUpdate(): Promise<string | null> {
  return (await forkUpdates().check()) ?? null;
}

/** The version of the over-the-air update that runs now, or null on the installed app's own code. */
export function runningForkUpdate(): string | null {
  return Platform.OS === "android" ? (forkUpdates().runningVersion() ?? null) : null;
}

/** Call once the app is on screen. The native side drops an update that never gets here. */
export function confirmForkUpdateStart(): () => void {
  if (runningForkUpdate() === null) return () => undefined;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  void whenLaunchSettled().then(() => {
    if (!stopped) timer = setTimeout(() => forkUpdates().confirmStart(), CONFIRM_DELAY_MS);
  });
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export async function restartIntoForkUpdate(): Promise<void> {
  await flushComposerDrafts();
  forkUpdates().restart();
}
