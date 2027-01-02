import { withoutHomeProjects } from "@t3tools/client-runtime/state/projects";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  filterSearchableThreads,
  threadSearchSubject,
} from "@t3tools/client-runtime/state/thread-search";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { projectSearchPathTerm, threadRecentUse } from "@t3tools/shared/paletteSearch";
import { msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import type { CommandPaletteItem } from "./commandPaletteItems";

/**
 * The palette's project and thread rows, with projects kept in the order given (the sidebar's).
 * New-thread rows leave out Home's folder; thread rows keep every project's name, so older Home
 * threads still show and match it.
 */
export function commandPaletteEntityItems(input: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly serverConfigs: ReadonlyMap<
    EnvironmentId,
    { readonly homeWorkspaceRoot?: string | undefined }
  >;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly activeThread: EnvironmentThreadShell | null;
  readonly environmentLabel: (environmentId: EnvironmentId) => string;
  /** Thread rows match environment names when there are several environments. */
  readonly searchEnvironments: boolean;
  readonly resolve: MessageResolver;
  readonly openDraft: (project: EnvironmentProject) => void;
  readonly openThread: (thread: EnvironmentThreadShell) => void;
}) {
  const newThreadProjects = withoutHomeProjects(input.projects, input.serverConfigs);
  const newThreadProjectByKey = new Map(
    newThreadProjects.map((project) => [
      scopedProjectKey(project.environmentId, project.id),
      project,
    ]),
  );
  const projectByKey = new Map(
    input.projects.map((project) => [scopedProjectKey(project.environmentId, project.id), project]),
  );
  const { activeThread } = input;
  const activeProject = activeThread
    ? (newThreadProjectByKey.get(
        scopedProjectKey(activeThread.environmentId, activeThread.projectId),
      ) ?? null)
    : null;
  const projectItems: CommandPaletteItem[] = newThreadProjects
    .filter((project) => project.archivedAt == null)
    .map((project) => {
      const pathTerm = projectSearchPathTerm(project.workspaceRoot);
      return {
        key: `project:${scopedProjectKey(project.environmentId, project.id)}`,
        kind: "project",
        offline: project.offline,
        project,
        title: project.title,
        detail: input.resolve(
          msg`New thread · ${{ environment: input.environmentLabel(project.environmentId) }}`,
        ),
        searchTerms: [...(pathTerm ? [pathTerm] : []), "new thread", "project"],
        run: () => input.openDraft(project),
      };
    });
  const threadItems: CommandPaletteItem[] = filterSearchableThreads(input.threads).map((thread) => {
    const project = projectByKey.get(scopedProjectKey(thread.environmentId, thread.projectId));
    const environment = input.environmentLabel(thread.environmentId);
    return {
      key: scopedThreadKey(thread.environmentId, thread.id),
      kind: "thread",
      title: thread.title || input.resolve(msg("Untitled thread")),
      // First-strong isolates keep right-to-left names from reordering across the dot.
      detail: [project?.title, environment]
        .filter(Boolean)
        .map((label) => `\u2068${label}\u2069`)
        .join(" · "),
      searchTerms: [],
      threadSearch: threadSearchSubject(
        thread,
        project?.isScratch ? null : project?.title,
        input.searchEnvironments ? environment : null,
      ),
      // Last among threads: picking the thread already open does nothing.
      ...(thread.environmentId === activeThread?.environmentId && thread.id === activeThread.id
        ? { secondary: true }
        : {}),
      run: () => input.openThread(thread),
    };
  });
  // Recent means used recently: written in or opened, whichever is later.
  threadItems.sort(
    (left, right) =>
      (right.threadSearch ? threadRecentUse(right.threadSearch) : 0) -
      (left.threadSearch ? threadRecentUse(left.threadSearch) : 0),
  );
  return { activeProject, projectItems, threadItems };
}
