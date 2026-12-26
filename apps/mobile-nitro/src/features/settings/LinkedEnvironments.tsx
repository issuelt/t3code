import { useAtomValue } from "@effect/atom-react";
import {
  linkBatchBlockLabel,
  linkBatchCandidates,
  linkBatchFailureLabel,
  type LinkBatchOutcome,
  linkBatchSummary,
  linkListState,
  runLinkBatch,
} from "@t3tools/client-runtime/link-batch";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Result from "effect/Result";
import { msg, part, plural } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import {
  mintPairingCodeOn,
  peerLinkEnvironment,
  useLinkableMachines,
} from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { LINK_ACCESS_CHOICES } from "../thread/LinkRequestCard.tsx";
import { ChoiceRow, Note, SettingsPage } from "./controls.tsx";

const NO_MACHINES: ReadonlySet<EnvironmentId> = new Set();
const NO_OUTCOMES: ReadonlyMap<EnvironmentId, LinkBatchOutcome> = new Map();
const toMinute = (nowMs: number) => Math.floor(nowMs / 60_000);
type LinkList = Atom.Type<ReturnType<typeof peerLinkEnvironment.list>>;
const NO_LINKS: Atom.Atom<LinkList> = Atom.make(AsyncResult.initial(false) as LinkList);

function useLinkList(environmentId: EnvironmentId, enabled: boolean) {
  const navigation = useNavigation();
  const foreground = useAppForeground();
  const listAtom = enabled ? peerLinkEnvironment.list({ environmentId, input: {} }) : null;
  const result = useAtomValue(listAtom ?? NO_LINKS);
  // Links change on other machines and the shared list revalidates only when built, so showing
  // the screen or returning to the app asks again.
  useEffect(() => {
    if (listAtom === null || !foreground) return;
    const askAgain = () => {
      if (!appAtomRegistry.get(listAtom).waiting) appAtomRegistry.refresh(listAtom);
    };
    askAgain();
    return navigation.addListener("focus", askAgain);
  }, [foreground, listAtom, navigation]);
  const failure = AsyncResult.isFailure(result) ? squashAtomCommandFailure(result) : null;
  return {
    data: enabled ? AsyncResult.getOrElse(result, () => null) : null,
    error: failure === null ? null : failure instanceof Error ? failure.message : String(failure),
    waiting: result.waiting,
    refresh: () => {
      if (listAtom !== null) appAtomRegistry.refresh(listAtom);
    },
  };
}

/**
 * apps/mobile's LinkedEnvironmentsSection and LinkSeveralEnvironmentsAction: the machines
 * `environmentId` is linked to, and a way to link several more at once.
 */
export function LinkedEnvironmentsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const offers = useAtomValue(environmentServerConfigsAtom, (configs) =>
    offersLinkedEnvironments(configs.get(props.environmentId)),
  );
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(props.environmentId));
  const otherMachines = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.size - 1,
  );
  const links = useLinkList(props.environmentId, offers && canRead);
  const listed = links.data?.links ?? [];
  const minute = useSecondClock(listed.length > 0, toMinute);
  const offersBatch = offers && canLink && otherMachines >= 2;
  if (listed.length === 0 && !offersBatch) return null;
  const now = DateTime.makeUnsafe(Math.max(minute, 1) * 60_000);
  return (
    <GroupedSection
      title={m(msg`Linked from ${{ environment: props.environmentLabel }}`)}
      {...(links.error === null ? {} : { problem: links.error })}
    >
      {listed.map((link) => {
        const health = peerLinkHealth(link, now);
        const status =
          health.kind === "expired"
            ? m(msg("Expired. Link it again with a new pairing code."))
            : health.kind === "unreachable"
              ? (health.detail ?? m(msg("Not answering right now.")))
              : health.kind === "failing"
                ? health.detail
                : health.expiresInDays !== null
                  ? m(
                      msg`${plural(
                        { count: health.expiresInDays },
                        {
                          one: part`Expires in ${{ count: health.expiresInDays }} day`,
                          other: part`Expires in ${{ count: health.expiresInDays }} days`,
                        },
                      )}`,
                    )
                  : m(msg("Reachable"));
        const healthy = health.kind === "reachable" && health.expiresInDays === null;
        return (
          <View
            key={link.environmentId}
            layout={{
              gap: 2,
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 12,
              paddingBottom: 12,
            }}
          >
            <Text fontSize={17} color={theme.foreground} numberOfLines={1}>
              {link.label}
            </Text>
            <Text fontSize={14} color={healthy ? theme.muted : theme.danger} numberOfLines={2}>
              {status}
            </Text>
          </View>
        );
      })}
      {offersBatch ? (
        <GroupedRow
          icon="link"
          title={m(msg("Link several environments"))}
          chevron
          onPress={() =>
            navigation.push("LinkEnvironments", { environmentId: props.environmentId })
          }
        />
      ) : null}
    </GroupedSection>
  );
}

/**
 * apps/mobile's LinkSeveralSheet. Each pairing code is minted on its machine and passed straight
 * to the linking environment; none is ever held in state, shown, or logged.
 */
export function LinkEnvironmentsScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environmentId } = useRoute().params as SettingsRoutes["LinkEnvironments"];
  const machines = useLinkableMachines(environmentId, true);
  const links = useLinkList(environmentId, true);
  const linksState = linkListState(links);
  const writable = useEnvironmentsWithScope(
    machines.map((machine) => machine.environmentId),
    AuthAccessWriteScope,
  );
  const [selected, setSelected] = useState(NO_MACHINES);
  const [access, setAccess] = useState<AuthMcpClientAccess>("approval-required");
  const [outcomes, setOutcomes] = useState(NO_OUTCOMES);
  const [linking, setLinking] = useState(NO_MACHINES);
  // Two taps can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const candidates = linkBatchCandidates(machines, writable, linksState);
  const selectable = candidates.flatMap(({ machine, blocked }) =>
    blocked === null && outcomes.get(machine.environmentId)?.kind !== "linked" ? [machine] : [],
  );
  const chosen = selectable.filter((machine) => selected.has(machine.environmentId));
  const busy = linking.size > 0;
  const summary = linkBatchSummary(outcomes);
  const allChosen = selectable.length > 0 && chosen.length === selectable.length;

  const toggle = (id: EnvironmentId) =>
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const submit = async () => {
    if (inFlight.current || chosen.length === 0) return;
    inFlight.current = true;
    setLinking(new Set(chosen.map((machine) => machine.environmentId)));
    const results = await runLinkBatch({
      machines: chosen,
      access,
      mint: mintPairingCodeOn,
      link: async (input) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          peerLinkEnvironment.linkInBatch,
          { environmentId, input },
          // The failure cause holds the request, and with it the code; keep it out of the console.
          { reportFailure: false, reportDefect: false },
        );
        return result._tag === "Success"
          ? Result.succeed(result.value)
          : Result.fail(squashAtomCommandFailure(result));
      },
      refreshLinks: links.refresh,
      onOutcome: (id, outcome) => {
        setOutcomes((current) => new Map(current).set(id, outcome));
        setLinking((current) => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      },
    });
    inFlight.current = false;
    setLinking(NO_MACHINES);
    // What failed stays picked, so linking again retries only those.
    setSelected(new Set(linkBatchSummary(results).failed));
  };

  return (
    <SettingsPage>
      <Note>
        {m(
          msg(
            "Agents here can then launch, message and wait on threads on each machine you pick. Each appears under Authorized clients in that machine's Sharing & access, where it can be revoked.",
          ),
        )}
      </Note>
      {candidates.length === 0 ? (
        <Note>
          {m(msg("This app knows no other machines. Add them under Environments first."))}
        </Note>
      ) : (
        <GroupedSection
          title={m(msg("Machines"))}
          {...(linksState === "loading"
            ? { footer: m(msg("Checking which machines are already linked…")) }
            : linksState === "failed"
              ? {
                  problem: m(
                    msg`Could not check which machines are already linked, so none can be picked: ${{ error: links.error ?? "" }}`,
                  ),
                }
              : {})}
        >
          {candidates.map(({ machine, blocked }) => {
            const id = machine.environmentId;
            const outcome = outcomes.get(id);
            const available = blocked === null && outcome?.kind !== "linked";
            const status = linking.has(id)
              ? m(msg("Linking…"))
              : outcome?.kind === "linked"
                ? m(msg({ context: "status of a machine that was just linked" })`Linked`)
                : outcome?.kind === "failed"
                  ? `${linkBatchFailureLabel(outcome.failure, m)}${outcome.detail === null ? "" : `: ${outcome.detail}`}`
                  : blocked === null
                    ? undefined
                    : linkBatchBlockLabel(blocked, m);
            return (
              <ChoiceRow
                key={id}
                leading={
                  <Icon name={MACHINE_SYMBOLS[machine.machine]} size={18} color={theme.icon} />
                }
                title={machine.label}
                {...(status === undefined ? {} : { description: status })}
                selected={available && selected.has(id)}
                disabled={busy || !available}
                onPress={() => toggle(id)}
              />
            );
          })}
        </GroupedSection>
      )}
      {linksState === "failed" ? (
        <Button
          label={m(msg("Retry"))}
          tone="secondary"
          compact
          disabled={links.waiting}
          onPress={links.refresh}
        />
      ) : null}
      {candidates.length === 0 ? null : (
        <Button
          label={allChosen ? m(msg("Select none")) : m(msg("Select all"))}
          tone="text"
          compact
          disabled={busy || selectable.length === 0}
          onPress={() =>
            setSelected(
              allChosen ? NO_MACHINES : new Set(selectable.map((machine) => machine.environmentId)),
            )
          }
        />
      )}
      <GroupedSection title={m(msg("What agents here may do there"))}>
        {LINK_ACCESS_CHOICES.map((choice) => (
          <ChoiceRow
            key={choice.access}
            title={m(choice.label)}
            description={m(choice.description)}
            selected={choice.access === access}
            disabled={busy}
            onPress={() => setAccess(choice.access)}
          />
        ))}
      </GroupedSection>
      {outcomes.size > 0 && !busy ? (
        <Note>
          {summary.failed.length === 0
            ? m(
                msg`${plural(
                  { count: summary.linked },
                  {
                    one: part`Linked ${{ count: summary.linked }} machine.`,
                    other: part`Linked ${{ count: summary.linked }} machines.`,
                  },
                )}`,
              )
            : m(
                msg`Linked ${{ linked: summary.linked }} of ${{ total: outcomes.size }}. The ones that failed stay selected, so you can try them again.`,
              )}
        </Note>
      ) : null}
      <Button
        label={
          busy
            ? m(msg("Linking…"))
            : m(
                msg`${plural(
                  { count: chosen.length },
                  {
                    one: part`Link ${{ count: chosen.length }} machine`,
                    other: part`Link ${{ count: chosen.length }} machines`,
                  },
                )}`,
              )
        }
        tone="primary"
        fullWidth
        disabled={busy || chosen.length === 0}
        onPress={() => void submit()}
      />
      <Button
        label={outcomes.size > 0 ? m(msg("Done")) : m(msg("Cancel"))}
        tone="secondary"
        fullWidth
        disabled={busy}
        onPress={() => navigation.goBack()}
      />
    </SettingsPage>
  );
}
