import {
  AlarmClockIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
  UserRoundIcon,
  type LucideIcon,
} from "lucide-react";
import { msg, type Msg } from "gt-react";

import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type { SidebarV2TopStatusKind } from "../Sidebar.logic";

// Labels are messages; resolve them where they render.
// No shimmer: a label that animates forever is noise in a list full of them
// (and repaints every vsync on high-refresh displays).
export const SIDEBAR_TOP_STATUS: Record<
  SidebarV2TopStatusKind,
  { readonly label: string | Msg; readonly Icon: LucideIcon; readonly className: string }
> = {
  working: {
    label: msg({ context: "thread status" })`Working`,
    Icon: CircleDashedIcon,
    className: "text-info-foreground",
  },
  waiting: {
    label: msg({ context: "thread status" })`Waiting`,
    Icon: CircleDotDashedIcon,
    className: "text-muted-foreground",
  },
  approval: {
    label: msg({ context: "thread status: needs approval" })`Approval`,
    Icon: ShieldQuestionIcon,
    className: "text-warning-foreground",
  },
  input: {
    label: msg({ context: "thread status: needs user input" })`Input`,
    Icon: MessageCircleQuestionIcon,
    className: "text-indigo-600 dark:text-indigo-300",
  },
  request: {
    label: msg({ context: "thread status: guest request" })`Request`,
    Icon: UserRoundIcon,
    className: "text-guest-foreground",
  },
  limited: {
    label: msg({ context: "thread status: usage limited" })`Limited`,
    Icon: CircleAlertIcon,
    className: "text-warning-foreground",
  },
  failed: {
    label: msg({ context: "thread status" })`Failed`,
    Icon: CircleAlertIcon,
    className: "text-error-foreground",
  },
  woke: {
    label: msg({ context: "thread status: woke from snooze" })`Woke`,
    Icon: AlarmClockIcon,
    className: "text-warning-foreground",
  },
  done: {
    label: msg({ context: "thread status" })`Done`,
    Icon: CircleCheckIcon,
    className: "text-success-foreground",
  },
};

export function sidebarTopStatusKind(
  status: ThreadListStatus,
  attention: { readonly isUnread: boolean; readonly isWoke?: boolean },
): SidebarV2TopStatusKind | null {
  if (status === "preparing") return "working";
  // Connection states describe the environment, not the run; rows show them on their own.
  if (status === "connecting" || status === "reconnecting" || status === "offline") return null;
  if (status !== "ready") return status;
  if (attention.isWoke) return "woke";
  return attention.isUnread ? "done" : null;
}
