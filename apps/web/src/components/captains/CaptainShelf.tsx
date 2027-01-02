import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { createContext, useContext, useEffect, useState } from "react";
import { useAtomValue, RegistryContext } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon, EllipsisIcon, PencilIcon, PlusIcon } from "lucide-react";
import { T, msg, useGT, useMessages } from "gt-react";
import { AuthOrchestrationReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type Captain } from "@t3tools/contracts/home";
import { type EnvironmentId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef, type ScopedProjectRef } from "@t3tools/contracts/environment";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  captainRowStatus as statusFor,
  captainNeedsAction,
  mountCaptainRow,
  type CaptainRows,
  coordinatorCommand,
  coordinatorProjects,
  partitionCaptains,
  visibleCaptain,
  coordinatorRecovery,
  type CoordinatorRecovery,
  type CoordinatorProject,
} from "@t3tools/client-runtime/state/coordinators";
import { homeSelectionAtom } from "~/state/homeSelection";
import { environmentServerConfigsAtom } from "~/state/server";
import { useEnvironmentScope, useEnvironmentsWithScope } from "~/state/session";

import {
  useProjects,
  useDescendantSubagentShells,
  useQuietThreadShell,
  useQuietThreadShells,
} from "~/state/entities";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { threadFamilies } from "~/state/threads";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { captainList, setCaptain, ensureCaptain, configureCaptains } from "~/state/captains";
import { useAtomCommand } from "~/state/use-atom-command";
import { HomeControls, type HomeTarget } from "./HomeControls";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "~/state/query";
import { cn } from "~/lib/utils";
import { Dialog, DialogHeader, DialogTitle, DialogPopup, DialogPanel } from "../ui/dialog";
import { Button } from "../ui/button";
import { useSidebarVisibility } from "../ui/sidebar";
import { CaptainPortrait } from "./CaptainPortrait";
import { CaptainEditor } from "./CaptainEditor";
import { CaptainActivity } from "./CaptainActivity";

type Navigation = { onOpen: (ref: ScopedThreadRef) => void; active: ScopedThreadRef | null };

const RowsContext = createContext<CaptainRows | null>(null);
type RowStatus = ReturnType<typeof statusFor>;
function portraitStatus(status: RowStatus): Captain["status"] {
  return status === "idle" || status === "unavailable"
    ? status
    : captainNeedsAction(status)
      ? "attention"
      : "working";
}

function useCaptainRow({ environmentId, threadId }: ScopedThreadRef, direct: boolean) {
  const rows = useContext(RowsContext);
  const registry = useContext(RegistryContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Only a mounted button that opens the chat can replace its ordinary list row.
  useEffect(
    () => (rows && direct ? mountCaptainRow(registry, rows, environmentId, threadId) : undefined),
    [registry, rows, direct, environmentId, threadId],
  );
}

function Status({ status }: { status: RowStatus }) {
  const gt = useGT();
  return (
    <span
      className={cn(
        "shrink-0 text-xs text-muted-foreground",
        captainNeedsAction(status) && "text-warning",
        status === "working" && "text-info",
      )}
    >
      {
        {
          idle: gt`Idle`,
          working: gt`Working`,
          waiting: gt`Waiting`,
          approval: gt`Approval`,
          input: gt({ context: "thread status: needs user input" })`Input`,
          failed: gt`Failed`,
          decision: gt`Decision`,
          attention: gt`Needs you`,
          unavailable: gt`Unavailable`,
        }[status]
      }
    </span>
  );
}

function CrewRow({
  threadRef,
  title,
  onOpen,
}: {
  threadRef: ScopedThreadRef;
  title: string;
  onOpen: Navigation["onOpen"];
}) {
  const thread = useQuietThreadShell(threadRef);
  return (
    <button
      type="button"
      onClick={() => onOpen(threadRef)}
      className="flex pointer-coarse:min-h-11 w-full items-center gap-2 rounded-lg px-2 py-1.5 text-start hover:bg-accent"
    >
      <span className="min-w-0 flex-1 truncate text-sm">{title}</span>
      <Status status={statusFor(thread)} />
      <ArrowUpRightIcon className="size-3.5 text-muted-foreground" />
    </button>
  );
}

function Crew({ captain, onOpen }: { captain: Captain; onOpen: Navigation["onOpen"] }) {
  const { environmentId, threadId } = captain;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The shell omits settled workers. Keep their family mounted only while Crew is open.
  useEffect(
    () => threadFamilies.mount(appAtomRegistry, environmentId, threadId),
    [environmentId, threadId],
  );
  const family = threadFamilyRead(useAtomValue(threadFamilies.familyAtom(environmentId, threadId)));
  const local = useDescendantSubagentShells(scopeThreadRef(environmentId, threadId));
  const linked = useQuietThreadShells().filter(
    (t) =>
      t.delegatedFrom?.environmentId === environmentId && t.delegatedFrom.threadId === threadId,
  );
  const crew = new Map(
    [
      ...local.map((t) => ({ ref: scopeThreadRef(environmentId, t.id), title: t.title })),
      ...linked.map((t) => ({ ref: scopeThreadRef(t.environmentId, t.id), title: t.title })),
    ].map((row) => [scopedThreadKey(row.ref), row]),
  );
  return (
    <div>
      <p className="mb-4 max-h-36 overflow-auto text-sm whitespace-pre-wrap wrap-anywhere select-text">
        {captain.job}
      </p>
      {family === "failed" && (
        <Button
          size="xs"
          variant="ghost"
          onClick={() => threadFamilies.refresh(appAtomRegistry, environmentId, threadId)}
        >
          <T>Retry</T>
        </Button>
      )}
      {crew.size === 0 && family === "pending" && (
        <p>
          <T>Loading…</T>
        </p>
      )}
      {crew.size === 0 && family === "settled" ? (
        <p className="text-sm text-muted-foreground">
          <T>No crew threads yet.</T>
        </p>
      ) : (
        Array.from(crew, ([key, row]) => (
          <CrewRow key={key} title={row.title} threadRef={row.ref} onOpen={onOpen} />
        ))
      )}
    </div>
  );
}

function CaptainRow({
  captain,
  onSelect,
  isHome = false,
  direct = false,
  compact = false,
  active = false,
}: {
  captain: Captain;
  onSelect: () => void;
  isHome?: boolean;
  direct?: boolean;
  compact?: boolean;
  active?: boolean;
}) {
  const thread = useQuietThreadShell(scopeThreadRef(captain.environmentId, captain.threadId));
  const status = statusFor(thread, captain);
  useCaptainRow(captain, direct && status !== "unavailable");
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      className={cn(
        "group flex pointer-coarse:min-h-11 w-full min-w-0 items-center gap-3 rounded-xl px-2 py-1.5 text-start hover:bg-accent focus-visible:ring-inset focus-visible:ring-1 focus-visible:ring-ring",
        active && "bg-accent",
      )}
      onClick={onSelect}
    >
      <CaptainPortrait
        {...captain}
        size={isHome ? 64 : compact ? 27 : 48}
        status={portraitStatus(status)}
        animate={!compact}
      />
      <span className="flex min-w-0 flex-1 flex-col items-start">
        <span
          className={cn(
            "w-full truncate font-semibold",
            isHome ? "text-lg" : compact ? "text-xs" : "text-sm",
          )}
        >
          {captain.name}
        </span>
        {(!compact || status !== "idle") && <Status status={status} />}
      </span>
    </button>
  );
}

function Roster({
  home,
  environmentId,
  projectId,
  groups,
  technical,
  hostLabel,
  expanded = true,
  technicalId,
  modern,
  controls,
  active,
  onOpen,
}: Navigation & {
  home: ScopedThreadRef | null;
  environmentId: EnvironmentId;
  projectId?: ProjectId;
  groups: readonly CoordinatorProject[];
  technical?: boolean;
  hostLabel?: string;
  expanded?: boolean;
  technicalId?: ThreadId | undefined;
  modern: boolean;
  controls?: React.ReactNode;
}) {
  const gt = useGT();
  const read = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const write = useAtomValue(setCaptain.permissionAtom(environmentId));
  const input = home ? { homeEnvironmentId: home.environmentId, homeThreadId: home.threadId } : {};
  const query = useEnvironmentQuery(read ? captainList({ environmentId, input }) : null);
  const resolve = useMessages();
  const ensure = useAtomCommand(ensureCaptain, { reportFailure: false });
  const canEnsure = useAtomValue(ensureCaptain.permissionAtom(environmentId));
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const localHome = home?.environmentId === environmentId ? home : null;
  const savedHome = query.data?.home;
  const leader: Captain | null =
    !projectId && localHome
      ? savedHome &&
        savedHome.environmentId === environmentId &&
        savedHome.threadId === localHome.threadId
        ? savedHome
        : {
            ...localHome,
            name: gt`Home`,
            job: "Home",
            face: "smile",
            shape: "spark",
            color: "#ffd46a",
            status: "idle",
          }
      : null;
  const [view, setView] = useState<"crew" | "activity" | "editor" | null>(null);
  const [selected, setSelected] = useState<ThreadId>();
  const projects = useProjects();
  const config = useAtomValue(environmentServerConfigsAtom).get(environmentId);
  const currentProject =
    projectId && projects.find((p) => p.environmentId === environmentId && p.id === projectId);
  const captains =
    query.data?.captains.filter(
      (c) => c.environmentId === environmentId && visibleCaptain(c, projects, config),
    ) ?? [];
  const editingHome = !!leader && selected === leader.threadId;
  const profile = editingHome ? leader : captains.find((c) => c.threadId === selected);
  const shell = useQuietThreadShell(
    profile ? scopeThreadRef(environmentId, profile.threadId) : null,
  );
  const currentStatus = statusFor(shell, profile);
  const current = profile ? { ...profile, status: portraitStatus(currentStatus) } : undefined;
  const close = () => setView(null);
  const open = (ref: ScopedThreadRef) => {
    close();
    onOpen(ref);
  };
  const refresh = query.refresh;
  const sidebarVisible = useSidebarVisibility();
  const owner = useOwnerWindow();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Private consultations never emit shell events. Only refresh the roster, never the transcript.
  useEffect(() => {
    if (!sidebarVisible || !read || projectId || query.isPending) return;
    const refreshVisible = () => {
      if (owner.document.visibilityState === "visible") refresh();
    };
    owner.addEventListener("focus", refreshVisible);
    owner.document.addEventListener("visibilitychange", refreshVisible);
    const timer = owner.setInterval(refreshVisible, 30_000);
    return () => {
      owner.clearInterval(timer);
      owner.removeEventListener("focus", refreshVisible);
      owner.document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [owner, sidebarVisible, read, projectId, query.isPending, refresh]);
  if (!read) return null;
  const role = technical ? "technical" : null;
  const builtin =
    role &&
    captains.find(
      (c) => c.role === role && c.pinned && (!technicalId || c.threadId === technicalId),
    );

  const { profiles, history, elected } = partitionCaptains(captains, groups, () => !modern);
  // Expanded projects already show their own Activity button.
  const activity = expanded ? history : [...history, ...elected.filter((c) => c.privateDecision)];
  const activityProfiles = (
    projectId ? elected.filter((c) => c.projectId === projectId) : activity
  ).filter(
    (c) =>
      expanded ||
      c.privateDecision ||
      (active?.environmentId === environmentId && active.threadId === c.threadId),
  );
  const visible = profiles.filter(
    (c) =>
      (!modern && c.role !== "technical") ||
      (projectId
        ? c.projectId === projectId && c.role !== "technical" && !c.pinned
        : c.pinned && c.role !== "technical"),
  );
  const pending =
    !projectId && home && modern
      ? profiles.filter((c) => c.privateDecision && !c.pinned && c.role !== "technical")
      : [];
  const openRole = async () => {
    if (opening || !role || !localHome) return;
    const {
      home: selectedHome,
      technical: selectedTechnical,
      technicalReady,
    } = appAtomRegistry.get(homeSelectionAtom);
    if (!selectedHome || scopedThreadKey(selectedHome) !== scopedThreadKey(localHome)) return;
    if (!technicalReady || selectedTechnical?.threadId !== technicalId) return;
    if (selectedTechnical) {
      open(selectedTechnical);
      return;
    }
    setOpening(true);
    setError(null);
    const result = await ensure({
      environmentId,
      input: { role },
    });
    setOpening(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, resolve));
      return;
    }
    refresh();
    const latest = appAtomRegistry.get(homeSelectionAtom);
    if (
      result.value.environmentId === environmentId &&
      result.value.role === role &&
      latest.home &&
      scopedThreadKey(latest.home) === scopedThreadKey(localHome) &&
      (!latest.technical || latest.technical.threadId === result.value.threadId)
    )
      open(scopeThreadRef(environmentId, result.value.threadId));
  };
  const renderCaptain = (c: Captain) => {
    const inspect = () => {
      setSelected(c.threadId);
      setView(c.privateDecision ? "activity" : "crew");
      refresh();
    };
    return (
      <div className="flex items-center pe-1" key={c.threadId}>
        <CaptainRow
          captain={c}
          direct={modern && c.status !== "unavailable"}
          compact={!!projectId}
          active={active?.environmentId === environmentId && active.threadId === c.threadId}
          onSelect={() =>
            modern && c.status !== "unavailable"
              ? open(scopeThreadRef(environmentId, c.threadId))
              : inspect()
          }
        />
        {modern && (
          <Button
            size={c.privateDecision ? "xs" : "icon"}
            variant="ghost-muted"
            aria-label={gt`Details for ${{ name: c.name }}`}
            onClick={inspect}
          >
            {c.privateDecision ? <T>Activity</T> : <EllipsisIcon />}
          </Button>
        )}
      </div>
    );
  };
  if (
    !leader &&
    !controls &&
    !role &&
    !activityProfiles.length &&
    !pending.length &&
    !visible.length &&
    (!projectId || !write)
  )
    return null;
  return (
    <section
      aria-label={gt`Captains`}
      className={projectId ? "ms-4 border-s border-border ps-1" : "mx-2"}
    >
      {(leader || controls) && (
        <div className="flex items-center gap-1.5 rounded-2xl bg-foreground/[0.045] pe-1">
          {leader && (
            <CaptainRow
              captain={leader}
              isHome
              active={
                active?.environmentId === environmentId && active.threadId === leader.threadId
              }
              onSelect={() => open(scopeThreadRef(environmentId, leader.threadId))}
            />
          )}
          {leader && write && (
            <Button
              size="icon"
              variant="ghost-muted"
              aria-label={gt`Edit Home`}
              disabled={!savedHome || savedHome.threadId !== leader.threadId}
              onClick={() => {
                setSelected(leader.threadId);
                setView("editor");
              }}
            >
              <PencilIcon />
            </Button>
          )}
          {controls}
        </div>
      )}
      {query.error && (
        <Button size="xs" variant="ghost" onClick={refresh}>
          <T>Retry</T>
        </Button>
      )}
      {role &&
        (builtin
          ? renderCaptain(builtin)
          : (technicalId || (modern && canEnsure)) &&
            query.data && (
              <button
                type="button"
                className="group flex pointer-coarse:min-h-11 w-full items-center gap-3 rounded-xl px-2 py-1.5 text-start text-sm font-semibold hover:bg-accent"
                disabled={opening}
                onClick={() => void openRole()}
              >
                <CaptainPortrait
                  size={48}
                  shape="disk"
                  color="#8cbcff"
                  face="pixel"
                  status="idle"
                  animate
                />
                <span className="flex min-w-0 flex-col items-start">
                  <span className="max-w-full truncate">{gt`Technical CoS`}</span>
                  <Status status="idle" />
                </span>
              </button>
            ))}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {activityProfiles.map((captain) => (
        <button
          key={captain.threadId}
          type="button"
          className="flex pointer-coarse:min-h-11 w-full items-center gap-2 rounded-lg px-2 py-1.5 text-start text-xs hover:bg-accent"
          aria-description={captain.name}
          onClick={() => {
            setSelected(captain.threadId);
            setView("activity");
            refresh();
          }}
        >
          <T>Activity</T>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {captain.role === "coordinator"
              ? [captain.name, hostLabel].filter(Boolean).join("  ")
              : hostLabel}
          </span>
          {captain.privateDecision && <Status status="decision" />}
        </button>
      ))}
      {pending.map((captain) => (
        <button
          type="button"
          key={"decision:" + captain.threadId}
          className="group flex min-h-11 w-full items-center gap-2 rounded-xl px-3 py-1 text-start hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => {
            setSelected(captain.threadId);
            setView("activity");
            refresh();
          }}
        >
          <CaptainPortrait {...captain} size={28} status="attention" />
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{captain.name}</span>
          <Status status="decision" />
          <ArrowUpRightIcon className="size-3.5 text-muted-foreground" />
        </button>
      ))}
      {visible.map(renderCaptain)}
      {write &&
        currentProject &&
        !isScratchProject(currentProject, config?.scratchWorkspaceRoot) && (
          <Button
            size="sm-touch"
            variant="ghost-muted"
            disabled={!query.data}
            onClick={() => {
              setSelected(undefined);
              setView("editor");
            }}
          >
            <PlusIcon />
            <T>New captain</T>
          </Button>
        )}
      <Dialog
        open={view !== null && (selected === undefined || !!current)}
        onOpenChange={(v) => {
          if (!v) close();
        }}
      >
        <DialogPopup>
          {view === "editor" && write ? (
            <CaptainEditor
              environmentId={environmentId}
              projectId={projectId}
              captain={current}
              homeAppearance={editingHome}
              captains={captains}
              activeId={active?.environmentId === environmentId ? active.threadId : undefined}
              onCancel={() => (current && !editingHome ? setView("crew") : close())}
              onSaved={() => {
                refresh();
                close();
              }}
            />
          ) : (
            current &&
            !editingHome && (
              <>
                <DialogHeader>
                  <div className="flex items-center gap-3 pe-10">
                    <CaptainPortrait {...current} size={58} animate />
                    <div className="min-w-0 flex-1">
                      <DialogTitle>
                        <span className="block truncate">{current.name}</span>
                      </DialogTitle>
                      <Status status={currentStatus} />
                    </div>
                    {write && (
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={gt`Edit captain`}
                        onClick={() => setView("editor")}
                      >
                        <PencilIcon />
                      </Button>
                    )}
                  </div>
                </DialogHeader>
                <DialogPanel>
                  <div className="flex flex-wrap items-center gap-1 pb-2">
                    <Button
                      size="sm-touch"
                      variant={view === "crew" ? "secondary" : "ghost"}
                      aria-pressed={view === "crew"}
                      onClick={() => setView("crew")}
                    >
                      <T>Crew</T>
                    </Button>
                    <Button
                      size="sm-touch"
                      variant={view === "activity" ? "secondary" : "ghost"}
                      disabled={!home}
                      aria-pressed={view === "activity"}
                      onClick={() => {
                        refresh();
                        setView("activity");
                      }}
                    >
                      <T>Activity</T>
                    </Button>
                    <div className="flex-1" />
                    <Button
                      size="sm-touch"
                      variant="ghost"
                      disabled={current.status === "unavailable"}
                      onClick={() => open(scopeThreadRef(environmentId, current.threadId))}
                    >
                      <span className="max-[360px]:sr-only">
                        <T>Open thread</T>
                      </span>
                      <ArrowUpRightIcon />
                    </Button>
                  </div>
                  {view === "activity" && home ? (
                    <CaptainActivity key={current.threadId} captain={current} home={home} />
                  ) : (
                    <Crew captain={current} onOpen={open} />
                  )}
                </DialogPanel>
              </>
            )
          )}
        </DialogPopup>
      </Dialog>
    </section>
  );
}

export function CaptainShelf({
  target,
  rows,
  ...props
}: Navigation & { target: HomeTarget; rows: CaptainRows }) {
  const [expanded, setExpanded] = useState(false);
  const { home, host, technical, modern } = target;
  const supported = target.choices
    .filter((e) => e.environmentId === host || home !== null)
    .sort((a, b) => Number(b.environmentId === host) - Number(a.environmentId === host));
  const controls = <HomeControls target={target} />;
  const configs = useAtomValue(environmentServerConfigsAtom);
  const all = useProjects();
  const writable = useEnvironmentsWithScope(target.choices, AuthOrchestrationOperateScope);
  const groups =
    home && target.routing?.coordinators
      ? coordinatorProjects(all, configs, target.routing, writable)
      : [];
  if (!home && target.conflict)
    return (
      <Link className="mx-3 p-2 text-sm" to="/settings/home">
        <T>Review Home conversations</T>
      </Link>
    );
  if (!supported.length && !target.choices.length) return null;
  const showProjects = !!home && (groups.length > 0 || supported.length > 1);
  return (
    <RowsContext value={rows}>
      <div className="mb-1 max-h-[min(51dvh,24rem)] shrink-0 overflow-y-auto">
        {!supported.some((e) => e.environmentId === host) && controls}
        {supported.map((e) => (
          <Roster
            key={JSON.stringify([e.environmentId, home?.environmentId, home?.threadId])}
            {...props}
            home={home}
            expanded={expanded || !showProjects}
            groups={groups}
            environmentId={e.environmentId}
            modern={modern && !!e.serverConfig?.environment.capabilities.captainProjects}
            technical={!!home && e.environmentId === host && target.technicalReady}
            technicalId={technical?.threadId}
            hostLabel={e.label}
            controls={e.environmentId === host ? controls : null}
          />
        ))}
        {showProjects && (
          <Button
            className="mx-2"
            variant="ghost-muted"
            size="sm-touch"
            aria-expanded={expanded}
            onClick={() => {
              setExpanded(!expanded);
              if (!expanded && target.routing) target.refresh();
            }}
          >
            <T>Projects</T>
          </Button>
        )}
        {home && target.routing?.coordinators && groups.length > 0 && (
          <ProjectCaptains
            expanded={expanded}
            groups={groups}
            key={scopedThreadKey(home)}
            {...props}
            target={target}
            home={home}
          />
        )}
      </div>
    </RowsContext>
  );
}

const changeCoordinator = coordinatorCommand(configureCaptains, ensureCaptain);

function CoordinatorRow({
  threadRef,
  onOpen,
  active,
  title,
  label,
  connected,
}: Navigation & { threadRef: ScopedThreadRef; title: string; label: string; connected: boolean }) {
  const thread = useQuietThreadShell(threadRef);
  const readable = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationReadScope);
  const status = connected && readable ? statusFor(thread) : "unavailable";
  const direct = status !== "unavailable";
  useCaptainRow(threadRef, direct);
  return (
    <Button
      variant="ghost"
      size="sm-touch"
      disabled={!direct}
      onClick={() => onOpen(threadRef)}
      aria-current={
        active && scopedThreadKey(active) === scopedThreadKey(threadRef) ? "page" : undefined
      }
    >
      <span className="truncate">{title}</span>
      <span className="truncate text-xs text-muted-foreground">{label}</span>
      {status !== "idle" && <Status status={status} />}
    </Button>
  );
}

function ProjectCaptains({
  home,
  expanded,
  target,
  groups,
  ...props
}: Navigation & {
  home: ScopedThreadRef;
  target: HomeTarget;
  expanded: boolean;
  groups: readonly CoordinatorProject[];
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [recovery, setRecovery] = useState<CoordinatorRecovery | null>(null);
  const run = useAtomCommand(changeCoordinator, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const routing = target.routing;
  if (!routing) return null;
  const change = async (
    project: CoordinatorProject,
    host: ScopedProjectRef,
    enabled: boolean,
    confirmation?: CoordinatorRecovery,
  ) => {
    setRecovery(null);
    if (busy) return;
    setBusy(true);
    setError("");
    const result = await run({
      ...confirmation,
      home,
      project,
      host,
      enabled,
    });
    setBusy(false);
    target.refresh();
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, resolve));
      if (enabled)
        setRecovery(coordinatorRecovery(project, host, squashAtomCommandFailure(result)));
    } else if (result.value) props.onOpen(result.value);
  };
  const label = (host: ScopedProjectRef) =>
    routing.workers.find((w) => w.environmentId === host.environmentId)?.label ??
    host.environmentId;
  return (
    <div className="mx-2">
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {recovery && (
        <Button
          size="sm-touch"
          variant="ghost-muted"
          disabled={busy}
          onClick={() => void change(recovery.project, recovery.host, true, recovery)}
        >
          {recovery.offlineConfirmation ? (
            resolve(msg({ context: "sidebar project grouping mode" })`Keep separate`)
          ) : (
            <T>Replace deleted coordinator</T>
          )}
          <span className="truncate">
            {recovery.project.title} {label(recovery.host)}
          </span>
        </Button>
      )}
      {groups.map((project) => {
        const { route } = project;
        const host = route?.host;
        const connected =
          project.hostPresent &&
          host &&
          target.choices.some((c) => c.environmentId === host.environmentId);
        if (route?.enabled && host && route.threadId) {
          const ref = scopeThreadRef(host.environmentId, route.threadId);
          return (
            <div key={project.key}>
              <CoordinatorRow
                {...props}
                threadRef={ref}
                title={project.title}
                label={label(host)}
                connected={!!connected}
              />
              {expanded && (
                <>
                  <Button
                    variant="ghost-muted"
                    size="sm-touch"
                    disabled={busy}
                    onClick={() => void change(project, host, false)}
                  >
                    <T>Disable coordinator</T>
                  </Button>
                  {connected && <Roster {...props} {...host} groups={groups} home={home} modern />}
                </>
              )}
            </div>
          );
        }
        if (!expanded) return null;
        return (
          <div key={project.key} className="px-2 py-1">
            <div className="truncate text-sm font-medium">{project.title}</div>
            {host && !project.hosts.length && (
              <span className="text-xs">
                {label(host)} <T>Unavailable</T>
              </span>
            )}
            {project.hosts.map((h) => (
              <Button
                key={JSON.stringify(h)}
                variant="ghost-muted"
                size="sm-touch"
                disabled={busy}
                onClick={() => void change(project, h, true)}
              >
                <span className="truncate">{gt`Enable coordinator on ${{ host: label(h) }}`}</span>
              </Button>
            ))}
          </div>
        );
      })}
    </div>
  );
}
