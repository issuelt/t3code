import * as Linking from "expo-linking";
import { AsyncResult, type Atom } from "effect/reactivity";
import { mobilePreferencesAtom } from "../state/preferences";
import {
  withAndroidWidgetSnapshots,
  type WidgetPresentations,
} from "./androidSubscriptionUsageSnapshot";
import type { SubscriptionUsageSnapshot } from "./subscriptionUsageSnapshot";
import { resolveWidgetPreferences } from "./subscriptionWidgetPreferences";

/** Configured Android widgets need the saved preferences; publish nothing until they load. */
export function androidWidgetSnapshot(
  get: Atom.AtomContext,
  snapshot: SubscriptionUsageSnapshot,
  presentations: WidgetPresentations,
): SubscriptionUsageSnapshot | null {
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? withAndroidWidgetSnapshots(
        { ...snapshot, androidWidgetUrl: Linking.createURL("settings/usage-widget") },
        presentations,
        resolveWidgetPreferences(preferences.value.subscriptionWidgets),
      )
    : null;
}
