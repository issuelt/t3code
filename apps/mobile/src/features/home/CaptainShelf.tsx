import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { withoutHomeProjects } from "@t3tools/client-runtime/state/projects";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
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
    | "more"
    | "retry"
    | "failure"
    | "unavailable"
    | "attention"
    | "working"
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
        id={home.environmentId}
        technical={technicalId === home.environmentId}
        historyOnly={
          props.routing !== null && !eligible.some((w) => w.environmentId === home.environmentId)
        }
      >
        {preferred ? (
          <Host
            {...props}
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
            key={worker.environmentId}
            id={worker.environmentId}
            hostLabel={worker.label}
            technical={false}
          />
        ))}
      {history.map((worker) => (
        <Host
          {...props}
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
  const pending = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A late launch must not navigate after the list disappears.
  useEffect(() => () => pending.current?.abort(), []);
  if (!access) return null;
  const local = id === home.environmentId;
  const leader =
    local && roster.data?.home && sameThread(home, roster.data.home) ? roster.data.home : null;
  const profiles = roster.data?.captains.filter((c) => c.environmentId === id) ?? [];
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
      {error ? <Row title={error} danger /> : null}
      {access.projects && roster.data && (local || !props.historyOnly || unpinned.length > 0) ? (
        <>
          <Row
            title={copy.projects}
            detail={props.hostLabel}
            danger={!!attention}
            expanded={limit > 0}
            onPress={() => setLimit(limit ? 0 : 8)}
          />
          {limit > 0 || attention || selected ? (
            <Projects
              {...props}
              limit={limit}
              more={(shown) => setLimit(shown + 8)}
              profiles={projectProfiles}
              attention={attention}
              selected={selected}
              row={row}
              busy={busy}
              ensure={!props.historyOnly && access.ensure ? ensure : undefined}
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
  ensure,
}: CaptainUI & {
  id: EnvironmentId;
  profiles: readonly Captain[];
  attention?: Captain;
  selected?: Captain;
  limit: number;
  more: (shown: number) => void;
  row: (captain: Captain, title?: string) => ReactNode;
  busy: boolean;
  ensure?: (input: CaptainEnsureInput) => Promise<void>;
}) {
  const all = useAtomValue(captains.projects);
  const configs = useAtomValue(captains.configs);
  const projects = withoutHomeProjects(all, configs).filter(
    (project) => project.environmentId === id && !project.isScratch && !project.archivedAt,
  );
  if (limit === 0) {
    return profiles
      .filter((c) => c === attention || c === selected)
      .map((c) =>
        row(
          c,
          c.role === "coordinator" ? projects.find((p) => p.id === c.projectId)?.title : undefined,
        ),
      );
  }
  const coordinators = new Map(
    profiles.filter((c) => c.role === "coordinator").map((c) => [c.projectId, c]),
  );
  const specialists = profiles.filter((c) => c.role === "specialist" && !c.pinned);
  const byProject = new Map<Captain["projectId"], Captain[]>();
  for (const captain of specialists) {
    const group = byProject.get(captain.projectId);
    if (group) group.push(captain);
    else byProject.set(captain.projectId, [captain]);
  }
  const visible = projects.filter((p) => ensure || coordinators.has(p.id) || byProject.has(p.id));
  const projectIds = new Set(projects.map((p) => p.id));
  const ungrouped = profiles.filter(
    (c) => !c.pinned && (!c.projectId || !projectIds.has(c.projectId)),
  );
  const priority = new Set(
    profiles
      .filter((c) => c === selected || (!c.pinned && c.status === "attention"))
      .map((c) => c.projectId),
  );
  const page = visible.filter((p, index) => index < limit || priority.has(p.id));
  return (
    <>
      {page.map((project) => {
        const captain = coordinators.get(project.id);
        return (
          <Fragment key={project.id}>
            {captain ? (
              row(captain, project.title)
            ) : (
              <Row
                title={project.title}
                disabled={busy || !ensure}
                portrait={{ shape: "disk", face: "pixel", color: "#91d8b2" }}
                size={26}
                onPress={
                  ensure
                    ? () => void ensure({ role: "coordinator", projectId: project.id })
                    : undefined
                }
              />
            )}
            {byProject.get(project.id)?.map((specialist) => row(specialist))}
          </Fragment>
        );
      })}
      {ungrouped.map((captain) => row(captain))}
      {visible.length === 0 && !ungrouped.length ? <Row title={copy.empty} /> : null}
      {visible.length > page.length ? (
        <Row title={copy.more} onPress={() => more(page.length)} />
      ) : null}
    </>
  );
}
