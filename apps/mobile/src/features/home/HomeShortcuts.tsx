import { phoneHome } from "../../state/home";
import type { CaptainRows } from "@t3tools/client-runtime/state/coordinators";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useAppActive } from "../../lib/appState";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useHomeRouteVisible } from "./home-route-visibility";
import { useCaptainUI } from "./CaptainControls";
import { HomeHistory } from "./CaptainMachines";
import { CaptainShelf } from "./CaptainShelf";
import { useGT } from "gt-react-native";

import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { RowPressable } from "../../components/ui/RowPressable";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { cn } from "../../lib/cn";
import { ConnectionStatusDot } from "../connection/ConnectionStatusDot";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells } from "../../state/threads";

export function HomeShortcuts(props: {
  readonly rows: CaptainRows;
  readonly visible?: boolean;
  readonly selectedThreadKey: string | null;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const visible = useHomeRouteVisible();
  const active = useAppActive();
  const select = useSelectWorkspaceDetail();
  const ui = useCaptainUI();
  const current = useAtomValue(phoneHome.shortcut);
  const open = (ref: ScopedThreadRef) => {
    const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
    if (shell) props.onSelectThread(shell);
    else
      select({
        name: "Thread",
        params: { environmentId: ref.environmentId, threadId: ref.threadId },
      });
  };
  if (!current) return null;
  if (current.kind === "history") return <HomeHistory {...ui} phoneHome={phoneHome} open={open} />;
  const { connectionState, ref: home } = current;
  const label = "Home";
  const key = scopedThreadKey(home.environmentId, home.threadId);
  const selected = props.selectedThreadKey === key;
  const fallback = (
    <RowPressable
      key={key}
      accessibilityRole="button"
      accessibilityLabel={connectionState === "connected" ? label : gt`${{ label }}, Offline`}
      accessibilityState={{ selected }}
      className={cn(
        "min-h-12 flex-row items-center gap-3 rounded-xl px-4 py-3",
        selected && "bg-row-hover",
      )}
      onPress={() => open(home)}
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
  if (!(props.visible ?? visible) || !active || connectionState !== "connected") return fallback;
  return (
    <CaptainShelf
      rows={props.rows}
      key={key}
      {...ui}
      home={home}
      technicalRef={current.technical}
      technicalReady={current.technicalReady}
      selectedKey={props.selectedThreadKey}
      label={label}
      fallback={fallback}
      open={open}
    />
  );
}
