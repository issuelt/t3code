import type { ThreadFeedMessage } from "@t3tools/client-runtime/work-log/thread-feed";
import { StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, useMessages } from "gt-react-native";
import { View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { SvgXml } from "react-native-svg";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { RowPressable } from "../../components/ui/RowPressable";
import { captainCommands } from "../../state/home";
import { useAppActive, useReduceMotionEnabled } from "../../lib/appState";
import { cn } from "../../lib/cn";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { createCaptainClient, type CaptainPanelTarget } from "./captainClient";
import { CaptainReceipts } from "./CaptainPanel";
import { portraitSvg, type Portrait } from "./captainPortrait";
import type { CaptainRowProps, CaptainUI } from "./CaptainShelf";

const captains = createCaptainClient(
  captainCommands,
  environmentServerConfigsAtom,
  connectedEnvironmentIdsAtom,
  environmentProjects.projectsAtom,
  environmentThreadShells.quietThreadShellAtom,
  environmentThreadDetails.quietThreadAtom,
);

function CaptainPortrait({ portrait, size }: { portrait: Portrait; size: number }) {
  const still = useReduceMotionEnabled();
  const image = <SvgXml xml={portraitSvg(portrait)} width={size} height={size} />;
  if (still || size < 40) return image;
  return <Animated.View entering={FadeIn.duration(160)}>{image}</Animated.View>;
}

function CaptainRow(props: CaptainRowProps) {
  const m = useMessages();
  const size = props.size ?? 28;
  const action = props.onPress && !props.portrait && props.expanded === undefined && !props.handoff;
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
        <SymbolView
          name={props.expanded ? "chevron.down" : "chevron.right"}
          size={15}
          tintColorClassName="accent-icon"
        />
      ) : null}
      <View className="flex-1 gap-0.5">
        {props.caption ? (
          <AppText
            className={cn(
              "text-xs font-semibold text-foreground-muted",
              props.danger && "text-danger-foreground",
            )}
          >
            {props.caption}
          </AppText>
        ) : null}
        <AppText
          numberOfLines={props.onPress ? 2 : undefined}
          className={cn(
            props.handoff ? "text-sm text-foreground-muted text-right" : "text-base",
            action && "font-semibold text-primary-text",
            (size >= 40 || props.selected) && "font-semibold",
            size >= 56 && "text-xl",
            props.danger && !props.caption && "text-danger-foreground",
          )}
        >
          {props.title}
        </AppText>
        {props.detail ? (
          <AppText
            className={cn(
              "text-xs text-foreground-muted",
              props.danger && "text-danger-foreground",
            )}
          >
            {props.detail}
          </AppText>
        ) : null}
      </View>
      {props.handoff && !props.disabled ? (
        <SymbolView name="arrow.up.right" size={15} tintColorClassName="accent-icon-muted" />
      ) : null}
    </>
  );
  const layout = "min-h-12 flex-1 flex-row items-center gap-3 px-3 py-1.5";
  return (
    <View
      className={cn(
        "mx-2 self-stretch flex-row items-center rounded-xl",
        props.selected && "bg-row-hover",
      )}
    >
      {props.selected ? (
        <View className="absolute left-0 top-2 bottom-2 w-1 rounded-full bg-primary" />
      ) : null}
      {props.onPress ? (
        <RowPressable
          accessibilityLabel={
            props.handoff && !props.disabled
              ? m(msg("Open thread")) + " " + props.handoff
              : undefined
          }
          accessibilityRole="button"
          accessibilityState={{
            disabled: props.disabled,
            selected: props.selected,
            expanded: props.expanded,
          }}
          disabled={props.disabled}
          className={cn(layout, "rounded-xl active:opacity-70")}
          onPress={props.onPress}
        >
          {content}
        </RowPressable>
      ) : (
        <View className={layout}>{content}</View>
      )}
      {props.edit ? (
        <RowPressable
          accessibilityRole="button"
          accessibilityLabel={m(msg("Appearance")) + " " + props.title}
          className="size-12 items-center justify-center rounded-full active:opacity-60"
          onPress={props.edit}
        >
          <SymbolView name="paintbrush" size={18} tintColorClassName="accent-icon" />
        </RowPressable>
      ) : null}
      {props.activity ? (
        <RowPressable
          accessibilityRole="button"
          accessibilityLabel={m(msg("Private activity")) + " " + (props.handoff ?? props.title)}
          className="size-12 items-center justify-center rounded-full active:opacity-60"
          onPress={props.activity}
        >
          <SymbolView
            name={attention ? "exclamationmark.circle.fill" : "clock"}
            size={20}
            tintColorClassName={attention ? "accent-danger-foreground" : "accent-icon"}
          />
        </RowPressable>
      ) : null}
    </View>
  );
}

export function useCaptainUI() {
  const m = useMessages();
  const navigation = useNavigation();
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
    openThread: (target: ScopedThreadRef) =>
      navigation.dispatch(StackActions.push("Thread", target)),
    panel: (params: CaptainPanelTarget) => navigation.navigate("CaptainPanel", params),
  };
}

export function HomeReceipts({
  home,
  message,
}: {
  home: ScopedThreadRef;
  message: ThreadFeedMessage;
}) {
  const active = useAppActive();
  const focused = useIsFocused();
  const ui = useCaptainUI();
  if (!active || !focused || message.sourceThreadId !== home.threadId) return null;
  return <CaptainReceipts {...ui} home={home} runId={message.runId} messageId={message.id} />;
}
