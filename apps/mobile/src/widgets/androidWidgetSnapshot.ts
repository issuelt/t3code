import type * as Atom from "effect/reactivity/Atom";
import type { WidgetPresentations } from "./androidSubscriptionUsageSnapshot";
import type { SubscriptionUsageSnapshot } from "./subscriptionUsageSnapshot";

/** Only Android widgets read saved preferences; see androidWidgetSnapshot.android.ts. */
export function androidWidgetSnapshot(
  _get: Atom.AtomContext,
  snapshot: SubscriptionUsageSnapshot,
  _presentations: WidgetPresentations,
): SubscriptionUsageSnapshot | null {
  return snapshot;
}
