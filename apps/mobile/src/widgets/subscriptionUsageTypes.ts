import type { SubscriptionWidgetConfiguration } from "./subscriptionWidgetPreferences";

// Both snapshot modules import this payload type, so importing either of them here forms a cycle.
export interface AndroidSubscriptionUsageSnapshot {
  configuration: Pick<
    SubscriptionWidgetConfiguration,
    "density" | "theme" | "percentage" | "showBars" | "showResetTimes" | "showUpdatedAt"
  >;
  checkedAt: number;
  groups: Array<{
    id: string;
    name: string;
    detail: string;
    windows: Array<{
      id: string;
      label: string;
      remaining: number;
      reset: string;
      resetsAt: number | null;
      resetDisplay: SubscriptionWidgetConfiguration["resetDisplay"];
      expiresAt: number;
    }>;
    totalWindows: number;
  }>;
  emptyMessage: string;
}
