import type { ThreadFeedMessage } from "@t3tools/client-runtime/work-log/thread-feed";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { AnimationCurve, Image, Text, View, type ViewRef } from "nitro-ui-renderer";
import { useLayoutEffect, useRef } from "react";

import {
  createCaptainClient,
  type CaptainPanelTarget,
} from "../../../../mobile/src/features/home/captainClient.ts";
import {
  CaptainPanel,
  CaptainReceipts,
} from "../../../../mobile/src/features/home/CaptainPanel.tsx";
import {
  portraitSvg,
  type Portrait,
} from "../../../../mobile/src/features/home/captainPortrait.ts";
import type {
  CaptainRowProps,
  CaptainUI,
} from "../../../../mobile/src/features/home/CaptainShelf.tsx";
import { captainCommands } from "../../state/home.ts";
import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  connectedEnvironmentIdsAtom,
  environmentServerConfigsAtom,
} from "../../state/threadList.ts";
import {
  environmentProjects,
  environmentThreadShells,
  environmentThreadDetails,
} from "../../state/threads.ts";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { svgImageLoaderFor } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { reducesMotion } from "../../ui/uikit.ts";

const captains = createCaptainClient(
  captainCommands,
  environmentServerConfigsAtom,
  connectedEnvironmentIdsAtom,
  environmentProjects.projectsAtom,
  environmentThreadShells.quietThreadShellAtom,
  environmentThreadDetails.quietThreadAtom,
);

function CaptainPortrait({ portrait, size }: { portrait: Portrait; size: number }) {
  const ref = useRef<ViewRef | null>(null);
  const svg = portraitSvg(portrait);
  useLayoutEffect(() => {
    const view = ref.current;
    if (!view || size < 40 || reducesMotion()) return;
    view.setScale(0.95, 0.95, 1);
    const animation = view.animate(0.16, AnimationCurve.EaseOut, () => view.setScale(1, 1, 1));
    animation.startAnimation();
    return () => animation.stopAnimation(true);
  }, [size]);
  return (
    <View ref={ref}>
      <Image
        image={svgImageLoaderFor("data:image/svg+xml," + encodeURIComponent(svg), size * 3)}
        layout={{ width: size, height: size }}
        resizeMode="contain"
      />
    </View>
  );
}

function CaptainRow(props: CaptainRowProps) {
  const theme = useTheme();
  const m = useMessages();
  const size = props.size ?? 28;
  const isAction =
    props.onPress && !props.portrait && props.expanded === undefined && !props.handoff;
  const attention = props.activityAttention && !props.disabled;
  const content = (
    <>
      {props.portrait ? (
        <CaptainPortrait
          key={JSON.stringify([props.portrait.shape, props.portrait.face, props.portrait.color])}
          portrait={props.portrait}
          size={size}
        />
      ) : null}
      {props.expanded !== undefined ? (
        <Icon
          name={props.expanded ? "chevron.down" : "chevron.right"}
          size={15}
          color={theme.iconMuted}
        />
      ) : null}
      <View layout={{ flex: 1, gap: 2 }}>
        {props.caption ? (
          <Text
            fontSize={13}
            fontWeight="semibold"
            color={props.danger ? theme.danger : theme.secondary}
          >
            {props.caption}
          </Text>
        ) : null}
        <Text
          fontSize={props.handoff ? 14 : size >= 56 ? 20 : 16}
          fontWeight={size >= 40 || props.selected || isAction ? "semibold" : "regular"}
          color={
            props.danger && !props.caption
              ? theme.danger
              : props.handoff
                ? theme.secondary
                : isAction
                  ? theme.primaryText
                  : theme.foreground
          }
          textAlign={props.handoff ? "end" : "start"}
          numberOfLines={props.onPress ? 2 : undefined}
        >
          {props.title}
        </Text>
        {props.detail ? (
          <Text fontSize={13} color={props.danger ? theme.danger : theme.secondary}>
            {props.detail}
          </Text>
        ) : null}
      </View>
      {props.handoff && !props.disabled ? (
        <Icon name="arrow.up.right" size={15} color={theme.iconMuted} />
      ) : null}
    </>
  );
  const layout = {
    flex: 1,
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingLeft: 12,
    paddingRight: 8,
    paddingTop: 6,
    paddingBottom: 6,
  } as const;
  const action = { width: 48, height: 48, alignItems: "center", justifyContent: "center" } as const;
  return (
    <View
      layout={{
        alignSelf: "stretch",
        flexDirection: "row",
        alignItems: "center",
        marginLeft: 8,
        marginRight: 8,
      }}
      style={props.selected ? { background: theme.splitSelection, cornerRadius: 12 } : undefined}
    >
      {props.selected ? (
        <View
          layout={{ position: "absolute", left: 0, top: 8, bottom: 8, width: 4 }}
          style={{ background: theme.primary, cornerRadius: 2 }}
        />
      ) : null}
      {props.onPress ? (
        <Pressable
          layout={layout}
          onPress={props.onPress}
          disabled={props.disabled}
          accessibilityTitle={
            props.handoff && !props.disabled
              ? m(msg("Open thread")) + " " + props.handoff
              : undefined
          }
        >
          {content}
        </Pressable>
      ) : (
        <View layout={layout}>{content}</View>
      )}
      {props.edit ? (
        <Pressable
          layout={action}
          accessibilityTitle={m(msg("Appearance")) + " " + props.title}
          onPress={props.edit}
        >
          <Icon name="paintbrush" size={18} color={theme.iconMuted} />
        </Pressable>
      ) : null}
      {props.activity ? (
        <Pressable
          layout={action}
          accessibilityTitle={m(msg("Private activity")) + " " + (props.handoff ?? props.title)}
          onPress={props.activity}
        >
          <Icon
            name={attention ? "exclamationmark.circle.fill" : "clock"}
            size={20}
            color={attention ? theme.danger : theme.iconMuted}
          />
        </Pressable>
      ) : null}
    </View>
  );
}
export function useCaptainUI() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const copy: CaptainUI["copy"] = {
    enableHome: m(msg("Enable Home")),
    disableHome: m(msg("Disable Home")),
    confirmDisable: m(msg("Confirm disable")),
    cancel: m(msg("Cancel")),
    technical: m(msg("Technical CoS")),
    homeHistory: m(msg("Home history")),
    reconnectHome: m(
      msg("Reconnect your environments to find your Home. You can still open a conversation."),
    ),
    reviewHomes: m(msg("Review Home conversations")),
    recoverHome: m(msg("Open your original conversation and choose Use as Home in Home actions.")),
    disableExtraHome: m(
      msg("Multiple Homes are active. Turn off an extra Home to keep one Home across devices."),
    ),
    updateHome: m(
      msg("Update the servers to recover Home. Your conversations are still available."),
    ),
    coordinator: m(msg("Project coordinator")),
    localOnly: m(msg("Local only. Enable to share this conversation with authorized devices.")),
    sharedCoordinator: m(msg("Shared with authorized devices. Disabling keeps the conversation.")),
    coordinatorUnavailable: m(msg("Check Home and the project connection to share a coordinator.")),
    machines: m(msg("Machines")),
    preferred: m(msg("Preferred")),
    enabled: m(msg("Enabled")),
    paused: m(msg("Paused")),
    coordination: m(msg("Coordination only on this machine")),
    on: m(msg("On")),
    off: m(msg("Off")),
    backup: m(msg("Home backup")),
    invite: m(msg("Invite")),
    accept: m(msg("Accept backup role")),
    enable: m(msg("Enable backup")),
    disarm: m(msg("Disarm backup")),
    waiting: m(msg("Waiting")),
    active: m(msg("Active")),
    standby: m(msg("Standby")),
    promoted: m(msg("Promoted")),
    retired: m(msg("Retired")),
    warning: m(
      msg(
        "Only trust a machine that may read this Home's conversation and decisions. Each machine keeps its own credentials. If the backup goes offline, Home pauses dispatch.",
      ),
    ),
    provider: m(msg("Connect a provider first.")),

    projects: m(msg("Projects")),
    openThread: m(msg("Open thread")),
    enableCoordinator: m(msg("Enable coordinator")),
    disableCoordinator: m(msg("Disable coordinator")),
    replaceCoordinator: m(msg("Replace deleted coordinator")),
    confirmSeparate: m(msg("Keep separate")),
    more: m(msg("Show more")),
    retry: m(msg("Try again")),
    failure: m(msg("Could not load Home.")),
    unavailable: m(msg("Unavailable")),
    input: m(msg({ context: "thread status, waiting for user input" })`Input`),
    failed: m(msg({ context: "thread status" })`Failed`),
    approval: m(msg({ context: "thread status, waiting for approval" })`Approval`),
    attention: m(msg("Needs attention")),
    working: m(msg("Working")),
    activity: m(msg("Private activity")),
    appearance: m(msg("Appearance")),
    save: m(msg("Save")),
    shape: m(msg("Shape")),
    face: m(msg("Face")),
    color: m(msg("Color")),
    empty: m(msg("Nothing here yet")),
    loading: m(msg("Loading…")),
    refresh: m(msg("Refresh")),
    older: m(msg("Older")),
    newer: m(msg("Newer")),
    handed: (name: string) => m(msg`Sent a message to ${{ name }}`),
    decision: m(msg("Decision")),
    blocker: m(msg("Blocker")),
    result: m(msg("Result")),
    private: m(msg("Private")),
  };
  return {
    captains,
    Row: CaptainRow,
    copy,
    openThread: (target: ScopedThreadRef, title: string) =>
      navigation.push("Thread", { ...target, title, subtitle: "" }),
    panel: (params: CaptainPanelTarget) => navigation.push("CaptainPanel", params),
  };
}

export function CaptainSheet() {
  const params = useRoute().params as CaptainPanelTarget;
  const ui = useCaptainUI();
  const navigation = useNavigation();
  const active = useAppForeground();
  const focused = useIsFocused();
  const theme = useTheme();
  const bottom = useListBottomPadding(16);
  return (
    <ScrollPage paddingTop={12} paddingBottom={bottom} background={theme.sheet}>
      {active && focused ? (
        <CaptainPanel
          {...ui}
          params={params}
          close={() => {
            if (navigation.isFocused()) navigation.goBack();
          }}
        />
      ) : null}
    </ScrollPage>
  );
}
export function HomeReceipts({
  home,
  message,
}: {
  home: ScopedThreadRef;
  message: ThreadFeedMessage;
}) {
  const active = useAppForeground();
  const focused = useIsFocused();
  const ui = useCaptainUI();
  if (!active || !focused || message.sourceThreadId !== home.threadId) return null;
  return <CaptainReceipts {...ui} home={home} runId={message.runId} messageId={message.id} />;
}
