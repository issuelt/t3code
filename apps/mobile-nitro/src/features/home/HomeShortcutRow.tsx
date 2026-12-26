import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { warmThread } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { StatusDot } from "../settings/EnvironmentRows.tsx";

const SIDEBAR_EDGE_INSET = 18.5;
const SIDEBAR_ROW_RADIUS = 12;

/** A machine's Home, first in the thread list, with a dot while its machine is not connected. */
export function HomeShortcutRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly label: string;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly selected: boolean;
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
  const open = () => {
    const ref = { environmentId: props.environmentId, threadId: props.threadId };
    const release = warmThread(ref);
    selectSplitDetail<DetailRoutes, "Thread">(navigation, splitRole, "Thread", {
      ...ref,
      title: props.label,
      subtitle: "",
    });
    setTimeout(release, 1000);
  };
  return (
    <View
      layout={{
        paddingLeft: props.sidebarPane ? SIDEBAR_EDGE_INSET - 8 : 0,
        paddingRight: props.sidebarPane ? 10 : 0,
      }}
    >
      <Pressable
        onPress={open}
        {...(connected ? {} : { accessibilityTitle: m(msg`${{ label: props.label }}, Offline`) })}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          minHeight: 48,
          paddingLeft: props.sidebarPane ? 8 : 20,
          paddingRight: props.sidebarPane ? 8 : 20,
        }}
        style={
          selectedInSidebar
            ? { background: theme.threadSelected, cornerRadius: SIDEBAR_ROW_RADIUS }
            : props.selected
              ? { background: theme.splitSelection }
              : undefined
        }
      >
        <Icon name="house" size={20} color={selectedInSidebar ? color : theme.primary} />
        <Text
          fontSize={16}
          fontWeight="medium"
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
}
