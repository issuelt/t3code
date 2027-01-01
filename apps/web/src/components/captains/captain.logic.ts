import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { type CaptainActivityItem } from "@t3tools/contracts/home";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type CaptainRouting } from "@t3tools/contracts/captainRouting";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

// Adapted from Theo Browne's canBeCaptain in pingdotgg/t3code#67294. A linked launch also
// keeps its original access limits until its owner adopts it.
export function canBeCaptain(thread: EnvironmentThreadShell) {
  return (
    isListedThreadLineage(thread.lineage) &&
    thread.delegatedFrom === null &&
    thread.workflowRun === null &&
    thread.linkOrigin === null &&
    thread.handoff === null &&
    thread.archivedAt === null &&
    !thread.id.startsWith("home:")
  );
}

export function privateMessages(
  captain: ScopedThreadRef,
  home: ScopedThreadRef,
  items: readonly CaptainActivityItem[],
) {
  return items.filter(
    (item) =>
      item.environmentId === captain.environmentId &&
      item.threadId === captain.threadId &&
      item.homeEnvironmentId === home.environmentId &&
      item.homeThreadId === home.threadId,
  );
}

export function selectHomeHost(
  preference: EnvironmentId | null,
  local: EnvironmentId | null,
  hosts: readonly { id: EnvironmentId; enabled: boolean }[],
) {
  if (preference) return preference;
  if (local) return local;
  const enabled = hosts.filter((h) => h.enabled);
  return enabled.length === 1 ? enabled[0]!.id : hosts.length === 1 ? hosts[0]!.id : null;
}

export function technicalHost(
  config: CaptainRouting | null,
  host: EnvironmentId | null,
  connected: readonly EnvironmentId[],
) {
  if (!config) return host;
  const eligible = config.workers.filter(
    (w) =>
      w.eligible &&
      w.online &&
      w.mode !== "paused" &&
      (!config.coordinationOnly || w.environmentId !== host),
  );
  const selected = eligible.find((w) => w.mode === "preferred") ?? eligible[0];
  return selected && connected.includes(selected.environmentId) ? selected.environmentId : null;
}
