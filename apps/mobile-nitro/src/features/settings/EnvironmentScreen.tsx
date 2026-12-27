import { useAtomValue } from "@effect/atom-react";
import {
  type ConnectionCatalogEntry,
  pullRequestRoutingConnectionKey,
  type PullRequestRoutingPermission,
  pullRequestRoutingPermissionFor,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthEnvironmentMaintainScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import { sessionPermissionsUnavailableMessage } from "@t3tools/shared/authScopeOptions";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, type Msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentCatalog } from "../../state/environmentCatalog.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ChoiceRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";
import { selectOnlySettingsEnvironment } from "./EnvironmentPicker.tsx";
import { ProvidersSection, RoutesSection, ServerUpdateSection } from "./EnvironmentSections.tsx";
import { ConnectionEnvironmentRow, setEnvironmentPinned } from "./EnvironmentRows.tsx";
import { LinkedEnvironmentsSection } from "./LinkedEnvironments.tsx";

const ROUTING_OPTIONS: ReadonlyArray<{
  readonly value: PullRequestRoutingPermission;
  readonly title: string | Msg;
  readonly description: string;
}> = [
  {
    value: "off",
    title: msg({ context: "pull request routing permission" })`Off`,
    description: msg("Keep source control requests on this environment."),
  },
  {
    value: "read",
    title: msg("Read PRs"),
    description: msg("Share PR data with other enabled environments."),
  },
  {
    value: "read-write",
    title: msg("Read and act"),
    description: msg(
      "Actions may use broader source control permissions than the original environment.",
    ),
  },
];

/** apps/mobile's PullRequestRoutingSettings, for the environment this page shows. */
function PullRequestRoutingSection(props: { readonly entry: ConnectionCatalogEntry }) {
  const m = useMessages();
  const { entry } = props;
  const permissions = useAtomValue(environmentCatalog.pullRequestRoutingPermissionsValueAtom);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const selected = pullRequestRoutingPermissionFor(entry, permissions);
  const save = async (permission: PullRequestRoutingPermission) => {
    setSaving(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      environmentCatalog.setPullRequestRoutingPermission,
      { environmentId: entry.target.environmentId, permission },
    );
    setSaving(false);
    setFailed(result._tag === "Failure");
  };
  return (
    <GroupedSection
      title={m(msg("Pull request routing"))}
      footer={m(
        msg(
          "Choose environments you trust to share PR data and use each other's source control access. Enable both environments. This applies only to this client.",
        ),
      )}
      problem={failed ? m(msg("Could not save pull request routing permission")) : undefined}
    >
      {ROUTING_OPTIONS.map((option) => (
        <ChoiceRow
          key={option.value}
          title={m(option.title)}
          description={m(option.description)}
          selected={selected === option.value}
          disabled={saving || pullRequestRoutingConnectionKey(entry) === null}
          onPress={() => void save(option.value)}
        />
      ))}
    </GroupedSection>
  );
}

/** apps/mobile's environment detail page: connection, routes, T3 Code updates and providers. */
export function EnvironmentScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environmentId } = useRoute().params as SettingsRoutes["Environment"];
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const [expanded, setExpanded] = useState(false);

  if (presentation === null) {
    return (
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <SettingsPage>
          <Note>{m(msg("This environment is no longer saved on this device."))}</Note>
        </SettingsPage>
      </View>
    );
  }
  const entry = presentation.entry;
  const connected = entry.enabled && presentation.connection.phase === "connected";
  const outdated = entry.serverUpdateRequired === true;
  const failed = AsyncResult.isFailure(sessionResult);
  const session = AsyncResult.getOrElse(sessionResult, () => null);
  const allowed =
    !failed &&
    connected &&
    session?.authenticated === true &&
    sessionGrantsScope(session, AuthEnvironmentMaintainScope);
  const permissionNotice = outdated
    ? null
    : !connected
      ? m(msg("Connect this environment to manage it."))
      : allowed
        ? null
        : failed || session === null || !session.authenticated
          ? sessionPermissionsUnavailableMessage(
              {
                connected,
                failed,
                rejected: !failed && session?.authenticated === false,
              },
              m,
            )
          : m(msg("This connection does not have permission to manage the environment."));

  return (
    <SettingsPage>
      <GroupedSection title={m(msg("Connection"))}>
        <ConnectionEnvironmentRow
          presentation={presentation}
          expanded={expanded}
          onToggle={() => setExpanded((value) => !value)}
          onRemoved={() => navigation.goBack()}
        />
        <ToggleRow
          title={m(msg({ context: "verb, keep the environment at the top" })`Pin`)}
          description={m(msg("Pinned environments come first in environment pickers."))}
          value={entry.pinned === true}
          onChange={(pinned) => setEnvironmentPinned(environmentId, pinned)}
        />
      </GroupedSection>
      <RoutesSection environmentId={environmentId} />
      {connected ? (
        <LinkedEnvironmentsSection
          environmentId={environmentId}
          environmentLabel={entry.target.label}
        />
      ) : null}
      <PullRequestRoutingSection entry={entry} />
      <GroupedSection>
        <GroupedRow
          icon="person.2"
          title={m(msg("Sharing & access"))}
          subtitle={m(msg("Clients and pairing links"))}
          chevron
          onPress={() => {
            selectOnlySettingsEnvironment(environmentId);
            navigation.push("Access");
          }}
        />
      </GroupedSection>
      {outdated ? (
        <ServerUpdateSection environmentId={environmentId} connected={connected} outdated />
      ) : null}
      {permissionNotice === null ? null : <Note>{permissionNotice}</Note>}
      {presentation.serverConfig !== null && !outdated ? (
        <ServerUpdateSection environmentId={environmentId} connected={connected} outdated={false} />
      ) : null}
      {presentation.serverConfig !== null && !outdated ? (
        <ProvidersSection environmentId={environmentId} />
      ) : null}
    </SettingsPage>
  );
}
