import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { type CaptainActivityItem } from "@t3tools/contracts/home";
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
