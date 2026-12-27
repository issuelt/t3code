import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";
import { useSyncExternalStore } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { useFloatingBottom } from "../../ui/bottomInsets.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { globalVoiceSession } from "../voice/voiceSession.ts";
import { holdsUnsavedWorkAtom, voiceIsBusy } from "./forkUpdates.ts";
import { installStoreUpdate, storeUpdateAtom } from "./storeUpdate.ts";

/**
 * The update to install, or null. Android's restart would lose a recording, attached files and
 * typed answers, so it is not offered while there are any; the next launch runs the update anyway.
 */
export function useStoreUpdate(): string | null {
  const update = useAtomValue(storeUpdateAtom);
  const holdsUnsavedWork = useAtomValue(holdsUnsavedWorkAtom);
  const isVoiceBusy = useSyncExternalStore(globalVoiceSession.subscribe, voiceIsBusy, voiceIsBusy);
  return Platform.OS === "android" && (holdsUnsavedWork || isVoiceBusy) ? null : update;
}

/** The update to offer, or null once the user has closed its notice. */
export function useOfferedStoreUpdate(): string | null {
  const update = useStoreUpdate();
  const dismissed = useAtomValue(preferencesAtom, (prefs) => prefs.dismissedStoreUpdate);
  return update === dismissed ? null : update;
}

/** Sits where HostPressurePill does, at its collapsed height. */
export function StoreUpdatePill(props: { readonly update: string }) {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const bottom = useFloatingBottom(12);
  const isAndroid = Platform.OS === "android";
  return (
    <View
      layout={{
        position: "absolute",
        left: insets.left + 16,
        right: insets.right + 16,
        bottom,
        height: 44,
        flexDirection: "row",
        alignItems: "center",
        borderWidth: 1,
        overflow: "hidden",
      }}
      style={{ background: theme.cardAlt, borderColor: theme.border, cornerRadius: 22 }}
    >
      <Icon name="arrow.down.circle" size={16} marginLeft={14} color={theme.icon} />
      <Text
        fontSize={13}
        fontWeight="medium"
        color={theme.foreground}
        numberOfLines={1}
        layout={{ flex: 1, minWidth: 0, marginLeft: 8 }}
      >
        {m(isAndroid ? msg("Update ready") : msg("Update available"))}
      </Text>
      <Pressable
        onPress={installStoreUpdate}
        layout={{ height: 44, justifyContent: "center", paddingLeft: 12, paddingRight: 12 }}
      >
        <Text fontSize={13} fontWeight="medium" color={theme.primaryText}>
          {m(isAndroid ? msg("Restart") : msg("Update"))}
        </Text>
      </Pressable>
      <Pressable
        onPress={() => void savePreferences({ dismissedStoreUpdate: props.update })}
        layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
      >
        <Icon name="xmark" size={12} color={theme.muted} />
      </Pressable>
    </View>
  );
}
