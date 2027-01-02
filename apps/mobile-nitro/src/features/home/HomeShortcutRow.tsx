import type { CaptainRows } from "@t3tools/client-runtime/state/coordinators";
import { useAtomValue } from "@effect/atom-react";
import { phoneHome } from "../../state/home.ts";
import { msg } from "gt-i18n";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { HomeHistory } from "../../../../mobile/src/features/home/CaptainMachines.tsx";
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
  readonly rows: CaptainRows;
  readonly selectedKey: string | null;
  readonly sidebarPane: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();

  const focused = useIsFocused();
  const active = useAppForeground();
  const ui = useCaptainUI();
  const current = useAtomValue(phoneHome.shortcut);

  const open = (ref: ScopedThreadRef, title: string) => {
    const release = warmThread(ref);
    selectSplitDetail<DetailRoutes, "Thread">(navigation, splitRole, "Thread", {
      ...ref,
      title,
      subtitle: "",
    });
    setTimeout(release, 1000);
  };
  if (!current) return null;
  if (current.kind === "history") return <HomeHistory {...ui} phoneHome={phoneHome} open={open} />;
  const { ref: home, connectionState } = current;
  const { environmentId, threadId } = home;
  const label = "Home";
  const selected = props.selectedKey === environmentId + ":" + threadId;
  const selectedInSidebar = props.sidebarPane && selected;
  const color = selectedInSidebar
    ? theme.threadSelectedForeground
    : props.sidebarPane
      ? theme.drawerForeground
      : theme.foreground;
  const connected = connectionState === "connected";
  const fallback = (
    <View {...(props.sidebarPane ? { layout: SIDEBAR_ROW_LAYOUT } : {})}>
      <Pressable
        onPress={() => {
          open(home, label);
        }}
        {...(connected ? {} : { accessibilityTitle: m(msg`${{ label }}, Offline`) })}
        layout={props.sidebarPane ? SIDEBAR_SLIM_CONTAINER_LAYOUT : SLIM_CONTAINER_LAYOUT}
        style={
          selectedInSidebar
            ? { background: theme.threadSelected, cornerRadius: SIDEBAR_ROW_RADIUS }
            : selected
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
          {label}
        </Text>
        {connected ? null : <StatusDot phase={connectionState} size={6} />}
      </Pressable>
    </View>
  );
  if (!focused || !active || !connected) return fallback;
  return (
    <CaptainShelf
      rows={props.rows}
      key={environmentId + ":" + threadId}
      {...ui}
      home={home}
      technicalRef={current.technical}
      technicalReady={current.technicalReady}
      selectedKey={props.selectedKey}
      open={open}
      label={label}
      fallback={fallback}
    />
  );
}
