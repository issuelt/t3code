import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CaptainRouting,
  CaptainConfigureInput,
  CoordinatorRoute,
} from "@t3tools/contracts/captainRouting";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  HomeUnavailableError,
  type Captain,
  type CaptainEnsureInput,
  type CaptainEnsureResult,
} from "@t3tools/contracts/home";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { scopedThreadKey } from "../environment/scoped.ts";
import { resolveThreadListRowStatus } from "./threadStatus.ts";
import {
  coordinatorProjectKey,
  coordinatorRepositoryKey,
} from "@t3tools/shared/repositoryProjects";
import { isScratchProject, withoutHomeProjects } from "./projects.ts";
import type { AtomCommand } from "./runtime.ts";

export interface CoordinatorProject {
  key: string;
  title: string;
  members: ScopedProjectRef[];
  hosts: ScopedProjectRef[];
  route: CoordinatorRoute | undefined;
  hostPresent: boolean;
}

export function visibleCaptain(
  captain: Captain,
  projects: readonly EnvironmentProject[],
  config: ServerConfig | undefined,
) {
  if (captain.role !== "coordinator") return true;
  const project = projects.find(
    (p) => p.environmentId === captain.environmentId && p.id === captain.projectId,
  );
  // Legacy hosts can still return pinned Scratch roles. Wait for their project snapshot.
  return project
    ? !isScratchProject(project, config?.scratchWorkspaceRoot)
    : config?.environment.capabilities.sharedCoordinators === true;
}

export type CoordinatorRecovery = {
  project: CoordinatorProject;
  host: ScopedProjectRef;
  deleted?: ThreadId;
  offlineConfirmation?: string;
};

const isHomeUnavailable = Schema.is(HomeUnavailableError);

export function coordinatorRecovery(
  project: CoordinatorProject,
  host: ScopedProjectRef,
  cause: unknown,
): CoordinatorRecovery | null {
  if (!isHomeUnavailable(cause)) return null;
  if (cause.offlineConfirmation && !project.route?.threadId)
    return { project, host, offlineConfirmation: cause.offlineConfirmation };
  if (
    !cause.deletedCoordinator ||
    (project.route?.threadId && cause.deletedCoordinator !== project.route.threadId)
  )
    return null;
  return { project, host, deleted: cause.deletedCoordinator };
}

export function coordinatorProjects(
  projects: readonly EnvironmentProject[],
  configs: ReadonlyMap<EnvironmentId, ServerConfig>,
  routing: CaptainRouting,
  writable: ReadonlySet<EnvironmentId>,
) {
  const workers = new Map(routing.workers.map((w) => [w.environmentId, w]));
  const groups = new Map<string, CoordinatorProject>();
  const active = withoutHomeProjects(projects, configs).filter((p) => {
    const config = configs.get(p.environmentId);
    return (
      workers.has(p.environmentId) &&
      !p.archivedAt &&
      config?.environment.capabilities.sharedCoordinators &&
      !isScratchProject(p, config.scratchWorkspaceRoot)
    );
  });
  // Index both identities before grouping: a clone can appear before the original host.
  const byHost = new Map<string, CoordinatorRoute>();
  const byKey = new Map<string, CoordinatorRoute>();
  for (const route of routing.coordinators ?? []) {
    byKey.set(route.key, route);
    byHost.set(coordinatorProjectKey(route.host), route);
  }
  const rows = active.map((p) => {
    const scoped = coordinatorProjectKey({ environmentId: p.environmentId, projectId: p.id });
    const hosted = byHost.get(scoped);
    const repo = coordinatorRepositoryKey(p);
    if (repo && hosted?.key === scoped && !byKey.has(repo)) byKey.set(repo, hosted);
    return { p, hosted, key: repo ?? scoped };
  });
  for (const { p, hosted, key } of rows) {
    const worker = workers.get(p.environmentId)!;
    const ref = { environmentId: p.environmentId, projectId: p.id };
    const matched = byKey.get(key);
    // A returning folder already owns a chat. A conflicting repository route
    // must neither take over that host nor make it eligible for a third chat.
    const conflict = hosted?.verifiedFolder && matched && matched !== hosted;
    const route = conflict ? hosted : matched;
    const group: CoordinatorProject = groups.get(route?.key ?? key) ?? {
      key: route?.key ?? key,
      title: p.title,
      members: [],
      hosts: [],
      hostPresent: false,
      route,
    };
    group.members.push(ref);
    if (conflict) {
      groups.set(group.key, group);
      continue;
    }
    if (route && hosted === route) group.hostPresent = true;
    if (worker.eligible && worker.online && writable.has(p.environmentId) && hosted === route)
      group.hosts.push(ref);
    groups.set(group.key, group);
  }
  return [...groups.values()].filter((g) => g.route || g.hosts.length);
}

// A .245 install may have pinned one coordinator per clone. Keep those conversations
// reachable without presenting the old profiles as additional active coordinators.
export function partitionCaptains(
  captains: readonly Captain[],
  groups: readonly CoordinatorProject[],
  showUnpinned: (captain: Captain) => boolean = () => false,
) {
  const profiles: Captain[] = [];
  const history: Captain[] = [];
  const elected: Captain[] = [];
  for (const c of captains) {
    const group =
      c.role === "coordinator" &&
      groups.find(
        (g) =>
          g.route?.enabled &&
          g.members.some((m) => m.environmentId === c.environmentId && m.projectId === c.projectId),
      );
    const route = group && group.route;
    if (!route && c.role === "coordinator" && !c.pinned && !showUnpinned(c)) history.push(c);
    else if (!route) profiles.push(c);
    else if (
      group.hostPresent &&
      route.host.environmentId === c.environmentId &&
      route.host.projectId === c.projectId &&
      route.threadId === c.threadId
    )
      elected.push(c);
    else history.push(c);
  }
  return { profiles, history, elected };
}

type Command<I, A, E> = AtomCommand<{ environmentId: EnvironmentId; input: I }, A, E>;

export function coordinatorCommand<E, F>(
  configure: Command<CaptainConfigureInput, CaptainRouting, E>,
  ensure: Command<CaptainEnsureInput, CaptainEnsureResult, F>,
): AtomCommand<
  {
    home: ScopedThreadRef;
    project: CoordinatorProject;
    host: ScopedProjectRef;
    enabled: boolean;
    deleted?: ThreadId;
    offlineConfirmation?: string;
  },
  ScopedThreadRef | null,
  E | F | HomeUnavailableError
> {
  return {
    label: "captain.coordinator",
    run: Effect.fn("Coordinator.change")(function* (
      registry,
      { home, project, host, enabled, deleted, offlineConfirmation },
    ) {
      const save = (coordinator: CoordinatorRoute, replacesThreadId?: ThreadId) =>
        configure.run(registry, {
          environmentId: home.environmentId,
          input: {
            homeThreadId: home.threadId,
            coordinator,
            ...(replacesThreadId ? { replacesThreadId } : {}),
            ...(offlineConfirmation && !coordinator.threadId ? { offlineConfirmation } : {}),
          },
        });
      const previous = project.route;
      if (!enabled) {
        if (previous) yield* save({ ...previous, enabled: false });
        return null;
      }
      const choice = {
        key: project.key,
        host,
        members: project.members,
        ...(previous?.revision ? { revision: previous.revision } : {}),
      };
      if (!previous?.threadId) {
        const reserved = yield* save({ ...choice, enabled: false, threadId: null });
        const route = reserved.coordinators?.find(
          (r) => r.host.environmentId === host.environmentId && r.host.projectId === host.projectId,
        );
        if (!route || route.enabled || route.threadId)
          return yield* new HomeUnavailableError({
            message: "Refresh Home before enabling this coordinator.",
          });
        choice.key = route.key;
      }
      const captain = yield* ensure.run(registry, {
        environmentId: host.environmentId,
        input: {
          role: "coordinator",
          projectId: host.projectId,
          optIn: true,
          ...(deleted
            ? { expectedThreadId: deleted, replaceDeleted: true as const }
            : previous?.threadId
              ? { expectedThreadId: previous.threadId }
              : {}),
        },
      });
      if (
        captain.environmentId !== host.environmentId ||
        captain.projectId !== host.projectId ||
        captain.role !== "coordinator" ||
        captain.status === "unavailable" ||
        (deleted
          ? captain.replacesThreadId !== deleted || captain.threadId === deleted
          : previous?.threadId && previous.threadId !== captain.threadId)
      )
        return yield* new HomeUnavailableError({
          message: "The project coordinator is unavailable.",
        });
      yield* save({ ...choice, enabled: true, threadId: captain.threadId }, deleted);
      return { environmentId: host.environmentId, threadId: captain.threadId };
    }),
  };
}

// Each list owns its registrations. A hidden pane or another window cannot
// suppress a conversation whose shortcut is absent from this list.
export function createCaptainRows() {
  return Atom.make<ReadonlyMap<string, number>>(new Map());
}
export type CaptainRows = ReturnType<typeof createCaptainRows>;

export function mountCaptainRow(
  registry: AtomRegistry.AtomRegistry,
  rows: CaptainRows,
  environmentId: EnvironmentId,
  threadId: ThreadId,
) {
  const key = scopedThreadKey({ environmentId, threadId });
  const adjust = (delta: number) =>
    registry.update(rows, (current) => {
      const next = new Map(current);
      const count = (next.get(key) ?? 0) + delta;
      if (count > 0) next.set(key, count);
      else next.delete(key);
      return next;
    });
  adjust(1);
  return () => adjust(-1);
}

export function withoutCaptainRows<T extends Pick<EnvironmentThreadShell, "environmentId" | "id">>(
  threads: readonly T[],
  rows: ReadonlyMap<string, number>,
  searching: boolean,
) {
  if (searching || !rows.size) return threads;
  const listed = threads.filter(
    (t) => !rows.has(scopedThreadKey({ environmentId: t.environmentId, threadId: t.id })),
  );
  return listed.length === threads.length ? threads : listed;
}

export function captainRowStatus(
  thread: EnvironmentThreadShell | null,
  captain?: Partial<Pick<Captain, "status" | "privateAttention" | "privateDecision">>,
): Captain["status"] | "waiting" | "approval" | "input" | "failed" | "decision" {
  if (captain?.status === "unavailable" || thread?.archivedAt) return "unavailable";
  if (!thread) {
    if (captain?.privateDecision) return "decision";
    return captain?.privateAttention ? "idle" : (captain?.status ?? "idle");
  }
  // On .245 an internal blocker and a decision both set privateAttention.
  // The live shell owns chat requests, only confirmed private decisions alert separately.
  const status = resolveThreadListRowStatus(thread);
  switch (status) {
    case "approval":
    case "input":
    case "failed":
      return status;
    case "limited":
    case "request":
    case "action":
      return "attention";
    case "offline":
    case "connecting":
    case "reconnecting":
      return "unavailable";
  }
  if (captain?.privateDecision) return "decision";
  if (status === "waiting") return "waiting";
  return status === "working" || status === "preparing" || thread.runningSubagentCount
    ? "working"
    : "idle";
}

export function captainNeedsAction(status: ReturnType<typeof captainRowStatus>) {
  return (
    status === "approval" ||
    status === "input" ||
    status === "attention" ||
    status === "failed" ||
    status === "decision"
  );
}
