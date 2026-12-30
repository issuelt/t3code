import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import {
  presentProviderGoal,
  providerGoalControls,
} from "@t3tools/client-runtime/state/thread-execution";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T3UIKit } from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";
import { useEffect, useRef } from "react";

import { m as mNow, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { useThreadRunControls } from "../../state/threadRun.ts";
import { environmentThreadShells, sendThreadCommand } from "../../state/threads.ts";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, showAlert } from "../../ui/uikit.ts";

const targetAtom = Atom.make<ScopedThreadRef | null>(null).pipe(Atom.keepAlive);
/** The threads a goal command is on its way to, so a second tap sends nothing. */
const sendingAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive);

const targetKey = (target: ScopedThreadRef) => `${target.environmentId}:${target.threadId}`;

function useThreadGoal(target: ScopedThreadRef) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(target));
  const providers = useAtomValue(serverEnvironment.providersValueAtom(target.environmentId));
  const { busy } = useThreadRunControls(target);
  const goal = shell?.goal ?? null;
  if (shell === null || goal === null) return null;
  const driver = providers?.find(
    (provider) => provider.instanceId === shell.modelSelection.instanceId,
  )?.driver;
  return {
    presentation: presentProviderGoal(goal, busy, m, locale),
    controls: providerGoalControls({ goal, driver, busy }),
  };
}

async function runGoalCommand(target: ScopedThreadRef, command: "/goal resume" | "/goal clear") {
  const key = targetKey(target);
  if (appAtomRegistry.get(sendingAtom).has(key)) return;
  uikit().dismissSheet();
  appAtomRegistry.update(sendingAtom, (sending) => new Set(sending).add(key));
  const result = await sendThreadCommand(target, command);
  appAtomRegistry.update(
    sendingAtom,
    (sending) => new Set([...sending].filter((other) => other !== key)),
  );
  if (result?._tag === "Failure") {
    void showAlert(mNow(msg("Could not update goal")), atomCommandFailureMessage(result, mNow));
  }
}

/** apps/mobile's ThreadGoalSheet: the goal's state and usage, its objective, Copy, Resume and Clear. */
function ThreadGoal(props: { readonly target: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const { target } = props;
  const goal = useThreadGoal(target);
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const disabled = useAtomValue(sendingAtom).has(targetKey(target)) || !canOperate;
  const hadGoal = useRef(false);
  const hasGoal = goal !== null;
  // Closes the native sheet once the goal it shows is gone.
  useEffect(() => {
    if (hasGoal) hadGoal.current = true;
    else if (hadGoal.current) uikit().dismissSheet();
  }, [hasGoal]);
  if (goal === null) return null;
  const { presentation, controls } = goal;
  return (
    <ScrollPage paddingHorizontal={20} paddingTop={8} paddingBottom={24} background={theme.sheet}>
      <View key="goal" layout={{ gap: 20 }}>
        <GroupedSection>
          <GroupedRow
            icon="target"
            title={presentation.title}
            {...(presentation.usage === null ? {} : { subtitle: presentation.usage })}
          />
        </GroupedSection>
        <GroupedSection title={m(msg("Goal objective"))}>
          <Text
            fontSize={16}
            lineHeight={23}
            color={theme.foreground}
            numberOfLines={0}
            layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 14, paddingBottom: 14 }}
          >
            {presentation.objective}
          </Text>
        </GroupedSection>
        <GroupedSection>
          <GroupedRow
            icon="doc.on.doc"
            title={m(msg("Copy goal"))}
            onPress={() => copyText(presentation.objective)}
          />
          {controls.canResume ? (
            <GroupedRow
              icon="play"
              title={m(msg("Resume goal"))}
              disabled={disabled}
              onPress={() => void runGoalCommand(target, "/goal resume")}
            />
          ) : null}
          {controls.canClear ? (
            <GroupedRow
              icon="trash"
              title={m(msg("Clear goal"))}
              tint={theme.danger}
              disabled={disabled}
              onPress={() => void runGoalCommand(target, "/goal clear")}
            />
          ) : null}
        </GroupedSection>
      </View>
    </ScrollPage>
  );
}

function GoalContent() {
  const target = useAtomValue(targetAtom);
  return target === null ? null : <ThreadGoal key={targetKey(target)} target={target} />;
}

let native: T3UIKit | undefined;
const uikit = () => (native ??= new T3UIKit());
let sheet: ViewController | undefined;

/** Opens the native goal sheet for a thread. Its React root is created once and reused. */
function openGoalSheet(target: ScopedThreadRef): void {
  dismissKeyboard();
  appAtomRegistry.set(targetAtom, target);
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <GoalContent />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    // A native sheet keeps the title it opened with, so the goal's changing state is a row inside.
    mNow(msg({ context: "title of a thread's goal sheet" })`Goal`),
    "",
    true,
    () => {},
    () => appAtomRegistry.set(targetAtom, null),
  );
}

/** apps/mobile's goal pill above the composer: its state, usage and objective, opening the sheet. */
export function GoalPill(props: { readonly target: ScopedThreadRef }) {
  const theme = useTheme();
  const goal = useThreadGoal(props.target);
  if (goal === null) return null;
  const { title, usage, objective } = goal.presentation;
  const inlineObjective = objective.replace(/\s+/gu, " ").trim();
  return (
    <View layout={{ alignItems: "center" }}>
      <Pressable
        onPress={() => openGoalSheet(props.target)}
        accessibilityTitle={
          usage === null ? `${title}: ${objective}` : `${title}, ${usage}: ${objective}`
        }
        layout={{ maxWidth: "100%" }}
      >
        <GlassSurface
          cornerRadius={22}
          interactive
          layout={{
            height: 44,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 12,
          }}
        >
          <Icon name="target" size={13} color={theme.foreground} />
          <Text fontSize={12} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
            {title}
          </Text>
          <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 1 }}>
            {usage === null ? inlineObjective : `${usage} · ${inlineObjective}`}
          </Text>
        </GlassSurface>
      </Pressable>
    </View>
  );
}
