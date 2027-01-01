import { useAtomSet } from "@effect/atom-react";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { rosterHostAtom } from "../../../../mobile/src/features/home/captainClient.ts";
import { CaptainShelf } from "../../../../mobile/src/features/home/CaptainShelf.tsx";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { useCaptainUI } from "./CaptainControls.tsx";
import { useMessages } from "../../i18n/messages.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { warmThread } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { StatusDot } from "../settings/EnvironmentRows.tsx";
import {
  PROJECT_ICON_SIZE,
  SIDEBAR_ROW_LAYOUT,
  SIDEBAR_ROW_RADIUS,
  SIDEBAR_SLIM_CONTAINER_LAYOUT,
  SLIM_CONTAINER_LAYOUT,
  TITLE_LINE_HEIGHT,
} from "./ThreadListRow.tsx";

/** A machine's Home, first in the thread list, with a dot while its machine is not connected. */
export function HomeShortcutRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly label: string;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly selected: boolean;
  readonly expanded: boolean;
  readonly selectedKey: string | null;
  readonly sidebarPane: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const connected = props.connectionState === "connected";
  const selectedInSidebar = props.sidebarPane && props.selected;
  const color = selectedInSidebar
    ? theme.threadSelectedForeground
    : props.sidebarPane
      ? theme.drawerForeground
      : theme.foreground;
  const focused = useIsFocused();
  const active = useAppForeground();
  const ui = useCaptainUI();
  const selectHost = useAtomSet(rosterHostAtom);
  const home = { environmentId: props.environmentId, threadId: props.threadId };
  const open = (ref: ScopedThreadRef, title: string) => {
    const release = warmThread(ref);
    selectSplitDetail<DetailRoutes, "Thread">(navigation, splitRole, "Thread", {
      ...ref,
      title,
      subtitle: "",
    });
    setTimeout(release, 1000);
  };
  const fallback = (
    <View {...(props.sidebarPane ? { layout: SIDEBAR_ROW_LAYOUT } : {})}>
      <Pressable
        onPress={() => {
          selectHost(home.environmentId);
          open(home, props.label);
        }}
        {...(connected ? {} : { accessibilityTitle: m(msg`${{ label: props.label }}, Offline`) })}
        layout={props.sidebarPane ? SIDEBAR_SLIM_CONTAINER_LAYOUT : SLIM_CONTAINER_LAYOUT}
        style={
          selectedInSidebar
            ? { background: theme.threadSelected, cornerRadius: SIDEBAR_ROW_RADIUS }
            : props.selected
              ? { background: theme.splitSelection }
              : undefined
        }
      >
        <Icon
          name="house"
          size={PROJECT_ICON_SIZE}
          color={selectedInSidebar ? color : theme.primary}
        />
        <Text
          fontSize={16}
          lineHeight={TITLE_LINE_HEIGHT}
          color={color}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1 }}
        >
          {props.label}
        </Text>
        {connected ? null : <StatusDot phase={props.connectionState} size={6} />}
      </Pressable>
    </View>
  );
  if (!focused || !active || !connected || !props.expanded) return fallback;
  return (
    <CaptainShelf
      key={props.environmentId + ":" + props.threadId}
      {...ui}
      home={home}
      selectedKey={props.selectedKey}
      open={open}
      label={props.label}
      fallback={fallback}
    />
  );
}
