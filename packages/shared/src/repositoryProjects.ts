import { normalizeProjectPathForComparison, isWindowsAbsolutePath, isUncPath } from "./path.ts";
import {
  type RepositoryIdentity,
  type ScopedProjectRef,
  repositoryGroupingKeyOf,
} from "@t3tools/contracts/environment";

type Repository = Pick<RepositoryIdentity, "canonicalKey" | "origin">;

/** Prefer the same fork, then a shared upstream. Active projects win over archived clones. */
export function projectsWithRepository<
  TProject extends {
    readonly repositoryIdentity?: Repository | null | undefined;
    readonly archivedAt?: string | null | undefined;
  },
>(projects: ReadonlyArray<TProject>, source: Repository): ReadonlyArray<TProject> {
  const group = repositoryGroupingKeyOf(source);
  const sameGroup = ({ repositoryIdentity }: TProject) =>
    repositoryIdentity != null && repositoryGroupingKeyOf(repositoryIdentity) === group;
  const matches = projects.filter(
    (project) =>
      sameGroup(project) || project.repositoryIdentity?.canonicalKey === source.canonicalKey,
  );
  const active = matches.filter((project) => project.archivedAt == null);
  const candidates = active.length > 0 ? active : matches;
  const grouped = candidates.filter(sameGroup);
  return grouped.length > 0 ? grouped : candidates;
}

type RepositoryProject = {
  readonly workspaceRoot: string;
  readonly repositoryIdentity?:
    | Pick<RepositoryIdentity, "canonicalKey" | "origin" | "rootPath">
    | null
    | undefined;
};

export function deriveRepositoryRelativeProjectPath(project: RepositoryProject): string | null {
  const rootPath = project.repositoryIdentity?.rootPath?.trim();
  if (!rootPath) {
    return null;
  }

  const normalizedProjectPath = normalizeProjectPathForComparison(project.workspaceRoot);
  // Git for Windows reports UNC roots as `//server/share`; fold that to the backslash form only
  // for a UNC project path, so POSIX `//` roots and incomplete `//host` roots stay as-is.
  const normalizedRootPath = normalizeProjectPathForComparison(
    isUncPath(normalizedProjectPath) && /^\/\/[^/\\]+\/[^/\\]+/.test(rootPath)
      ? `\\\\${rootPath.slice(2)}`
      : rootPath,
  );
  if (normalizedProjectPath.length === 0 || normalizedRootPath.length === 0) {
    return null;
  }

  if (normalizedProjectPath === normalizedRootPath) {
    return "";
  }

  const separator = isWindowsAbsolutePath(normalizedRootPath) ? "\\" : "/";
  // A volume root such as `/` or `d:\` already ends with its separator.
  const rootPrefix = normalizedRootPath.endsWith(separator)
    ? normalizedRootPath
    : `${normalizedRootPath}${separator}`;
  if (!normalizedProjectPath.startsWith(rootPrefix)) {
    return null;
  }

  const relativePath = normalizedProjectPath.slice(rootPrefix.length);
  return separator === "\\" ? relativePath.replaceAll("\\", "/") : relativePath;
}

export function coordinatorRepositoryKey(project: RepositoryProject): string | undefined {
  const path = deriveRepositoryRelativeProjectPath(project);
  return project.repositoryIdentity && path !== null
    ? JSON.stringify(["repo", repositoryGroupingKeyOf(project.repositoryIdentity), path])
    : undefined;
}

export function coordinatorProjectKey(ref: ScopedProjectRef): string {
  return JSON.stringify(["project", ref.environmentId, ref.projectId]);
}
