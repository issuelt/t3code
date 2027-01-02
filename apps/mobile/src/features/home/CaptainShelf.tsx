import type { PhoneHome } from "../../state/phoneHome.ts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import * as Atom from "effect/reactivity/Atom";
import { RegistryContext, useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  captainRowStatus,
  captainNeedsAction,
  mountCaptainRow,
  type CaptainRows,
  coordinatorProjects,
  partitionCaptains,
  visibleCaptain,
  coordinatorRecovery,
  type CoordinatorRecovery,
  type CoordinatorProject,
} from "@t3tools/client-runtime/state/coordinators";
import type { CaptainRouting } from "@t3tools/contracts/captainRouting";
import { isScratchProject, withoutHomeProjects } from "@t3tools/client-runtime/state/projects";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef, ScopedProjectRef } from "@t3tools/contracts/environment";
import type { Captain, CaptainEnsureInput } from "@t3tools/contracts/home";
import {
  useEffect,
  useContext,
  useRef,
  useState,
  createContext,
  Fragment,
  type ComponentType,
  type ReactNode,
} from "react";

import {
  pairScope,
  sameThread,
  useCaptainRead,
  useCurrentHome,
  type CaptainClient,
  type CaptainPanelTarget,
} from "./captainClient.ts";
import type { Portrait } from "./captainPortrait.ts";

export interface CaptainRowProps {
  title: string;
  detail?: string;
  caption?: string;
  handoff?: string;
  portrait?: Portrait;
  size?: number;
  selected?: boolean;
  expanded?: boolean;
  danger?: boolean;
  activityAttention?: boolean;
  disabled?: boolean;
  onPress?: () => void;
  edit?: () => void;
  activity?: () => void;
}

export interface CaptainUI {
  captains: CaptainClient;
  Row: ComponentType<CaptainRowProps>;
  copy: Record<
    | "enableHome"
    | "disableHome"
    | "confirmDisable"
    | "cancel"
    | "technical"
    | "reviewHomes"
    | "homeHistory"
    | "reconnectHome"
    | "recoverHome"
    | "disableExtraHome"
    | "updateHome"
    | "coordinator"
    | "localOnly"
    | "sharedCoordinator"
    | "coordinatorUnavailable"
    | "machines"
    | "preferred"
    | "enabled"
    | "paused"
    | "coordination"
    | "on"
    | "off"
    | "backup"
    | "invite"
    | "accept"
    | "enable"
    | "disarm"
    | "waiting"
    | "active"
    | "standby"
    | "promoted"
    | "retired"
    | "warning"
    | "provider"
    | "projects"
    | "replaceCoordinator"
    | "confirmSeparate"
    | "enableCoordinator"
    | "disableCoordinator"
    | "more"
    | "retry"
    | "failure"
    | "unavailable"
    | "input"
    | "failed"
    | "approval"
    | "attention"
    | "working"
    | "openThread"
    | "activity"
    | "appearance"
    | "save"
    | "shape"
    | "face"
    | "color"
    | "empty"
    | "loading"
    | "refresh"
    | "older"
    | "newer"
    | "decision"
    | "blocker"
    | "result"
    | "private",
    string
  > & { handed: (name: string) => string };
}

const RowsContext = createContext<CaptainRows | null>(null);
interface ShelfProps extends CaptainUI {
  rows: CaptainRows;
  technicalRef?: ScopedThreadRef | null;
  technicalReady?: boolean;
  home: ScopedThreadRef;
  label: string;
  selectedKey: string | null;
  fallback: ReactNode;
  open: (ref: ScopedThreadRef, title: string) => void;
  panel: (target: CaptainPanelTarget) => void;
}

export function CaptainShelf(props: ShelfProps) {
  const { captains, home } = props;
  const access = useCurrentHome(captains, home);
  if (!access) return props.fallback;
  return (
    <RowsContext value={props.rows}>
      <Roster
        key={JSON.stringify([home.environmentId, home.threadId, access.generation])}
        {...props}
        routing={access.routing}
        generation={access.generation}
      />
    </RowsContext>
  );
}

function createCoordinatorProfiles() {
  return Atom.make<ReadonlyMap<EnvironmentId, readonly Captain[]>>(new Map());
}
type CoordinatorProfiles = ReturnType<typeof createCoordinatorProfiles>;

function RemoteHostCaptains(
  props: ShelfProps & {
    id: EnvironmentId;
    hostLabel?: string | undefined;
    shareCoordinators: boolean;
    coordinatorProfiles: CoordinatorProfiles;
  },
) {
  const { captains, home, id, copy, Row, open, panel, coordinatorProfiles, shareCoordinators } =
    props;
  const access = useAtomValue(captains.access(id));
  const revision = useAtomValue(captains.revision(id));
  const roster = useCaptainRead(
    captains.list,
    access ? { environmentId: id, input: pairScope(home) } : null,
    revision,
    access?.generation,
    access?.activity ? 30_000 : undefined,
  );
  const registry = useContext(RegistryContext);
  const projects = useAtomValue(captains.projects);
  const config = useAtomValue(captains.configs).get(id);
  const rosterCaptains = access?.activity ? roster.data?.captains : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Share each opted-in coordinator host's roster with the Home Projects list without a second RPC.
  useEffect(() => {
    if (!shareCoordinators || !rosterCaptains) return;
    const coordinators = rosterCaptains.filter(
      (c) => c.environmentId === id && c.role === "coordinator",
    );
    if (!coordinators.length) return;
    registry.update(coordinatorProfiles, (prev) => new Map(prev).set(id, coordinators));
    return () =>
      registry.update(coordinatorProfiles, (prev) => {
        if (prev.get(id) !== coordinators) return prev;
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
  }, [registry, coordinatorProfiles, shareCoordinators, id, rosterCaptains]);
  if (!access || !roster.data) return null;
  const pinned = roster.data.captains.filter(
    (c) =>
      c.environmentId === id &&
      c.role === "specialist" &&
      c.pinned &&
      visibleCaptain(c, projects, config),
  );
  return pinned.map((captain) => {
    const target = { environmentId: id, threadId: captain.threadId };
    return (
      <Profile
        key={captain.threadId}
        captains={captains}
        Row={Row}
        copy={copy}
        captain={captain}
        portrait={captain}
        title={captain.name}
        selected={props.selectedKey === id + ":" + captain.threadId}
        hostLabel={props.hostLabel}
        size={28}
        onPress={() => open(target, captain.name)}
        activity={
          access.activity
            ? () => panel({ target, home, name: captain.name, mode: "activity" })
            : undefined
        }
      />
    );
  });
}

function Roster(props: ShelfProps & { routing: boolean | null; generation: number }) {
  const { captains, home, Row, copy } = props;
  const workers = useAtomValue(captains.workers);
  const readable = useAtomValue(captains.historyHosts);
  const revision = useAtomValue(captains.revision(home.environmentId));
  const routing = useCaptainRead(
    captains.routing,
    props.routing ? { environmentId: home.environmentId, input: {} } : null,
    JSON.stringify([revision, ...workers]),
    props.generation,
  );
  const projects = useAtomValue(captains.projects);
  const configs = useAtomValue(captains.configs);
  const groups = routing.data?.coordinators
    ? coordinatorProjects(projects, configs, routing.data, workers)
    : [];
  const enabledRemoteHosts = new Set(
    groups.flatMap((g) =>
      g.hostPresent && g.route?.enabled && g.route.host.environmentId !== home.environmentId
        ? [g.route.host.environmentId]
        : [],
    ),
  );
  const routed = new Map(routing.data?.workers.map((w) => [w.environmentId, w.label]));
  const readableLabels = new Map(readable.map((w) => [w.environmentId, w.label]));
  const remoteIds = [...new Set([...enabledRemoteHosts, ...readableLabels.keys()])].filter(
    (id) => id !== home.environmentId,
  );
  const [limit, setLimit] = useState(0);
  const [coordinatorProfiles] = useState(createCoordinatorProfiles);
  useAtomMount(coordinatorProfiles);
  return (
    <>
      <Host
        coordinatorProfiles={coordinatorProfiles}
        {...props}
        groups={groups}
        limit={limit}
        setLimit={setLimit}
        showProjects={useAtomValue(captains.access(home.environmentId))?.projects === true}
        id={home.environmentId}
        projectRouting={routing.data}
        refreshProjects={workers.size ? routing.refresh : undefined}
        technical={props.technicalReady !== false}
      />
      {routing.failed ? (
        <Row title={copy.retry} detail={copy.failure} danger onPress={routing.refresh} />
      ) : null}
      {remoteIds.map((id) => (
        <RemoteHostCaptains
          key={id}
          {...props}
          id={id}
          hostLabel={routed.get(id) ?? readableLabels.get(id)}
          shareCoordinators={enabledRemoteHosts.has(id)}
          coordinatorProfiles={coordinatorProfiles}
        />
      ))}
    </>
  );
}

function useCaptainActions(
  props: CaptainUI &
    Pick<ShelfProps, "home" | "open"> & {
      id: EnvironmentId;
      historyOnly?: boolean;
      projectRouting?: CaptainRouting | null | undefined;
    },
) {
  const { captains, home, id, Row, copy, open } = props;
  const registry = useContext(RegistryContext);
  const access = useAtomValue(captains.access(home.environmentId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<CoordinatorRecovery | null>(null);
  const pending = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A late launch must not navigate after the list or project disappears.
  useEffect(() => () => pending.current?.abort(), []);
  const ensure = async (input: CaptainEnsureInput) => {
    if (props.historyOnly || pending.current || !registry.get(captains.access(id))?.ensure) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError(null);
    const result = await runAtomCommand(
      registry,
      captains.ensure,
      { environmentId: id, input },
      { signal: controller.signal, reportFailure: false },
    );
    pending.current = null;
    if (controller.signal.aborted) return;
    setBusy(false);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(cause instanceof Error ? cause.message : copy.failure);
      return;
    }
    const captain = result.value;
    if (
      !registry.get(captains.access(id))?.ensure ||
      registry.get(captains.access(home.environmentId))?.home !== home.threadId ||
      captain.environmentId !== id ||
      captain.role !== input.role ||
      (input.projectId && captain.projectId !== input.projectId) ||
      captain.status === "unavailable"
    ) {
      setError(copy.unavailable);
      return;
    }
    registry.update(captains.revision(id), (n) => n + 1);
    open({ environmentId: id, threadId: captain.threadId }, captain.name);
  };
  const change = async (
    project: CoordinatorProject,
    host: ScopedProjectRef,
    enabled: boolean,
    confirmation?: CoordinatorRecovery,
  ) => {
    setRecovery(null);
    if (pending.current || !registry.get(captains.access(home.environmentId))?.configure) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError(null);
    const result = await runAtomCommand(
      registry,
      captains.coordinator,
      {
        ...confirmation,
        home,
        project,
        host,
        enabled,
      },
      { signal: controller.signal, reportFailure: false },
    );
    pending.current = null;
    if (controller.signal.aborted) return;
    setBusy(false);
    registry.update(captains.revision(home.environmentId), (n) => n + 1);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(cause instanceof Error ? cause.message : copy.failure);
      if (enabled) setRecovery(coordinatorRecovery(project, host, cause));
    } else if (
      result.value &&
      registry.get(captains.access(home.environmentId))?.home === home.threadId &&
      registry.get(captains.access(host.environmentId))?.ensure
    ) {
      if (host.environmentId !== home.environmentId)
        registry.update(captains.revision(host.environmentId), (n) => n + 1);
      open(result.value, project.title);
    }
  };
  return {
    busy,
    ensure,
    change,
    feedback: (
      <>
        {error ? <Row title={error} danger /> : null}
        {recovery && access?.configure ? (
          <Row
            title={recovery.offlineConfirmation ? copy.confirmSeparate : copy.replaceCoordinator}
            detail={[
              recovery.project.title,
              props.projectRouting?.workers.find(
                (w) => w.environmentId === recovery.host.environmentId,
              )?.label,
            ]
              .filter(Boolean)
              .join("  ")}
            disabled={busy}
            onPress={() => void change(recovery.project, recovery.host, true, recovery)}
          />
        ) : null}
      </>
    ),
  };
}

type ProjectSettingsProps = CaptainUI & {
  phoneHome: PhoneHome;
  members: readonly EnvironmentProject[];
  open: ShelfProps["open"];
};

export function ProjectCoordinatorSettings(props: ProjectSettingsProps) {
  const { captains, members, phoneHome } = props;
  const home = useAtomValue(phoneHome.selection, (state) => state.home);
  const configs = useAtomValue(captains.configs);
  if (
    !withoutHomeProjects(members, configs).some(
      (p) =>
        !p.archivedAt && !isScratchProject(p, configs.get(p.environmentId)?.scratchWorkspaceRoot),
    )
  )
    return null;
  if (!home)
    return <props.Row title={props.copy.coordinator} detail={props.copy.coordinatorUnavailable} />;
  return (
    <CoordinatorSettings
      key={JSON.stringify([home, members.map((p) => [p.environmentId, p.id])])}
      {...props}
      home={home}
    />
  );
}

function CoordinatorSettings(props: ProjectSettingsProps & { home: ScopedThreadRef }) {
  const { home, captains, members, Row, copy, open } = props;
  const access = useCurrentHome(captains, home);
  const workers = useAtomValue(captains.workers);
  const readable = useAtomValue(captains.historyHosts);
  const revision = useAtomValue(captains.revision(home.environmentId));
  const routing = useCaptainRead(
    captains.routing,
    access?.routing ? { environmentId: home.environmentId, input: {} } : null,
    JSON.stringify([revision, ...workers]),
    access?.generation,
  );
  const projects = useAtomValue(captains.projects);
  const configs = useAtomValue(captains.configs);
  const { busy, change, feedback } = useCaptainActions({
    ...props,
    id: home.environmentId,
    projectRouting: routing.data,
  });
  const selected = (ref: ScopedProjectRef) =>
    members.some((p) => p.environmentId === ref.environmentId && p.id === ref.projectId);
  const groups = routing.data?.coordinators
    ? coordinatorProjects(projects, configs, routing.data, workers).filter((g) =>
        g.members.some(selected),
      )
    : [];
  const ids = new Set(
    groups.flatMap((g) => (g.route ? [] : g.members.map((m) => m.environmentId))),
  );
  const sources = readable.filter((r) => ids.has(r.environmentId));
  const local = useCaptainRead(
    captains.localCoordinators,
    sources.length ? sources.map((r) => r.environmentId) : null,
    JSON.stringify([revision, ...sources.map((r) => r.generation)]),
  );
  if (routing.failed || local.failed)
    return (
      <Row
        title={copy.retry}
        detail={copy.failure}
        onPress={local.failed ? local.refresh : routing.refresh}
      />
    );
  if (!groups.length)
    return (
      <Row
        title={copy.coordinator}
        detail={access?.routing && !routing.data ? copy.loading : copy.coordinatorUnavailable}
      />
    );
  return (
    <>
      {groups.map((project) => {
        const route = project.route;
        const host = route?.host;
        const threadId = route?.threadId;
        const enabled = !!route?.enabled && !!threadId;
        const existing = host
          ? []
          : (local.data?.filter((c) =>
              project.members.some(
                (m) => m.environmentId === c.environmentId && m.projectId === c.projectId,
              ),
            ) ?? []);
        const choices = project.hosts.filter((h) =>
          host
            ? host.environmentId === h.environmentId && host.projectId === h.projectId
            : local.data &&
              (existing.length
                ? existing.some(
                    (c) =>
                      c.environmentId === h.environmentId &&
                      c.projectId === h.projectId &&
                      c.status !== "unavailable",
                  )
                : selected(h)),
        );
        const canRead =
          project.hostPresent && readable.some((h) => h.environmentId === host?.environmentId);
        return (
          <Fragment key={project.key}>
            <Row
              title={copy.coordinator}
              detail={
                enabled
                  ? canRead
                    ? copy.sharedCoordinator
                    : copy.unavailable
                  : threadId || existing.length
                    ? copy.localOnly
                    : !host && !local.data
                      ? copy.loading
                      : copy.off
              }
            />
            {existing.map((c) => (
              <Row
                key={JSON.stringify([c.environmentId, c.threadId])}
                title={c.name}
                detail={copy.openThread}
                disabled={c.status === "unavailable"}
                onPress={() =>
                  open({ environmentId: c.environmentId, threadId: c.threadId }, project.title)
                }
              />
            ))}
            {host && threadId && (
              <Row
                title={project.title}
                detail={copy.openThread}
                disabled={!canRead}
                onPress={() => open({ environmentId: host.environmentId, threadId }, project.title)}
              />
            )}
            {access?.configure &&
              (enabled && host ? (
                <Row
                  title={copy.disableCoordinator}
                  disabled={busy}
                  onPress={() => void change(project, host, false)}
                />
              ) : (
                choices.map((h) => (
                  <Row
                    key={JSON.stringify(h)}
                    title={copy.enableCoordinator}
                    detail={
                      routing.data?.workers.find((w) => w.environmentId === h.environmentId)?.label
                    }
                    disabled={busy}
                    onPress={() => void change(project, h, true)}
                  />
                ))
              ))}
          </Fragment>
        );
      })}
      {feedback}
    </>
  );
}

function Host(
  props: ShelfProps & {
    coordinatorProfiles: CoordinatorProfiles;
    id: EnvironmentId;
    technical: boolean;
    showProjects: boolean;
    limit: number;
    setLimit: (n: number) => void;
    groups: readonly CoordinatorProject[];
    projectRouting?: CaptainRouting | null;
    refreshProjects?: (() => void) | undefined;
  },
) {
  const { captains, home, id, copy, Row, open, panel } = props;
  const access = useAtomValue(captains.access(id));
  const revision = useAtomValue(captains.revision(id));
  const roster = useCaptainRead(
    captains.list,
    access ? { environmentId: id, input: pairScope(home) } : null,
    revision,
    access?.generation,
    // Private decisions emit no shell events. Both phone clients unmount the shelf on blur.
    access?.activity ? 30_000 : undefined,
  );
  const registry = useContext(RegistryContext);
  const { limit, setLimit } = props;
  const projects = useAtomValue(captains.projects);
  const config = useAtomValue(captains.configs).get(id);
  const { ensure, change, busy, feedback } = useCaptainActions(props);
  const { coordinatorProfiles } = props;
  const rosterCaptains = access?.activity ? roster.data?.captains : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Share each authorized roster with the Home project rows without a second RPC.
  useEffect(() => {
    if (!rosterCaptains) return;
    const coordinators = rosterCaptains.filter(
      (c) => c.environmentId === id && c.role === "coordinator",
    );
    if (!coordinators.length) return;
    registry.update(coordinatorProfiles, (prev) => new Map(prev).set(id, coordinators));
    return () =>
      registry.update(coordinatorProfiles, (prev) => {
        if (prev.get(id) !== coordinators) return prev;
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
  }, [registry, coordinatorProfiles, id, rosterCaptains]);
  if (!access) return null;
  const local = id === home.environmentId;
  const leader =
    local && roster.data?.home && sameThread(home, roster.data.home) ? roster.data.home : null;
  const isSelected = (c: Captain) => props.selectedKey === id + ":" + c.threadId;
  const { profiles } = partitionCaptains(
    roster.data?.captains.filter(
      (c) => c.environmentId === id && visibleCaptain(c, projects, config),
    ) ?? [],
    props.groups,
    (captain) => isSelected(captain) || captain.status === "attention" || !!captain.privateDecision,
  );
  const technical = profiles.find(
    (c) =>
      c.role === "technical" &&
      (!props.technicalRef || !props.technical || sameThread(c, props.technicalRef)),
  );
  const projectProfiles = profiles.filter((c) => c.role !== "technical");
  const unpinned = projectProfiles.filter((c) => !c.pinned);
  const attention = unpinned.find(
    (c) =>
      c.role === "specialist" &&
      (c.privateDecision || (c.status === "attention" && !c.privateAttention)),
  );
  const selected = unpinned.find(isSelected);
  const hasEnabledProjects = props.groups.some((g) => g.route?.enabled);
  const showProjectsSection =
    local && access.projects && (hasEnabledProjects || !!attention || !!selected);
  const row = (captain: Captain, title?: string) => {
    const isHome = sameThread(home, captain);
    const target = { environmentId: id, threadId: captain.threadId };
    const name = title ?? (isHome ? captain.name || props.label : captain.name);
    return (
      <Profile
        key={captain.threadId}
        captains={captains}
        Row={Row}
        copy={copy}
        captain={captain}
        portrait={captain}
        title={name}
        selected={isSelected(captain)}
        size={isHome ? 56 : captain.role === "technical" ? 42 : 28}
        onPress={() => open(target, name)}
        edit={
          access.set && (isHome || captain.role === "technical")
            ? () => panel({ target, home, name, mode: "appearance" })
            : undefined
        }
        activity={
          !isHome && access.activity
            ? () => panel({ target, home, name, mode: "activity" })
            : undefined
        }
      />
    );
  };
  return (
    <>
      {leader ? row(leader) : local ? props.fallback : null}
      {roster.failed ? (
        <Row title={copy.retry} detail={copy.failure} danger onPress={roster.refresh} />
      ) : null}
      {props.technical && access.projects && roster.data ? (
        technical ? (
          row(technical)
        ) : props.technicalRef ? (
          <Row
            title={copy.technical}
            portrait={{ shape: "disk", face: "pixel", color: "#8cbcff" }}
            size={42}
            onPress={() => open(props.technicalRef!, copy.technical)}
          />
        ) : access.ensure ? (
          <Row
            title={copy.technical}
            portrait={{ shape: "disk", face: "pixel", color: "#8cbcff" }}
            size={42}
            disabled={busy}
            onPress={() => void ensure({ role: "technical" })}
          />
        ) : null
      ) : null}
      {projectProfiles.filter((c) => c.role === "specialist" && c.pinned).map((c) => row(c))}
      {feedback}
      {showProjectsSection && (
        <Row
          title={copy.projects}
          danger={!!attention?.privateDecision}
          expanded={limit > 0}
          onPress={() => {
            if (!limit) props.refreshProjects?.();
            setLimit(limit ? 0 : 8);
          }}
        />
      )}
      {showProjectsSection &&
      roster.data &&
      (limit > 0 || attention || selected || hasEnabledProjects) ? (
        <Projects
          {...props}
          limit={limit}
          more={(shown) => setLimit(shown + 8)}
          profiles={projectProfiles}
          attention={attention}
          selected={selected}
          row={row}
          busy={busy}
          routing={props.projectRouting}
          groups={props.groups}
          canConfigure={access.configure}
          change={change}
          open={open}
        />
      ) : null}
    </>
  );
}

function Profile({
  captains,
  Row,
  copy,
  captain,
  hostLabel,
  ...props
}: CaptainUI &
  CaptainRowProps & {
    captain: ScopedThreadRef &
      Partial<Pick<Captain, "status" | "privateAttention" | "privateDecision">>;
    hostLabel?: string | undefined;
  }) {
  const status = useAtomValue(captains.shell(captain), (thread) =>
    captainRowStatus(thread, captain),
  );
  const disabled = props.disabled || status === "unavailable";
  const registry = useContext(RegistryContext);
  const rows = useContext(RowsContext);
  const { environmentId, threadId } = captain;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Only a mounted, directly openable row replaces a thread list entry.
  useEffect(
    () =>
      rows && !disabled ? mountCaptainRow(registry, rows, environmentId, threadId) : undefined,
    [registry, rows, disabled, environmentId, threadId],
  );
  return (
    <Row
      {...props}
      disabled={disabled}
      danger={captainNeedsAction(status)}
      activityAttention={captain.privateDecision === true}
      detail={[
        status === "idle"
          ? undefined
          : status === "decision"
            ? copy.activity + "  " + copy.decision
            : copy[status],
        hostLabel,
      ]
        .filter(Boolean)
        .join("  ")}
    />
  );
}

function Projects({
  coordinatorProfiles,
  home,
  selectedKey,
  panel,
  captains,
  Row,
  copy,
  id,
  profiles,
  attention,
  selected,
  limit,
  more,
  row,
  busy,
  routing,
  groups,
  canConfigure,
  change,
  open,
}: CaptainUI &
  Pick<ShelfProps, "home" | "panel" | "selectedKey"> & {
    id: EnvironmentId;
    coordinatorProfiles: CoordinatorProfiles;
    profiles: readonly Captain[];
    attention?: Captain;
    selected?: Captain;
    limit: number;
    more: (shown: number) => void;
    row: (captain: Captain, title?: string) => ReactNode;
    busy: boolean;
    routing?: CaptainRouting | null | undefined;
    groups: readonly CoordinatorProject[];
    canConfigure: boolean;
    change: (
      project: CoordinatorProject,
      host: ScopedProjectRef,
      enabled: boolean,
    ) => Promise<void>;
    open: ShelfProps["open"];
  }) {
  const byHost = useAtomValue(coordinatorProfiles);
  const all = useAtomValue(captains.projects);
  const configs = useAtomValue(captains.configs);
  const readable = useAtomValue(captains.historyHosts);
  const projects = withoutHomeProjects(all, configs).filter(
    (project) =>
      project.environmentId === id &&
      !isScratchProject(project, configs.get(id)?.scratchWorkspaceRoot) &&
      !project.archivedAt,
  );
  const label = (ref: ScopedProjectRef) =>
    routing?.workers.find((w) => w.environmentId === ref.environmentId)?.label ?? ref.environmentId;
  const page = groups.filter((g, i) => g.route?.enabled || (canConfigure && i < limit));
  const history = profiles.filter(
    (c) =>
      !c.pinned &&
      (c === selected ||
        c === attention ||
        (limit > 0 && (c.role !== "coordinator" || c.status === "attention"))),
  );
  return (
    <>
      {page.map((project) => {
        const route = project.route;
        const host = route?.host;
        const threadId = route?.threadId;
        const canRead =
          project.hostPresent &&
          host &&
          readable.some((r) => r.environmentId === host.environmentId);
        const elected =
          canRead &&
          byHost
            .get(host.environmentId)
            ?.find((c) => c.threadId === threadId && c.projectId === host.projectId);
        return (
          <Fragment key={project.key}>
            {route?.enabled && host && threadId ? (
              <>
                <Profile
                  captains={captains}
                  Row={Row}
                  copy={copy}
                  captain={elected || { environmentId: host.environmentId, threadId }}
                  selected={selectedKey === host.environmentId + ":" + threadId}
                  title={project.title}
                  hostLabel={label(host)}
                  disabled={!canRead}
                  activity={
                    canRead
                      ? () =>
                          panel({
                            home,
                            target: { environmentId: host.environmentId, threadId },
                            name: project.title,
                            mode: "activity",
                          })
                      : undefined
                  }
                  onPress={() =>
                    open({ environmentId: host.environmentId, threadId }, project.title)
                  }
                />
                {limit > 0 && canConfigure && (
                  <Row
                    title={copy.disableCoordinator}
                    disabled={busy}
                    onPress={() => void change(project, host, false)}
                  />
                )}
              </>
            ) : (
              <>
                {host && !project.hosts.length ? (
                  <Row title={project.title} detail={copy.unavailable} disabled />
                ) : null}
                {project.hosts.map((h) => (
                  <Row
                    key={JSON.stringify(h)}
                    title={project.title}
                    detail={copy.enableCoordinator + " " + label(h)}
                    disabled={busy}
                    onPress={() => void change(project, h, true)}
                  />
                ))}
              </>
            )}
          </Fragment>
        );
      })}
      {history.map((c) =>
        row(
          c,
          c.role === "coordinator" ? projects.find((p) => p.id === c.projectId)?.title : undefined,
        ),
      )}
      {limit > 0 && id === home.environmentId && groups.length === 0 && !history.length ? (
        <Row title={copy.empty} />
      ) : null}
      {limit > 0 && canConfigure && groups.length > page.length ? (
        <Row title={copy.more} onPress={() => more(limit)} />
      ) : null}
    </>
  );
}
