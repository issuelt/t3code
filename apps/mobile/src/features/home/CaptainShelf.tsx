import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import {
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
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef, ScopedProjectRef } from "@t3tools/contracts/environment";
import type { Captain, CaptainEnsureInput } from "@t3tools/contracts/home";
import {
  Fragment,
  type ComponentType,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import {
  eligibleWorkers,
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
    | "enableCoordinator"
    | "disableCoordinator"
    | "more"
    | "retry"
    | "failure"
    | "unavailable"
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

interface ShelfProps extends CaptainUI {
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
  return <Roster key={access.generation} {...props} routing={access.routing} />;
}

function Roster(props: ShelfProps & { routing: boolean | null }) {
  const { captains, home, Row, copy } = props;
  const workers = useAtomValue(captains.workers);
  const readable = useAtomValue(captains.historyHosts);
  const revision = useAtomValue(captains.revision(home.environmentId));
  const routing = useCaptainRead(
    captains.routing,
    props.routing ? { environmentId: home.environmentId, input: {} } : null,
    JSON.stringify([revision, ...workers]),
  );
  const projects = useAtomValue(captains.projects);
  const configs = useAtomValue(captains.configs);
  const groups = routing.data?.coordinators
    ? coordinatorProjects(projects, configs, routing.data, workers)
    : [];
  const route =
    routing.data && !routing.failed
      ? eligibleWorkers(home.environmentId, routing.data, workers)
      : null;
  const eligible = route?.eligible ?? [];
  // Only servers predating routing can assume local work. Denied routing has no known eligible host.
  const technicalId = props.routing === null ? home.environmentId : route?.technicalId;
  const remote = eligible.filter((worker) => worker.environmentId !== home.environmentId);
  const routed = new Map(routing.data?.workers.map((w) => [w.environmentId, w.label]));
  const active = new Set(remote.map((worker) => worker.environmentId));
  const history = readable.filter(
    ({ environmentId }) =>
      environmentId !== home.environmentId &&
      !active.has(environmentId) &&
      (props.routing === false || routed.has(environmentId)),
  );
  const preferred = remote.find((worker) => worker.environmentId === technicalId);
  return (
    <>
      <Host
        {...props}
        groups={groups}
        id={home.environmentId}
        projectRouting={routing.data}
        refreshProjects={workers.size ? routing.refresh : undefined}
        technical={technicalId === home.environmentId}
        historyOnly={
          props.routing !== null && !eligible.some((w) => w.environmentId === home.environmentId)
        }
      >
        {preferred ? (
          <Host
            {...props}
            groups={groups}
            key={preferred.environmentId}
            id={preferred.environmentId}
            hostLabel={preferred.label}
            technical
          />
        ) : null}
      </Host>
      {routing.failed ? (
        <Row title={copy.retry} detail={copy.failure} danger onPress={routing.refresh} />
      ) : null}
      {remote
        .filter((worker) => worker !== preferred)
        .map((worker) => (
          <Host
            {...props}
            groups={groups}
            key={worker.environmentId}
            id={worker.environmentId}
            hostLabel={worker.label}
            technical={false}
          />
        ))}
      {history.map((worker) => (
        <Host
          {...props}
          groups={groups}
          key={worker.environmentId}
          id={worker.environmentId}
          hostLabel={routed.get(worker.environmentId) ?? worker.label}
          technical={false}
          historyOnly
        />
      ))}
    </>
  );
}

function Host(
  props: ShelfProps & {
    id: EnvironmentId;
    technical: boolean;
    historyOnly?: boolean;
    groups: readonly CoordinatorProject[];
    projectRouting?: CaptainRouting | null;
    refreshProjects?: (() => void) | undefined;
    hostLabel?: string;
    children?: ReactNode;
  },
) {
  const { captains, home, id, copy, Row, open, panel } = props;
  const access = useAtomValue(captains.access(id));
  const revision = useAtomValue(captains.revision(id));
  const roster = useCaptainRead(
    captains.list,
    access ? { environmentId: id, input: pairScope(home) } : null,
    JSON.stringify([revision, access?.generation]),
  );
  const registry = useContext(RegistryContext);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState(0);
  const [recovery, setRecovery] = useState<CoordinatorRecovery | null>(null);
  const projects = useAtomValue(captains.projects);
  const config = useAtomValue(captains.configs).get(id);
  const pending = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A late launch must not navigate after the list disappears.
  useEffect(() => () => pending.current?.abort(), []);
  if (!access) return null;
  const local = id === home.environmentId;
  const leader =
    local && roster.data?.home && sameThread(home, roster.data.home) ? roster.data.home : null;
  const { profiles, history } = partitionCaptains(
    roster.data?.captains.filter(
      (c) => c.environmentId === id && visibleCaptain(c, projects, config),
    ) ?? [],
    props.groups,
  );
  const technical = profiles.find((c) => c.role === "technical");
  const isSelected = (c: Captain) => props.selectedKey === id + ":" + c.threadId;
  const projectProfiles = profiles.filter((c) => c.role !== "technical");
  const unpinned = projectProfiles.filter((c) => !c.pinned);
  const attention = unpinned.find((c) => c.status === "attention");
  const selected = unpinned.find(isSelected);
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
    deleted?: ThreadId,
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
      { home, project, host, enabled, ...(deleted ? { deleted } : {}) },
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
  const row = (captain: Captain, title?: string) => {
    const isHome = sameThread(home, captain);
    const target = { environmentId: id, threadId: captain.threadId };
    const name = title ?? (isHome ? props.label : captain.name);
    return (
      <Profile
        key={captain.threadId}
        captains={captains}
        Row={Row}
        copy={copy}
        captain={captain}
        title={name}
        selected={isSelected(captain)}
        hostLabel={props.hostLabel}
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
      {props.children}
      {roster.failed ? (
        <Row title={copy.retry} detail={copy.failure} danger onPress={roster.refresh} />
      ) : null}
      {props.technical && access.projects && roster.data ? (
        technical ? (
          row(technical)
        ) : access.ensure ? (
          <Row
            title={copy.technical}
            detail={props.hostLabel}
            portrait={{ shape: "disk", face: "pixel", color: "#8cbcff" }}
            size={42}
            disabled={busy}
            onPress={() => void ensure({ role: "technical" })}
          />
        ) : null
      ) : null}
      {!props.technical && technical && access.activity ? (
        <Row
          title={copy.activity}
          detail={[
            technical.name,
            props.hostLabel,
            technical.status === "attention" && copy.attention,
          ]
            .filter(Boolean)
            .join("  ")}
          selected={isSelected(technical)}
          danger={technical.status === "attention"}
          onPress={() =>
            panel({
              target: { environmentId: id, threadId: technical.threadId },
              home,
              name: technical.name,
              mode: "activity",
            })
          }
        />
      ) : null}
      {projectProfiles.filter((c) => c.pinned).map((c) => row(c))}
      {history.map((c) => {
        const target = { environmentId: id, threadId: c.threadId };
        return (
          <Row
            key={c.threadId}
            title={copy.openThread}
            detail={[c.name, props.hostLabel].filter(Boolean).join("  ")}
            selected={isSelected(c)}
            danger={c.status === "attention"}
            disabled={c.status === "unavailable"}
            onPress={() => open(target, c.name)}
            activity={
              access.activity
                ? () => panel({ home, target, name: c.name, mode: "activity" })
                : undefined
            }
          />
        );
      })}
      {error ? <Row title={error} danger /> : null}
      {recovery && access.configure ? (
        <Row
          title={copy.replaceCoordinator}
          detail={recovery.project.title}
          disabled={busy}
          onPress={() => void change(recovery.project, recovery.host, true, recovery.deleted)}
        />
      ) : null}
      {access.projects && roster.data && (local || unpinned.length > 0) ? (
        <>
          <Row
            title={copy.projects}
            detail={props.hostLabel}
            danger={!!attention}
            expanded={limit > 0}
            onPress={() => {
              if (!limit) props.refreshProjects?.();
              setLimit(limit ? 0 : 8);
            }}
          />
          {limit > 0 ||
          attention ||
          selected ||
          (local && props.groups.some((g) => g.route?.enabled)) ? (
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
              groups={local ? props.groups : []}
              canConfigure={access.configure}
              change={change}
              open={open}
            />
          ) : null}
        </>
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
}: CaptainUI & CaptainRowProps & { captain: Captain; hostLabel?: string }) {
  const status = useAtomValue(captains.shell(captain), (thread) => {
    if (captain.status === "unavailable" || thread?.archivedAt) return "unavailable";
    if (!thread) return captain.status;
    if (
      captain.status === "attention" ||
      thread.hasPendingApprovals ||
      thread.hasPendingUserInput ||
      thread.latestRun?.status === "failed"
    )
      return "attention";
    return threadRuntimeIsActive(thread.runtime) ? "working" : "idle";
  });
  return (
    <Row
      {...props}
      portrait={captain}
      disabled={status === "unavailable"}
      danger={status === "attention" || status === "unavailable"}
      detail={[status === "idle" ? undefined : copy[status], hostLabel].filter(Boolean).join("  ")}
    />
  );
}

function Projects({
  home,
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
  Pick<ShelfProps, "home" | "panel"> & {
    id: EnvironmentId;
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
        return (
          <Fragment key={project.key}>
            {route?.enabled && host && threadId ? (
              <>
                <Row
                  title={project.title}
                  detail={label(host)}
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
      {limit > 0 && groups.length === 0 && !history.length ? <Row title={copy.empty} /> : null}
      {limit > 0 && canConfigure && groups.length > page.length ? (
        <Row title={copy.more} onPress={() => more(limit)} />
      ) : null}
    </>
  );
}
