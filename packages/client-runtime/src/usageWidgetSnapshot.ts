import { mSource, msg, type M } from "gt-i18n";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  collectLimitAccounts,
  collectLimitPools,
  limitAccountDisplayId,
  type LimitPresentations,
  type LimitPoolWindow,
  type LimitAccount,
} from "@t3tools/shared/usageLimits";

import type {
  SubscriptionWidgetConfiguration,
  SubscriptionWidgetPreferences,
} from "./usageWidgetPreferences.ts";

export type WidgetPresentations = ReadonlyMap<
  EnvironmentId,
  NonNullable<ReturnType<LimitPresentations["get"]>> & {
    readonly connection: { readonly phase: string };
  }
>;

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

const MAX_AGE = 15 * 60_000;
const KIND_ORDER = { session: 0, weekly: 1, monthly: 2, other: 3 };

/** Device-local selection survives deduplication across environments; never published to the OS. */
export function subscriptionWidgetAccountId(account: LimitAccount) {
  return account.subscriptionKey ?? account.key;
}

export function subscriptionWidgetAccountName(account: LimitAccount, m: M = mSource) {
  return (
    account.displayName ??
    m(msg`Account ${{ id: limitAccountDisplayId(account).slice(0, 8).toUpperCase() }}`)
  );
}

function collectWidgetGroups(
  presentations: WidgetPresentations,
  configuration: SubscriptionWidgetConfiguration,
  m: M,
) {
  const showEnvironment =
    configuration.showEnvironment === "auto"
      ? [...presentations.values()].filter((value) => value.connection.phase === "connected")
          .length > 1
      : configuration.showEnvironment;
  const selected = new Map(
    [...presentations].filter(
      ([id]) => configuration.environmentIds === null || configuration.environmentIds.includes(id),
    ),
  );
  const allAccounts = collectLimitAccounts(selected, presentations).filter(
    (account) =>
      (account.driver === "codex" || account.driver === "claudeAgent") &&
      configuration.providers.includes(account.driver === "codex" ? "codex" : "claudeAgent"),
  );
  const accounts = allAccounts.filter(
    (account) =>
      configuration.accountIds === null ||
      configuration.accountIds.includes(subscriptionWidgetAccountId(account)),
  );
  const pools =
    configuration.grouping === "pooled"
      ? collectLimitPools(accounts, 0)
      : accounts.flatMap((account) => collectLimitPools([account], 0));
  const groups = pools.map((pool) => {
    const providerName = pool.driver === "codex" ? "Codex" : "Claude";
    const account = pool.accounts[0]!;
    const accountName = subscriptionWidgetAccountName(account, m);
    const period = pool.driver === "codex" ? configuration.codexPeriod : configuration.claudePeriod;
    const windows = pool.windows
      .filter((window) => period === "all" || period === "tightest" || window.kind === period)
      .sort((a, b) =>
        period === "tightest"
          ? a.remainingPercent - b.remainingPercent
          : KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.label.localeCompare(b.label),
      );
    const limit = period === "tightest" ? 1 : configuration.windowsPerAccount || Infinity;
    const environments = [
      ...new Set(pool.accounts.flatMap((a) => a.environments.map((e) => e.label))),
    ];
    const detail = [
      configuration.grouping === "pooled"
        ? `${pool.accounts.length} ${pool.accounts.length === 1 ? "account" : "accounts"} · pooled`
        : null,
      showEnvironment ? environments.join(", ") || account.sourceLabel : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      id:
        configuration.grouping === "pooled"
          ? pool.driver
          : `${pool.driver}:${limitAccountDisplayId(account)}`,
      name: configuration.grouping === "pooled" ? providerName : `${providerName} · ${accountName}`,
      detail: windows.length === 0 ? m(msg`No ${{ period }} limit reported`) : detail,
      windows: windows.slice(0, limit).map((window) => {
        const preferenceId = JSON.stringify([
          configuration.grouping === "pooled" ? pool.driver : subscriptionWidgetAccountId(account),
          window.kind,
          window.id,
        ]);
        return {
          preferenceId,
          id: `${window.kind}:${window.id}`,
          label: window.label,
          remaining: window.remainingPercent,
          reset: formatReset(window, m),
          resetsAt: window.resets[0]?.at ?? null,
          resetDisplay:
            configuration.quotaResetDisplays[preferenceId] ?? configuration.resetDisplay,
          expiresAt: windowExpiry(window),
        };
      }),
      totalWindows: period === "tightest" ? Math.min(windows.length, 1) : windows.length,
      driver: pool.driver,
      remaining: Math.min(...windows.map((window) => window.remainingPercent)),
      resetAt: Math.min(...windows.flatMap((window) => window.resets.map((reset) => reset.at))),
    };
  });
  return { groups, accounts };
}

export function collectSubscriptionWidgetQuotas(
  presentations: WidgetPresentations,
  configuration: SubscriptionWidgetConfiguration,
  m: M = mSource,
) {
  return collectWidgetGroups(presentations, configuration, m).groups.flatMap((group) =>
    group.windows.map((window) => ({
      id: window.preferenceId,
      account: group.name,
      label: window.label,
    })),
  );
}

export function buildAndroidSubscriptionUsageSnapshot(
  presentations: WidgetPresentations,
  configuration: SubscriptionWidgetConfiguration,
  m: M = mSource,
): AndroidSubscriptionUsageSnapshot {
  const { groups, accounts } = collectWidgetGroups(presentations, configuration, m);
  groups.sort((a, b) => {
    switch (configuration.sort) {
      case "name":
        return a.name.localeCompare(b.name);
      case "remaining":
        return a.remaining - b.remaining || a.name.localeCompare(b.name);
      case "reset":
        return a.resetAt - b.resetAt || a.name.localeCompare(b.name);
      default:
        return (
          configuration.providers.indexOf(a.driver === "codex" ? "codex" : "claudeAgent") -
            configuration.providers.indexOf(b.driver === "codex" ? "codex" : "claudeAgent") ||
          a.name.localeCompare(b.name)
        );
    }
  });
  const checked = accounts.map((account) => Date.parse(account.limits.checkedAt));
  return {
    configuration: {
      density: configuration.density,
      theme: configuration.theme,
      percentage: configuration.percentage,
      showBars: configuration.showBars,
      showResetTimes: configuration.showResetTimes,
      showUpdatedAt: configuration.showUpdatedAt,
    },
    checkedAt: checked.length > 0 && checked.every(Number.isFinite) ? Math.min(...checked) : 0,
    groups: groups.map(
      ({ driver: _driver, remaining: _remaining, resetAt: _resetAt, ...group }) => ({
        ...group,
        windows: group.windows.map(({ preferenceId: _preferenceId, ...window }) => window),
      }),
    ),
    emptyMessage:
      configuration.providers.length === 0 ||
      configuration.accountIds?.length === 0 ||
      configuration.environmentIds?.length === 0
        ? m(msg("No accounts selected. Configure in T3."))
        : m(msg("No limits available for the selected accounts. Open T3 to refresh.")),
  };
}

export interface AndroidWidgetText {
  readonly refresh: string;
  readonly left: string;
  readonly used: string;
  readonly timeLeft: string;
  readonly resetIn: string;
}

/** One quota as SubscriptionUsageWidgetProvider.kt draws it at `now`, for the preview in the app. */
export function androidWidgetRow(
  window: AndroidSubscriptionUsageSnapshot["groups"][number]["windows"][number],
  configuration: AndroidSubscriptionUsageSnapshot["configuration"],
  text: AndroidWidgetText,
  now: number,
) {
  if (now >= window.expiresAt) {
    return { label: `${window.label} · ${text.refresh}`, percent: null, low: false, reset: null };
  }
  const used = configuration.percentage === "used";
  const percent = used ? 100 - window.remaining : window.remaining;
  const share = (used ? text.used : text.left).replace("{percent}", String(percent));
  return {
    label: `${window.label} · ${share}`,
    percent: configuration.showBars ? percent : null,
    low: window.remaining <= 10,
    reset: configuration.showResetTimes ? widgetReset(window, text, now) : null,
  };
}

function widgetReset(
  window: AndroidSubscriptionUsageSnapshot["groups"][number]["windows"][number],
  text: AndroidWidgetText,
  now: number,
) {
  if (!window.resetsAt || window.resetDisplay === "reset") return window.reset;
  const minutes = Math.max(1, Math.ceil((window.resetsAt - now) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const time = days ? `${days}d ${hours}h` : hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
  return window.resetDisplay === "both"
    ? `${window.reset} · ${text.timeLeft.replace("{time}", time)}`
    : text.resetIn.replace("{time}", time);
}

/** Refresh countdown text while readings are fresh, using the existing non-wakeup alarm. */
export function androidWidgetRefreshDeadlines(
  snapshot: {
    readonly providers: ReadonlyArray<{ readonly expiresAt: number }>;
    readonly android?: AndroidWidgetSnapshots;
  },
  now: number,
) {
  const entries = snapshot.android
    ? [snapshot.android.defaults, ...Object.values(snapshot.android.widgets)]
    : [];
  const deadlines = new Set(snapshot.providers.map((provider) => provider.expiresAt));
  for (const entry of entries) {
    for (const window of entry.groups.flatMap((group) => group.windows)) {
      deadlines.add(window.expiresAt);
      if (
        !entry.configuration.showResetTimes ||
        window.resetDisplay === "reset" ||
        !window.resetsAt
      )
        continue;
      const until = Math.min(window.expiresAt, window.resetsAt, now + MAX_AGE);
      for (let at = (Math.floor(now / 60_000) + 1) * 60_000; at < until; at += 60_000) {
        deadlines.add(at);
      }
    }
  }
  return [...deadlines].filter((at) => at > now).sort((a, b) => a - b);
}

function formatReset(window: LimitPoolWindow, m: M) {
  return window.resets[0]
    ? m(
        msg`Next reset ${{
          time: new Intl.DateTimeFormat(undefined, {
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          }).format(window.resets[0].at),
        }}`,
      )
    : m(msg("Reset time unavailable"));
}

function windowExpiry(window: LimitPoolWindow) {
  const deadline = Math.min(
    ...window.members.map((member) => Date.parse(member.account.limits.checkedAt) + MAX_AGE),
    ...window.resets.map((reset) => reset.at),
  );
  return Number.isFinite(deadline) ? deadline : 0;
}

/** What each placed widget shows by its id; `defaults` is for one without settings of its own. */
export interface AndroidWidgetSnapshots {
  readonly defaults: AndroidSubscriptionUsageSnapshot;
  readonly widgets: Readonly<Record<string, AndroidSubscriptionUsageSnapshot>>;
}

export function withAndroidWidgetSnapshots<Snapshot extends object>(
  snapshot: Snapshot,
  presentations: WidgetPresentations,
  preferences: SubscriptionWidgetPreferences,
  m: M = mSource,
): Snapshot & { readonly android: AndroidWidgetSnapshots } {
  return {
    ...snapshot,
    android: {
      defaults: buildAndroidSubscriptionUsageSnapshot(presentations, preferences.defaults, m),
      widgets: Object.fromEntries(
        Object.entries(preferences.widgets).map(([id, configuration]) => [
          id,
          buildAndroidSubscriptionUsageSnapshot(presentations, configuration, m),
        ]),
      ),
    },
  };
}
