import { useAtomValue } from "@effect/atom-react";
import {
  filterPullRequestTestFiles,
  filterPullRequestViewedFiles,
  viewedFilePaths,
} from "@t3tools/client-runtime/pull-request-file-filters";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useCallback, useMemo, useState } from "react";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  commandError,
  filesViewedReadsFamily,
  filesViewedReadsKey,
  formatQueryError,
  pullRequests,
} from "../../state/forge.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  getCachedPullRequestDiffPages,
  retainPullRequestDiffPage,
  withWithheldFiles,
  type PullRequestDiffPage,
} from "../review/pullRequestDiffPages.ts";
import type { ReviewParsedDiff } from "../review/reviewModel.ts";

export type PullRequestParams = DetailRoutes["PullRequest"];

export function pullRequestTarget(params: PullRequestParams) {
  return {
    environmentId: params.environmentId,
    input: {
      projectId: params.projectId,
      repository: params.repository,
      number: params.number,
      ...(params.host ? { host: params.host } : {}),
    },
  };
}

const NO_PAGES: ReadonlyArray<PullRequestDiffPage> = [];
const NO_LOADS = new Map();

/**
 * The pull request's diff, page by page as `loadMore` asks, parsed into review files. Like
 * apps/mobile's usePullRequestDiff without commit diffs or loading withheld files one by one.
 */
export function usePullRequestDiff(params: PullRequestParams) {
  const m = useMessages();
  const locale = useLocale();
  const target = useMemo(() => pullRequestTarget(params), [params]);
  const key = JSON.stringify(target);
  const [state, setState] = useState<{
    readonly key: string;
    readonly cursor: string | null;
    readonly pages: ReadonlyArray<PullRequestDiffPage>;
  }>({ key, cursor: null, pages: NO_PAGES });
  const cursor = state.key === key ? state.cursor : null;
  const pageAtom = pullRequests.diff({
    ...target,
    input: { ...target.input, ...(cursor ? { cursor } : {}) },
  });
  const result = useAtomValue(pageAtom);
  const page = AsyncResult.getOrElse(result, () => null);
  const pages = useMemo(() => {
    const loaded = state.key === key ? state.pages : NO_PAGES;
    return page ? retainPullRequestDiffPage(loaded, cursor, page) : loaded;
  }, [cursor, key, page, state.key, state.pages]);
  if (state.key !== key || state.pages !== pages) setState({ key, cursor, pages });
  const ignoreWhitespace = useAtomValue(preferencesAtom, (p) => p.diffIgnoreWhitespace);
  const parsed = useMemo(() => {
    const diff = getCachedPullRequestDiffPages(pages, key, m, locale, ignoreWhitespace);
    return withWithheldFiles(diff, NO_LOADS, false, key, m, locale, ignoreWhitespace);
  }, [key, pages, m, locale, ignoreWhitespace]);
  const nextCursor = pages.at(-1)?.result.nextCursor ?? null;
  const pending = result.waiting || result._tag === "Initial";
  const error = result._tag === "Failure" ? formatQueryError(result.cause) : null;
  const loadMore = useCallback(() => {
    if (nextCursor === null || nextCursor === cursor || pending || error !== null) return;
    setState({ key, cursor: nextCursor, pages });
  }, [cursor, error, key, nextCursor, pages, pending]);
  /** Resolves once the first page was read again, also when that failed. */
  const refresh = useCallback(async () => {
    setState({ key, cursor: null, pages: NO_PAGES });
    appAtomRegistry.refresh(pullRequests.diff(target));
    // The viewed marks shown beside these files may predate the change being reloaded.
    appAtomRegistry.refresh(pullRequests.filesViewed(target));
    await executeAtomQuery(appAtomRegistry, pullRequests.diff(target), {
      reportFailure: false,
      reportDefect: false,
    });
  }, [key, target]);
  return useMemo(
    () => ({
      parsed,
      /** Each loaded page's raw patch, for code excerpts. */
      pages,
      pending,
      error,
      nextCursor,
      loadMore,
      refresh,
    }),
    [error, loadMore, nextCursor, pages, parsed, pending, refresh],
  );
}

interface ViewedPress {
  readonly viewed: boolean;
  /** Completed reads when the write landed; unset while the write is in flight. */
  readonly readsAtWrite: number | undefined;
}

interface ViewedState {
  readonly key: string;
  readonly presses: ReadonlyMap<string, ViewedPress>;
  readonly error: string | null;
}

/** The host's viewed marks, with this screen's presses shown until the next read has them. */
export function usePullRequestFilesViewed(params: PullRequestParams, pr: PullRequestDetail | null) {
  const target = useMemo(() => pullRequestTarget(params), [params]);
  const supported = Boolean(pr?.capabilities.viewedFiles);
  const allowed = useAtomValue(pullRequests.setFilesViewed.permissionAtom(target.environmentId));
  const result = useAtomValue(pullRequests.filesViewed(target));
  const server = supported ? AsyncResult.getOrElse(result, () => null) : null;
  const key = filesViewedReadsKey(target);
  const reads = useAtomValue(filesViewedReadsFamily(key));
  const [state, setState] = useState<ViewedState>({ key, presses: new Map(), error: null });
  const presses = state.key === key ? state.presses : null;
  const error = state.key === key ? state.error : null;
  const isViewed = useCallback(
    (path: string) => {
      const press = presses?.get(path);
      // A read completed by the time the write lands may predate it; the next one is the host's word.
      if (press && (press.readsAtWrite === undefined || press.readsAtWrite === reads))
        return press.viewed;
      return server?.files.some((file) => file.path === path && file.state === "viewed") ?? false;
    },
    [presses, reads, server],
  );
  const canToggle = supported && allowed && server !== null;
  const toggle = useCallback(
    async (path: string) => {
      if (!canToggle) return;
      const press: ViewedPress = { viewed: !isViewed(path), readsAtWrite: undefined };
      setState((current) => ({
        key,
        presses: new Map(current.key === key ? current.presses : []).set(path, press),
        error: null,
      }));
      const response = await runAtomCommand(
        appAtomRegistry,
        pullRequests.setFilesViewed,
        { ...target, input: { ...target.input, files: [{ path, viewed: press.viewed }] } },
        { reportFailure: false },
      );
      const failure = commandError(response);
      const readsAtWrite = appAtomRegistry.get(filesViewedReadsFamily(key));
      setState((current) => {
        // A newer press on this file owns its state; this reply is for an older one.
        if (current.key !== key || current.presses.get(path) !== press) return current;
        const next = new Map(current.presses);
        if (failure === null) next.set(path, { ...press, readsAtWrite });
        else next.delete(path);
        return { ...current, presses: next, error: failure ?? current.error };
      });
      appAtomRegistry.refresh(pullRequests.filesViewed(target));
    },
    [canToggle, isViewed, key, target],
  );
  const toggledHere = useCallback((path: string) => presses?.has(path) === true, [presses]);
  return useMemo(
    () => ({ supported: supported && allowed, canToggle, isViewed, toggledHere, toggle, error }),
    [allowed, error, canToggle, isViewed, supported, toggle, toggledHere],
  );
}

const PATH_SEPARATOR = "\0";

/** The saved Hide test files and Hide viewed files choices, applied to `parsed`, with their menu. */
export function usePullRequestFileFilter(
  parsed: ReviewParsedDiff,
  viewed: ReturnType<typeof usePullRequestFilesViewed>,
  /** The file that was opened, which always shows. */
  includePath?: string,
) {
  const m = useMessages();
  const hideTests = useAtomValue(preferencesAtom, (p) => p.pullRequestHideTestFiles);
  const wantsViewedHidden = useAtomValue(preferencesAtom, (p) => p.pullRequestHideViewedFiles);
  const hideViewed = viewed.supported && wantsViewedHidden;
  const withoutTests = useMemo(
    () => filterPullRequestTestFiles(parsed, hideTests, includePath),
    [parsed, hideTests, includePath],
  );
  const { hidden } = viewedFilePaths(
    withoutTests,
    (path) => hideViewed && viewed.isViewed(path),
    // A file marked here stays until the screen closes, so marking it never pulls it away.
    (path) => path === includePath || viewed.toggledHere(path),
  );
  // A string key keeps the same diff while the hidden files hold, so native rows are not rebuilt.
  const hiddenKey = hidden.join(PATH_SEPARATOR);
  const shown = useMemo(
    () =>
      hiddenKey
        ? filterPullRequestViewedFiles(withoutTests, new Set(hiddenKey.split(PATH_SEPARATOR)))
        : withoutTests,
    [withoutTests, hiddenKey],
  );
  const group = m(msg("Files"));
  const testsHidden = withoutTests !== parsed;
  /** What the list says instead of files when the filters hide every loaded one. */
  const emptyList = (hasMore: boolean) => {
    if (shown.kind !== "files" || shown.files.length > 0) return null;
    if (hidden.length > 0) {
      return {
        title: hasMore ? m(msg("No unviewed files loaded yet")) : m(msg("All files are hidden")),
        detail: m(msg("Viewed files are hidden from this review.")),
        actionLabel: m(msg("Show viewed files")),
        filter: "hide-viewed",
      };
    }
    if (!testsHidden) return null;
    return {
      title: hasMore ? m(msg("No non-test files loaded yet")) : m(msg("Only test files changed")),
      detail: m(msg("Test files are hidden from this review.")),
      actionLabel: m(msg("Show test files")),
      filter: "hide-tests",
    };
  };
  return {
    emptyList,
    hiddenViewedCount: hidden.length,
    parsed: shown,
    hideTests,
    items: [
      { id: "hide-tests", title: m(msg("Hide test files")), group, on: hideTests },
      ...(viewed.supported
        ? [{ id: "hide-viewed", title: m(msg("Hide viewed files")), group, on: hideViewed }]
        : []),
    ],
    select: (id: string) => {
      if (id === "hide-tests") void savePreferences({ pullRequestHideTestFiles: !hideTests });
      if (id === "hide-viewed") void savePreferences({ pullRequestHideViewedFiles: !hideViewed });
    },
  };
}
