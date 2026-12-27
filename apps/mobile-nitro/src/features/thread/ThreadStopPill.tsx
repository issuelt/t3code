import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import { msg, part, plural } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirm } from "../../ui/uikit.ts";

async function forceStop(target: ScopedThreadRef, runId: RunId) {
  const result = await runAtomCommand(
    appAtomRegistry,
    orchestrationEnvironment.forceStopThread,
    { environmentId: target.environmentId, input: { threadId: target.threadId, runId } },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    if (!isAtomCommandInterrupted(result)) alert(mNow(msg("Could not force stop the agent")), "");
    return;
  }
  if (result.value.outcome === "releasing") {
    alert(mNow(msg("Turn stopped; the agent is still shutting down")), "");
  }
  if (result.value.outcome === "shared") {
    const count = result.value.sharedWithThreadIds.length;
    alert(
      mNow(msg("Turn stopped; the agent process kept running")),
      mNow(
        msg`${plural(
          { count },
          {
            "=0": "It is shared with other working threads. Stop those to free it.",
            one: part`It is shared with ${{ count }} working thread. Stop that thread to free it.`,
            other: part`It is shared with ${{ count }} working threads. Stop those to free it.`,
          },
        )}`,
      ),
    );
  }
}

/** apps/mobile's status after Stop: the agent winding down, or Force stop once it has not answered. */
export function ThreadStopPill(props: {
  readonly target: ScopedThreadRef;
  /** A Stop of background work matters only while that work is still pending. */
  readonly hasBackgroundWork: boolean;
}) {
  const { target } = props;
  const theme = useTheme();
  const m = useMessages();
  const stop = useAtomValue(environmentThreadDetails.runStopAtom(target));
  const permitted = useAtomValue(
    orchestrationEnvironment.forceStopThread.permissionAtom(target.environmentId),
  );
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(target.environmentId),
    (config) => config?.environment.capabilities.threadForceStop === true,
  );
  // The thread being force stopped, since the pill stays mounted when another one opens.
  const [forcing, setForcing] = useState<string | null>(null);
  if (stop === null || (stop.background && !props.hasBackgroundWork)) return null;
  const threadKey = scopedThreadKey(target);
  const busy = forcing === threadKey;
  const unresponsive = stop.state === "unresponsive";
  // Read now, so a confirmation left open cannot end a newer run.
  const { runId } = stop;
  const ask = async () => {
    const confirmed = await confirm({
      title: m(msg("Force stop the agent?")),
      message: m(
        msg(
          "It has not answered Stop. Force stop ends the turn and kills the agent's processes, unless other working threads share them.",
        ),
      ),
      confirmText: m(msg("Force stop")),
      destructive: true,
    });
    if (!confirmed) return;
    setForcing(threadKey);
    await forceStop(target, runId);
    setForcing((current) => (current === threadKey ? null : current));
  };
  return (
    <View layout={{ alignItems: "center" }}>
      <GlassSurface
        cornerRadius={22}
        layout={{
          height: 44,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 12,
          paddingRight: 12,
        }}
      >
        {unresponsive ? (
          <Icon name="exclamationmark.triangle" size={13} color={theme.danger} />
        ) : (
          <ActivityIndicator layout={{ width: 14, height: 14 }} />
        )}
        <Text fontSize={12} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
          {unresponsive ? m(msg("Not responding to Stop")) : m(msg("Stopping…"))}
        </Text>
        {unresponsive && permitted && supported ? (
          <Pressable
            onPress={() => {
              if (!busy) void ask();
            }}
            accessibilityTitle={m(msg("Force stop the agent"))}
            layout={{ height: 44, paddingLeft: 4, justifyContent: "center" }}
            style={{ opacity: busy ? 0.5 : 1 }}
          >
            <Text fontSize={12} fontWeight="semibold" color={theme.danger} numberOfLines={1}>
              {busy ? m(msg("Force stopping...")) : m(msg("Force stop"))}
            </Text>
          </Pressable>
        ) : null}
      </GlassSurface>
    </View>
  );
}
