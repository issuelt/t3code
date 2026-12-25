import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  insertLead,
  filterSearchableThreads,
  threadSearchSubject,
} from "@t3tools/client-runtime/state/thread-search";
import {
  foldSearchQuery,
  isMessagePhraseMatch,
  isWholeNameMatch,
  PALETTE_SECONDARY_LIMIT,
  PALETTE_THREAD_LIMIT,
  rankSearchGroups,
  scoreSearchTerms,
  scoreThreadSearch,
  type SearchMatchHint,
  type SearchRange,
  type SearchTermsMatch,
  type ThreadSearchSubject,
  projectSearchPathTerm,
  threadRecentUse,
} from "@t3tools/shared/paletteSearch";
import { withoutHomeProjects } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";
import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";

export interface CommandPaletteItem {
  readonly key: string;
  readonly kind: "action" | "project" | "thread";
  readonly project?: EnvironmentProject;
  readonly title: string;
  readonly detail?: string;
  readonly searchTerms: ReadonlyArray<string>;
  /** Thread rows rank by match quality and use instead of by `searchTerms`. */
  readonly threadSearch?: ThreadSearchSubject;
  /** Listed last in its group, as the thread already open. */
  readonly secondary?: boolean;
  readonly run: () => void;
}

export interface CommandPaletteResult extends CommandPaletteItem {
  /** Listed because its messages match; the row shows the message snippet. */
  readonly fromMessages?: boolean;
  /** The message match listed among the threads, so it takes no "In messages" heading. */
  readonly leads?: boolean;
  /** Matched only by its project or environment name; the leading message match goes above it. */
  readonly contextOnly?: boolean;
  /** Title ranges the query matched, for highlighting. */
  readonly titleRanges?: ReadonlyArray<SearchRange>;
  /** Shown in place of the detail when the match is not in the title. */
  readonly matchHint?: SearchMatchHint;
}

/**
 * Whole names and exact message phrases precede weaker matches, as in the web palette.
 */
export function filterCommandPaletteItems(
  items: ReadonlyArray<CommandPaletteItem>,
  query: string,
  messageMatchKeys: ReadonlyArray<string>,
  now = Date.now(),
  currentMessageMatches?: ReadonlyMap<string, { readonly quality?: number | undefined }>,
  /** The key of the message match that leads; see `leadFor`. */
  leadKey: string | null = null,
): CommandPaletteResult[] {
  const actionsOnly = query.startsWith(">");
  const normalizedQuery = foldSearchQuery(actionsOnly ? query.slice(1) : query);
  const candidates = actionsOnly ? items.filter((item) => item.kind === "action") : items;
  if (!normalizedQuery) return candidates.filter((item) => item.kind !== "project");

  // On equal match classes, groups keep this order, as on web.
  const kinds = ["action", "thread", "project"] as const;
  const groups = rankSearchGroups(
    kinds.map((kind) => ({ group: kind, items: candidates.filter((item) => item.kind === kind) })),
    (
      item,
      options,
    ):
      | (SearchTermsMatch & {
          explain?: () => SearchMatchHint | undefined;
          contextOnly?: boolean;
        })
      | null => {
      const match = item.threadSearch
        ? scoreThreadSearch(normalizedQuery, item.threadSearch, now, options)
        : scoreSearchTerms(normalizedQuery, [item.title, ...item.searchTerms], options);
      // The open thread, listed last, does not decide where its group sits.
      return match && item.secondary ? { ...match, groupQuality: 0 } : match;
    },
  );
  const threadsMatch = groups.some(({ group }) => group === "thread");
  const phraseKeys = new Set(
    currentMessageMatches
      ? messageMatchKeys.filter((key) =>
          isMessagePhraseMatch(currentMessageMatches.get(key)?.quality),
        )
      : [],
  );
  const wholeNames: CommandPaletteResult[] = [];
  const ranked: CommandPaletteResult[] = [];
  for (const { group, ranked: entries } of groups) {
    const limit =
      group === "thread"
        ? PALETTE_THREAD_LIMIT
        : threadsMatch && !actionsOnly
          ? PALETTE_SECONDARY_LIMIT
          : entries.length;
    let remaining = limit;
    for (const { item, match } of [...entries].sort(
      (left, right) => Number(left.item.secondary ?? false) - Number(right.item.secondary ?? false),
    )) {
      if (remaining === 0) break;
      const wholeName = !item.secondary && phraseKeys.size > 0 && isWholeNameMatch(match.quality);
      if (!wholeName && phraseKeys.has(item.key)) continue;
      const matchHint = match.explain?.();
      const result = {
        ...item,
        titleRanges: match.ranges,
        ...(matchHint ? { matchHint } : {}),
        ...(match.contextOnly ? { contextOnly: true } : {}),
      };
      (wholeName ? wholeNames : ranked).push(result);
      remaining -= 1;
    }
  }
  if (actionsOnly || messageMatchKeys.length === 0) return ranked;

  const listed = new Set([...wholeNames, ...ranked].map((item) => item.key));
  const threadByKey = new Map(
    items.filter((item) => item.kind === "thread").map((item) => [item.key, item]),
  );
  // `messageMatchKeys` arrive cut to what the palette shows; see `nextShownOrder`.
  const phrases: CommandPaletteResult[] = [];
  const fromMessages: CommandPaletteResult[] = [];
  for (const key of messageMatchKeys) {
    const item = threadByKey.get(key);
    if (item && !listed.has(key)) {
      (phraseKeys.has(key) ? phrases : fromMessages).push({ ...item, fromMessages: true });
    }
  }
  const lead = ranked.some((item) => item.contextOnly)
    ? fromMessages.find((item) => item.key === leadKey)
    : undefined;
  if (lead === undefined) return [...wholeNames, ...phrases, ...ranked, ...fromMessages];
  return [
    ...wholeNames,
    ...phrases,
    ...insertLead(ranked, { ...lead, leads: true }, (item) => item.contextOnly === true),
    ...fromMessages.filter((item) => item !== lead),
  ];
}

export function nextPaletteIndex(index: number, direction: -1 | 1, count: number) {
  return count === 0 ? 0 : (index + direction + count) % count;
}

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
