import { useAtomValue } from "@effect/atom-react";
import { readAloudButtonAction } from "@t3tools/client-runtime/read-aloud";
import { DEFAULT_READ_ALOUD_SETTINGS, type ReadAloudSettings } from "@t3tools/contracts/readAloud";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { readAloudController, readAloudSupported, warmReadAloud } from "./playback.ts";
import { alertReadAloudError, type ReadAloudTarget } from "./readAloudView.ts";

/** The saved read-aloud settings; off where this device cannot play speech. */
export function useReadAloudSettings(): ReadAloudSettings {
  const settings = useAtomValue(preferencesAtom, (preferences) => preferences.readAloud);
  return readAloudSupported ? settings : DEFAULT_READ_ALOUD_SETTINGS;
}

/**
 * The reply as read aloud knows it; undefined while read aloud is off or the reply unfinished, so a
 * streaming reply's view is not bound again with every piece of text.
 */
export function useReadAloudTarget(
  threadRef: ScopedThreadRef,
  messageId: string,
  markdown: string,
  finished: boolean,
): ReadAloudTarget | undefined {
  const enabled = useReadAloudSettings().provider !== "off" && finished;
  const { environmentId, threadId } = threadRef;
  const windowsDrivePaths = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.windowsDrivePaths,
  );
  return useMemo(
    () =>
      enabled
        ? {
            id: `${environmentId}:${threadId}:${messageId}`,
            markdown,
            windowsDrivePaths,
          }
        : undefined,
    [enabled, environmentId, threadId, messageId, markdown, windowsDrivePaths],
  );
}

const BUTTON_LAYOUT = {
  width: 30,
  height: 30,
  alignItems: "center",
  justifyContent: "center",
} as const;

/** apps/mobile's ReadAloudButton, beside a finished reply's other actions. */
export function ReadAloudButton(props: { readonly target: ReadAloudTarget }) {
  const theme = useTheme();
  const m = useMessages();
  const settings = useReadAloudSettings();
  const { id, markdown, windowsDrivePaths } = props.target;
  const action = useSyncExternalStore(readAloudController.subscribe, () =>
    readAloudButtonAction(readAloudController.getSnapshot(), id),
  );
  // Loading the environment's local model while replies are on screen hides its start from the tap.
  useEffect(() => warmReadAloud(settings), [settings]);
  if (settings.provider === "off") return null;
  return (
    <Pressable
      onPress={() =>
        void readAloudController
          .toggle(id, markdown, settings, { windowsDrivePaths })
          .then(() => alertReadAloudError(id))
      }
      accessibilityTitle={
        action === "cancel"
          ? m(msg("Cancel speech generation"))
          : action === "stop"
            ? m(msg("Stop reading"))
            : action === "resume"
              ? m(msg("Resume reading"))
              : m(msg("Read aloud"))
      }
      layout={BUTTON_LAYOUT}
    >
      <Icon
        name="speaker.wave.2"
        size={14}
        color={action === "read" ? theme.iconSubtle : theme.foreground}
      />
    </Pressable>
  );
}
