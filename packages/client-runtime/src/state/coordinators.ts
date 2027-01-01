import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
} from "@t3tools/contracts/home";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import type { EnvironmentProject } from "./models.ts";
import { deriveRepositoryRelativeProjectPath } from "./projectGrouping.ts";
import { isScratchProject, withoutHomeProjects } from "./projects.ts";
import type { AtomCommand } from "./runtime.ts";

export interface CoordinatorProject {
  key: string;
  title: string;
  members: ScopedProjectRef[];
  hosts: ScopedProjectRef[];
  route: CoordinatorRoute | undefined;
}

export function coordinatorProjects(
  projects: readonly EnvironmentProject[],
  configs: ReadonlyMap<EnvironmentId, ServerConfig>,
  routing: CaptainRouting,
  writable: ReadonlySet<EnvironmentId>,
) {
  const workers = new Map(routing.workers.map((w) => [w.environmentId, w]));
  const groups = new Map<string, CoordinatorProject>();
  for (const p of withoutHomeProjects(projects, configs)) {
    const config = configs.get(p.environmentId);
    const worker = workers.get(p.environmentId);
    if (
      !worker ||
      p.archivedAt ||
      !config?.environment.capabilities.sharedCoordinators ||
      isScratchProject(p, config.scratchWorkspaceRoot)
    )
      continue;
    const ref = { environmentId: p.environmentId, projectId: p.id };
    const path = deriveRepositoryRelativeProjectPath(p);
    const key =
      p.repositoryIdentity && path !== null
        ? JSON.stringify(["repo", p.repositoryIdentity.canonicalKey, path])
        : JSON.stringify(["project", p.environmentId, p.id]);
    const route = routing.coordinators?.find(
      (r) =>
        r.key === key ||
        r.members.some((m) => m.environmentId === p.environmentId && m.projectId === p.id),
    );
    const group: CoordinatorProject = groups.get(route?.key ?? key) ?? {
      key: route?.key ?? key,
      title: p.title,
      members: [],
      hosts: [],
      route,
    };
    group.members.push(ref);
    if (
      worker.eligible &&
      worker.online &&
      writable.has(p.environmentId) &&
      (!route || (route.host.environmentId === p.environmentId && route.host.projectId === p.id))
    )
      group.hosts.push(ref);
    groups.set(group.key, group);
  }
  return [...groups.values()].filter((g) => g.route || g.hosts.length);
}

type Command<I, A, E> = AtomCommand<{ environmentId: EnvironmentId; input: I }, A, E>;

export function coordinatorCommand<E, F>(
  configure: Command<CaptainConfigureInput, CaptainRouting, E>,
  ensure: Command<CaptainEnsureInput, Captain, F>,
): AtomCommand<
  { home: ScopedThreadRef; project: CoordinatorProject; host: ScopedProjectRef; enabled: boolean },
  ScopedThreadRef | null,
  E | F | HomeUnavailableError
> {
  return {
    label: "captain.coordinator",
    run: Effect.fn("Coordinator.change")(function* (registry, { home, project, host, enabled }) {
      const save = (coordinator: CoordinatorRoute) =>
        configure.run(registry, {
          environmentId: home.environmentId,
          input: { homeThreadId: home.threadId, coordinator },
        });
      const previous = project.route;
      if (!enabled) {
        if (previous) yield* save({ ...previous, enabled: false });
        return null;
      }
      const choice = { key: project.key, host, members: project.members };
      if (!previous?.threadId) yield* save({ ...choice, enabled: false, threadId: null });
      const captain = yield* ensure.run(registry, {
        environmentId: host.environmentId,
        input: {
          role: "coordinator",
          projectId: host.projectId,
          optIn: true,
          ...(previous?.threadId ? { expectedThreadId: previous.threadId } : {}),
        },
      });
      if (
        captain.environmentId !== host.environmentId ||
        captain.projectId !== host.projectId ||
        captain.role !== "coordinator" ||
        captain.status === "unavailable" ||
        (previous?.threadId && previous.threadId !== captain.threadId)
      )
        return yield* new HomeUnavailableError({
          message: "The project coordinator is unavailable.",
        });
      yield* save({ ...choice, enabled: true, threadId: captain.threadId });
      return { environmentId: host.environmentId, threadId: captain.threadId };
    }),
  };
}
