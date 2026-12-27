import { isTestChangedFile } from "@t3tools/shared/changedFileKind";

/** The parts of an app's parsed diff these filters read; `files` is there when `kind` is "files". */
type ParsedDiff =
  | {
      readonly kind: "files";
      readonly files: ReadonlyArray<{
        readonly path: string;
        readonly additions: number;
        readonly deletions: number;
      }>;
      readonly fileCount: number;
      readonly additions: number;
      readonly deletions: number;
    }
  | { readonly kind: "empty" | "raw" };

function keepFiles<Diff extends ParsedDiff>(parsed: Diff, keep: (path: string) => boolean): Diff {
  if (parsed.kind !== "files") return parsed;
  const files = parsed.files.filter((file) => keep(file.path));
  if (files.length === parsed.files.length) return parsed;
  return {
    ...parsed,
    files,
    fileCount: files.length,
    additions: files.reduce((total, file) => total + file.additions, 0),
    deletions: files.reduce((total, file) => total + file.deletions, 0),
  };
}

export function filterPullRequestTestFiles<Diff extends ParsedDiff>(
  parsed: Diff,
  hideTestFiles: boolean,
  includePath?: string,
): Diff {
  if (!hideTestFiles) return parsed;
  return keepFiles(parsed, (path) => path === includePath || !isTestChangedFile(path));
}

/** Viewed files among `parsed`, and those the filter hides: every one not kept on screen. */
export function viewedFilePaths(
  parsed: ParsedDiff,
  isViewed: (path: string) => boolean,
  isKept: (path: string) => boolean,
) {
  const viewed =
    parsed.kind === "files" ? parsed.files.map((file) => file.path).filter(isViewed) : [];
  return { viewed, hidden: viewed.filter((path) => !isKept(path)) };
}

export function filterPullRequestViewedFiles<Diff extends ParsedDiff>(
  parsed: Diff,
  hiddenPaths: ReadonlySet<string>,
): Diff {
  return keepFiles(parsed, (path) => !hiddenPaths.has(path));
}

/** Patches to load around `index` (or from the top): the next files the review will show. */
export function shownPatchIndices(
  files: ReadonlyArray<{ readonly path: string }>,
  hideTestFiles: boolean,
  index: number | null,
  count = 3,
): ReadonlyArray<number> {
  const isShown = (position: number) => {
    const file = files[position];
    return file !== undefined && !(hideTestFiles && isTestChangedFile(file.path));
  };
  if (index !== null && !isShown(index)) return [index];
  const shown: number[] = [];
  for (let position = index ?? 0; position < files.length && shown.length < count; position += 1) {
    if (isShown(position)) shown.push(position);
  }
  return shown;
}
