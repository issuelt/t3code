import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_WIDGET_CONFIGURATION,
  type SubscriptionWidgetConfiguration,
  toggleWidgetSelection,
} from "@t3tools/client-runtime/usage-widget-preferences";
import {
  type AndroidSubscriptionUsageSnapshot,
  androidWidgetRow,
  buildAndroidSubscriptionUsageSnapshot,
  collectSubscriptionWidgetQuotas,
  subscriptionWidgetAccountId,
  subscriptionWidgetAccountName,
} from "@t3tools/client-runtime/usage-widget-snapshot";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import { msg, type Msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { useAppForeground } from "../../lib/screenState.ts";
import { t3Platform } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useAppearance } from "../../ui/theme.ts";
import { chooseOption, showAlert } from "../../ui/uikit.ts";
import {
  androidUsageWidgetText,
  subscriptionUsageText,
} from "../../widgets/subscriptionUsageSnapshot.ts";
import { createWidgetTheme } from "../../widgets/widgetTheme.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { ActionRow, Note, SettingsPage, TextBlock, ToggleRow } from "./controls.tsx";

type Choice<Value> = { readonly id: Value; readonly title: string | Msg };

const PERIODS: ReadonlyArray<Choice<SubscriptionWidgetConfiguration["codexPeriod"]>> = [
  { id: "all", title: msg("All quotas") },
  { id: "session", title: msg("Session") },
  { id: "weekly", title: msg("Weekly") },
  { id: "monthly", title: msg("Monthly") },
  { id: "tightest", title: msg("Lowest remaining") },
];
const RESET_DISPLAYS: ReadonlyArray<Choice<SubscriptionWidgetConfiguration["resetDisplay"]>> = [
  { id: "reset", title: msg("Next reset only") },
  { id: "both", title: msg("Reset + time left") },
  { id: "remaining", title: msg("Time left only") },
];
const DEFAULTS = "defaults";
/** Like a placed widget, it shows what fits; the widget scrolls to the rest. */
const PREVIEW_HEIGHT = 200;

/** One setting with a few values, picked from a native list. */
function PickRow<Value extends string | number | boolean>(props: {
  readonly title: string;
  readonly note?: string;
  readonly value: Value;
  readonly choices: ReadonlyArray<Choice<Value>>;
  readonly disabled: boolean;
  readonly onChange: (value: Value) => void;
}) {
  const m = useMessages();
  const current = props.choices.find(({ id }) => id === props.value);
  return (
    <GroupedRow
      title={props.title}
      subtitle={[props.note, current ? m(current.title) : ""].filter(Boolean).join(" · ")}
      disabled={props.disabled}
      onPress={() =>
        void chooseOption(
          props.title,
          props.choices.map(({ id, title }) => ({ title: m(title), selected: id === props.value })),
        ).then((index) => {
          const chosen = props.choices[index];
          if (chosen !== undefined && chosen.id !== props.value) props.onChange(chosen.id);
        })
      }
    />
  );
}

/** apps/mobile's Usage widget page: what each placed widget shows, or the defaults for all. */
export function UsageWidgetScreen() {
  const m = useMessages();
  const params = useRoute().params as SettingsRoutes["UsageWidget"];
  // A widget placed or removed on the home screen shows here once the app is back.
  useAppForeground();
  const widgetIds = t3Platform().usageWidgetIds().map(String);
  const { widgets, defaults } = useAtomValue(preferencesAtom, (p) => p.subscriptionWidgets);
  const loaded = useAtomValue(preferencesLoadedAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  // The launcher can open another widget's settings while this page is up.
  const [selection, setSelection] = useState({ params, target: params?.widgetId ?? DEFAULTS });
  if (selection.params !== params) {
    setSelection({ params, target: params?.widgetId ?? DEFAULTS });
  }
  const { target } = selection;
  const isDefault = target === DEFAULTS;
  const exists = isDefault || widgetIds.includes(target);
  const disabled = !loaded || !exists;
  const configuration = widgets[target] ?? defaults;
  const accounts = collectLimitAccounts(presentations).filter(
    ({ driver }) => driver === "codex" || driver === "claudeAgent",
  );
  const accountIds = accounts.map(subscriptionWidgetAccountId);
  const environmentIds: ReadonlyArray<string> = [...presentations.keys()];
  const quotas = collectSubscriptionWidgetQuotas(presentations, configuration, m);
  const widgetName = (id: string) =>
    m(msg`Home screen widget ${{ number: widgetIds.indexOf(id) + 1 }}`);

  /** Null goes back to the defaults. */
  const save = (patch: Partial<SubscriptionWidgetConfiguration> | null) => {
    const latest = readPreferences().subscriptionWidgets;
    const { [target]: own, ...others } = latest.widgets;
    const next = isDefault
      ? {
          ...latest,
          defaults:
            patch === null ? DEFAULT_WIDGET_CONFIGURATION : { ...latest.defaults, ...patch },
        }
      : {
          ...latest,
          widgets:
            patch === null
              ? others
              : { ...others, [target]: { ...(own ?? latest.defaults), ...patch } },
        };
    savePreferences({ subscriptionWidgets: next }).catch(() =>
      showAlert(m(msg("Could not save widget settings")), m(msg("Please try again."))),
    );
  };
  const toggle = (title: string, key: "showBars" | "showUpdatedAt" | "showResetTimes") => (
    <ToggleRow
      title={title}
      value={configuration[key]}
      disabled={disabled}
      onChange={(value) => save({ [key]: value })}
    />
  );

  return (
    <SettingsPage>
      <WidgetPreview
        snapshot={buildAndroidSubscriptionUsageSnapshot(presentations, configuration, m)}
      />
      <Note>
        {m(
          msg(
            "Choose what appears on your home screen. Each widget can have its own settings. Changes apply immediately.",
          ),
        )}
      </Note>
      <GroupedSection
        title={m(msg("Widget"))}
        problem={
          exists
            ? undefined
            : m(
                msg(
                  "This widget was removed. Choose Default settings or another home screen widget.",
                ),
              )
        }
      >
        <PickRow
          title={m(msg("Configure"))}
          value={target}
          choices={[
            { id: DEFAULTS, title: msg("Default settings") },
            ...widgetIds.map((id) => ({ id, title: widgetName(id) })),
          ]}
          disabled={!loaded}
          onChange={(next) => setSelection({ params, target: next })}
        />
        {isDefault ? null : (
          <ToggleRow
            title={m(msg("Use default settings"))}
            value={widgets[target] === undefined}
            disabled={disabled}
            onChange={(on) => save(on ? null : configuration)}
          />
        )}
        <ActionRow
          icon="plus"
          title={m(msg("Add to home screen"))}
          onPress={() => {
            if (t3Platform().requestPinUsageWidget()) return;
            void showAlert(
              m(msg("Add the widget from your launcher")),
              m(msg("Open your home screen's widget gallery and choose Subscription usage.")),
            );
          }}
        />
      </GroupedSection>

      <GroupedSection title={m(msg("Providers"))}>
        {(
          [
            ["codex", "Codex"],
            ["claudeAgent", "Claude"],
          ] as const
        ).map(([id, name]) => (
          <ToggleRow
            key={id}
            title={name}
            value={configuration.providers.includes(id)}
            disabled={disabled}
            onChange={(on) =>
              save({
                providers: [
                  ...configuration.providers.filter((other) => other !== id),
                  ...(on ? [id] : []),
                ],
              })
            }
          />
        ))}
      </GroupedSection>

      <GroupedSection
        title={m(msg("Accounts"))}
        {...(configuration.accountIds?.some((id) => !accountIds.includes(id))
          ? {
              footer: m(
                msg(
                  "Some selected accounts are unavailable. They will return when their environment reconnects and reports limits.",
                ),
              ),
            }
          : {})}
      >
        <ToggleRow
          title={m(msg("All accounts"))}
          description={m(msg("Include new accounts automatically."))}
          value={configuration.accountIds === null}
          disabled={disabled}
          onChange={(on) => save({ accountIds: on ? null : accountIds })}
        />
        {accounts.map((account) => {
          const id = subscriptionWidgetAccountId(account);
          return (
            <ToggleRow
              key={account.key}
              title={subscriptionWidgetAccountName(account, m)}
              description={[
                account.driver === "codex" ? "Codex" : "Claude",
                account.environments.map(({ label }) => label).join(", ") || account.sourceLabel,
              ]
                .filter(Boolean)
                .join(" · ")}
              value={configuration.accountIds?.includes(id) ?? true}
              disabled={disabled}
              onChange={() =>
                save({
                  accountIds: toggleWidgetSelection(configuration.accountIds, accountIds, id),
                })
              }
            />
          );
        })}
        {accounts.length === 0 ? (
          <TextBlock
            lines={[
              m(msg("Connect an environment and refresh Usage → Limits to choose accounts.")),
            ]}
          />
        ) : null}
      </GroupedSection>

      <GroupedSection title={m(msg("Environments"))}>
        <ToggleRow
          title={m(msg("All environments"))}
          description={m(msg("Include new environments automatically."))}
          value={configuration.environmentIds === null}
          disabled={disabled}
          onChange={(on) => save({ environmentIds: on ? null : [...environmentIds] })}
        />
        {[...presentations].map(([id, { entry }]) => (
          <ToggleRow
            key={id}
            title={entry.target.label}
            value={configuration.environmentIds?.includes(id) ?? true}
            disabled={disabled}
            onChange={() =>
              save({
                environmentIds: toggleWidgetSelection(
                  configuration.environmentIds,
                  environmentIds,
                  id,
                ),
              })
            }
          />
        ))}
      </GroupedSection>

      <GroupedSection title={m(msg("Quotas"))}>
        <PickRow
          title={m(msg("Account view"))}
          value={configuration.grouping}
          choices={[
            { id: "accounts", title: msg("Separate accounts") },
            { id: "pooled", title: msg("Combined by provider") },
          ]}
          disabled={disabled}
          onChange={(grouping) => save({ grouping })}
        />
        <PickRow
          title={m(msg("Codex quotas"))}
          value={configuration.codexPeriod}
          choices={PERIODS}
          disabled={disabled}
          onChange={(codexPeriod) => save({ codexPeriod })}
        />
        <PickRow
          title={m(msg("Claude quotas"))}
          value={configuration.claudePeriod}
          choices={PERIODS}
          disabled={disabled}
          onChange={(claudePeriod) => save({ claudePeriod })}
        />
        <PickRow
          title={m(msg("Quotas per account"))}
          value={configuration.windowsPerAccount}
          choices={[
            { id: 0, title: msg("All · scroll to see more") },
            { id: 1, title: "1" },
            { id: 2, title: "2" },
            { id: 3, title: "3" },
          ]}
          disabled={disabled}
          onChange={(windowsPerAccount) => save({ windowsPerAccount })}
        />
        <PickRow
          title={m(msg("Sort accounts"))}
          value={configuration.sort}
          choices={[
            { id: "provider", title: msg("Provider") },
            { id: "name", title: msg("Name") },
            { id: "remaining", title: msg("Lowest remaining") },
            { id: "reset", title: msg("Next reset") },
          ]}
          disabled={disabled}
          onChange={(sort) => save({ sort })}
        />
      </GroupedSection>

      <GroupedSection title={m(msg("Appearance"))}>
        <PickRow
          title={m(msg("Density"))}
          value={configuration.density}
          choices={[
            { id: "comfortable", title: msg("Comfortable") },
            { id: "compact", title: msg("Compact") },
          ]}
          disabled={disabled}
          onChange={(density) => save({ density })}
        />
        <PickRow
          title={m(msg("Percentage"))}
          value={configuration.percentage}
          choices={[
            { id: "remaining", title: msg("Remaining") },
            { id: "used", title: msg("Used") },
          ]}
          disabled={disabled}
          onChange={(percentage) => save({ percentage })}
        />
        <PickRow
          title={m(msg("Theme"))}
          value={configuration.theme}
          choices={[
            { id: "system", title: msg("System") },
            { id: "light", title: msg("Light") },
            { id: "dark", title: msg("Dark") },
          ]}
          disabled={disabled}
          onChange={(theme) => save({ theme })}
        />
        {toggle(m(msg("Progress bars")), "showBars")}
        <PickRow
          title={m(msg("Environment names"))}
          note={m(msg("Auto hides names with one connected environment."))}
          value={configuration.showEnvironment}
          choices={[
            { id: "auto", title: msg("Auto") },
            { id: true, title: msg("Always show") },
            { id: false, title: msg("Always hide") },
          ]}
          disabled={disabled}
          onChange={(showEnvironment) => save({ showEnvironment })}
        />
        {toggle(m(msg("Last updated")), "showUpdatedAt")}
      </GroupedSection>

      <GroupedSection title={m(msg("Reset display"))}>
        {toggle(m(msg("Show reset details")), "showResetTimes")}
        <PickRow
          title={m(msg("Default display"))}
          value={configuration.resetDisplay}
          choices={RESET_DISPLAYS}
          disabled={disabled || !configuration.showResetTimes}
          onChange={(resetDisplay) => save({ resetDisplay })}
        />
        {quotas.map(({ id, account, label }) => (
          <PickRow
            key={id}
            title={label}
            note={account}
            value={configuration.quotaResetDisplays[id] ?? "default"}
            choices={[{ id: "default" as const, title: msg("Use default") }, ...RESET_DISPLAYS]}
            disabled={disabled || !configuration.showResetTimes}
            onChange={(value) => {
              const { [id]: _previous, ...rest } = configuration.quotaResetDisplays;
              save({ quotaResetDisplays: value === "default" ? rest : { ...rest, [id]: value } });
            }}
          />
        ))}
      </GroupedSection>

      <GroupedSection
        footer={m(
          msg(
            "Scroll the widget to see additional accounts and quotas. Open T3 to refresh readings; readings expire after 15 minutes or when a quota resets.",
          ),
        )}
      >
        <ActionRow
          icon="arrow.clockwise"
          title={isDefault ? m(msg("Reset default settings")) : m(msg("Reset to default settings"))}
          disabled={disabled}
          onPress={() => save(null)}
        />
      </GroupedSection>
    </SettingsPage>
  );
}

/** The widget as SubscriptionUsageWidgetProvider.kt draws it, so a change is seen before leaving the app. */
function WidgetPreview(props: { readonly snapshot: AndroidSubscriptionUsageSnapshot }) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const now = useNowMinuteMs();
  const systemScheme = useAppearance();
  const palettes = createWidgetTheme(useAtomValue(preferencesAtom));
  const { configuration, groups, checkedAt, emptyMessage } = props.snapshot;
  const colors = palettes[configuration.theme === "system" ? systemScheme : configuration.theme];
  const compact = configuration.density === "compact";
  const { refresh, asOf } = subscriptionUsageText(m, 0);
  const text = { ...androidUsageWidgetText(m), refresh };
  const gap = compact ? 6 : 10;
  return (
    <View
      layout={{ height: PREVIEW_HEIGHT, padding: compact ? 10 : 14, overflow: "hidden" }}
      style={{ background: colors.background, cornerRadius: 24 }}
    >
      <View layout={{ flex: 1, gap, overflow: "hidden" }}>
        {groups.length === 0 ? (
          <Text fontSize={12} color={colors.secondary} numberOfLines={0}>
            {emptyMessage}
          </Text>
        ) : null}
        {groups.map((group) => (
          <View key={group.id} layout={{ flexShrink: 0 }}>
            <Text
              fontSize={compact ? 12 : 14}
              fontWeight="bold"
              color={colors.foreground}
              numberOfLines={2}
            >
              {group.name}
            </Text>
            {group.detail ? (
              <Text fontSize={10} color={colors.secondary} numberOfLines={2}>
                {group.detail}
              </Text>
            ) : null}
            {group.windows.map((window) => {
              const row = androidWidgetRow(window, configuration, text, now);
              return (
                <View key={window.id} layout={{ gap: 3 }}>
                  <Text
                    fontSize={compact ? 10 : 12}
                    color={row.low ? colors.danger : colors.foreground}
                    numberOfLines={2}
                  >
                    {row.label}
                  </Text>
                  {row.percent === null ? null : (
                    <View
                      layout={{ height: 6, flexDirection: "row", overflow: "hidden" }}
                      style={{ background: colors.track, cornerRadius: 3 }}
                    >
                      <View
                        layout={{ flex: row.percent }}
                        style={{ background: row.low ? colors.danger : colors.accent }}
                      />
                      <View layout={{ flex: 100 - row.percent }} />
                    </View>
                  )}
                  {row.reset === null ? null : (
                    <Text fontSize={10} color={colors.secondary} numberOfLines={2}>
                      {row.reset}
                    </Text>
                  )}
                </View>
              );
            })}
          </View>
        ))}
      </View>
      {configuration.showUpdatedAt && checkedAt > 0 ? (
        <Text fontSize={10} color={colors.secondary} numberOfLines={1} layout={{ marginTop: 4 }}>
          {asOf.replace(
            "{time}",
            new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(
              checkedAt,
            ),
          )}
        </Text>
      ) : null}
    </View>
  );
}
