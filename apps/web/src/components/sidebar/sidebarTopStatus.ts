import { CircleDashedIcon, CircleDotDashedIcon } from "lucide-react";
import { msg, type Msg } from "gt-react";
import type { FC } from "react";

import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import {
  AlarmClockFilledIcon,
  CircleAlertFilledIcon,
  CircleCheckFilledIcon,
  CircleHelpFilledIcon,
  ShieldAlertFilledIcon,
  UserAlertFilledIcon,
  UserFilledIcon,
} from "../Icons";
import type { SidebarTopStatusKind } from "../Sidebar.logic";

export type TopStatusKind = SidebarTopStatusKind | "action";
type TopStatusIcon = FC<{ readonly className?: string; readonly "aria-hidden"?: boolean }>;

// Labels are messages; resolve them where they render.
// No shimmer: a label that animates forever is noise in a list full of them
// (and repaints every vsync on high-refresh displays).
export const SIDEBAR_TOP_STATUS: Record<
  TopStatusKind,
  { readonly label: string | Msg; readonly Icon: TopStatusIcon; readonly className: string }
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
    Icon: ShieldAlertFilledIcon,
    className: "text-warning-foreground",
  },
  input: {
    label: msg({ context: "thread status: needs user input" })`Input`,
    Icon: CircleHelpFilledIcon,
    className: "text-indigo-600 dark:text-indigo-300",
  },
  action: {
    label: msg({
      context: "thread status: the agent waits until the user does something outside the thread",
    })`Needs you`,
    Icon: UserAlertFilledIcon,
    className: "text-indigo-600 dark:text-indigo-300",
  },
  request: {
    label: msg({ context: "thread status: guest request" })`Request`,
    Icon: UserFilledIcon,
    className: "text-guest-foreground",
  },
  limited: {
    label: msg({ context: "thread status: usage limited" })`Limited`,
    Icon: CircleAlertFilledIcon,
    className: "text-warning-foreground",
  },
  failed: {
    label: msg({ context: "thread status" })`Failed`,
    Icon: CircleAlertFilledIcon,
    className: "text-error-foreground",
  },
  woke: {
    label: msg({ context: "thread status: woke from snooze" })`Woke`,
    Icon: AlarmClockFilledIcon,
    className: "text-info-foreground",
  },
  done: {
    label: msg({ context: "thread status" })`Done`,
    Icon: CircleCheckFilledIcon,
    className: "text-success-foreground",
  },
};

export function sidebarTopStatusKind(
  status: ThreadListStatus,
  attention: { readonly isUnread: boolean; readonly isWoke?: boolean },
): TopStatusKind | null {
  if (status === "preparing") return "working";
  // Connection states describe the environment, not the run; rows show them on their own.
  if (status === "connecting" || status === "reconnecting" || status === "offline") return null;
  if (status !== "ready") return status;
  if (attention.isWoke) return "woke";
  return attention.isUnread ? "done" : null;
}
