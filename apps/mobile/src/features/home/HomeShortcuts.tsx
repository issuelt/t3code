import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAppActive } from "../../lib/appState";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useHomeRouteVisible } from "./home-route-visibility";
import { useCaptainUI } from "./CaptainControls";
import { rosterHostAtom, useRosterEnvironment } from "./captainClient";
import { CaptainShelf } from "./CaptainShelf";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { RowPressable } from "../../components/ui/RowPressable";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { cn } from "../../lib/cn";
import { ConnectionStatusDot } from "../connection/ConnectionStatusDot";
import { appAtomRegistry } from "../../state/atom-registry";
import { createHomeShortcutsAtom } from "@t3tools/client-runtime/state/home-shortcuts";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { workspaceConnections } from "../../state/workspace";

export const homeShortcutsAtom = createHomeShortcutsAtom({
  environmentsAtom: workspaceConnections.environmentsAtom,
  settingsValueAtom: serverEnvironment.settingsValueAtom,
  threadShellAtom: environmentThreadShells.threadShellAtom,
});

export function HomeShortcuts(props: {
  readonly visible?: boolean;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedThreadKey: string | null;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const visible = useHomeRouteVisible();
  const active = useAppActive();
  const select = useSelectWorkspaceDetail();
  const ui = useCaptainUI();
  const shortcuts = useAtomValue(homeShortcutsAtom);
  const expanded = useRosterEnvironment(
    shortcuts,
    props.selectedEnvironmentId,
    props.selectedThreadKey,
    (props.visible ?? visible) && active,
  );
  return (
    <View>
      {shortcuts
        .filter(
          ({ thread }) =>
            props.selectedEnvironmentId === null ||
            thread.environmentId === props.selectedEnvironmentId,
        )
        .map(({ label, connectionState, thread }) => {
          const key = scopedThreadKey(thread.environmentId, thread.id);
          const selected = props.selectedThreadKey === key;
          const fallback = (
            <RowPressable
              key={key}
              accessibilityRole="button"
              accessibilityLabel={
                connectionState === "connected" ? label : gt`${{ label }}, Offline`
              }
              accessibilityState={{ selected }}
              className={cn(
                "min-h-12 flex-row items-center gap-3 rounded-xl px-4 py-3",
                selected && "bg-row-hover",
              )}
              onPress={() => {
                const current = appAtomRegistry
                  .get(homeShortcutsAtom)
                  .find(
                    (candidate) =>
                      candidate.thread.environmentId === thread.environmentId &&
                      candidate.thread.id === thread.id,
                  );
                if (current) {
                  appAtomRegistry.set(rosterHostAtom, current.thread.environmentId);
                  props.onSelectThread(current.thread);
                }
              }}
            >
              <SymbolView name="house" size={20} tintColorClassName="accent-icon" />
              <AppText textRole="body" className="flex-1 text-foreground" numberOfLines={1}>
                {label}
              </AppText>
              {connectionState === "connected" ? null : (
                <ConnectionStatusDot state={connectionState} pulse={false} size={6} />
              )}
            </RowPressable>
          );
          if (!(props.visible ?? visible) || !active || thread.environmentId !== expanded)
            return fallback;
          return (
            <CaptainShelf
              key={key}
              {...ui}
              home={{ environmentId: thread.environmentId, threadId: thread.id }}
              selectedKey={props.selectedThreadKey}
              label={label}
              fallback={fallback}
              open={(ref) => {
                const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
                if (shell) props.onSelectThread(shell);
                else
                  select({
                    name: "Thread",
                    params: { environmentId: ref.environmentId, threadId: ref.threadId },
                  });
              }}
            />
          );
        })}
    </View>
  );
}
