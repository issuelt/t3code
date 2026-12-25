import { describe, expect, it } from "vite-plus/test";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

import { makeManagedSettings } from "./managedSettings.ts";

describe("managed Home settings (fork)", () => {
  it.each([true, false])("applies a policy naming home.watchAll (locked: %s)", (locked) => {
    const managed = makeManagedSettings({ "home.watchAll": { value: true, locked } });
    if (managed._tag !== "Valid") throw new Error(managed.reason);
    const homeThreadId = ThreadId.make("home:rolled");
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      home: { ...DEFAULT_SERVER_SETTINGS.home, threadId: homeThreadId },
    };
    // A default starts users at the policy's value; a lock holds it over theirs.
    expect(managed.settings.defaults.home.watchAll).toBe(!locked);
    const applied = managed.settings.applyLocks(current);
    expect(applied.home.watchAll).toBe(locked);
    // The server's own Home thread stays its own: the policy names only watchAll.
    expect(applied.home.threadId).toBe(homeThreadId);
  });
});
