import type { CommandId } from "@t3tools/contracts/baseSchemas";
import { type ProjectMutation, ProjectMutationError } from "@t3tools/contracts/project";
import * as Effect from "effect/Effect";

import type { ServerRuntimeStartupError } from "../serverRuntimeStartup.ts";
import type { ProjectCloneTracker } from "./ProjectCloneTracker.ts";
import type { ProjectService, ProjectServiceError } from "./ProjectService.ts";

/** The client-facing error for a failed mutation. Only domain rejections expose their detail. */
export function toProjectMutationError(
  commandId: CommandId,
  cause: ProjectServiceError | ServerRuntimeStartupError,
): ProjectMutationError {
  switch (cause._tag) {
    case "ProjectConflictError":
      return new ProjectMutationError({
        commandId,
        message: `${cause.workspaceRoot} is already added as a project.`,
        conflictingProjectId: cause.conflictingProjectId,
        cause,
      });
    case "ProjectNotFoundError":
      return new ProjectMutationError({ commandId, message: "The project was not found.", cause });
    case "ProjectNotEmptyError":
    case "ProjectInvalidError":
      return new ProjectMutationError({ commandId, message: cause.message, cause });
    case "ProjectOperationError":
    case "ServerRuntimeStartupError":
      return new ProjectMutationError({ commandId, message: "Failed to mutate project.", cause });
  }
}

type ProjectMutations = Pick<ProjectService["Service"], "create" | "delete" | "update">;

export const projectMutationOperation = Effect.fn("projectMutationOperation")(function* (
  projects: ProjectMutations,
  mutation: ProjectMutation,
) {
  switch (mutation.type) {
    case "project.create":
      return yield* projects.create({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        title: mutation.title,
        workspaceRoot: mutation.workspaceRoot,
        ...(mutation.createWorkspaceRootIfMissing === undefined
          ? {}
          : { createWorkspaceRootIfMissing: mutation.createWorkspaceRootIfMissing }),
        ...(mutation.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: mutation.defaultModelSelection }),
        ...(mutation.scripts === undefined ? {} : { scripts: mutation.scripts }),
        ...(mutation.trackedFolders === undefined
          ? {}
          : { trackedFolders: mutation.trackedFolders }),
      });

    case "project.update":
      return yield* projects.update({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        ...(mutation.title === undefined ? {} : { title: mutation.title }),
        ...(mutation.workspaceRoot === undefined ? {} : { workspaceRoot: mutation.workspaceRoot }),
        ...(mutation.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: mutation.defaultModelSelection }),
        ...(mutation.autoPull === undefined ? {} : { autoPull: mutation.autoPull }),
        ...(mutation.projectIcon === undefined ? {} : { projectIcon: mutation.projectIcon }),
        ...(mutation.faviconPath === undefined ? {} : { faviconPath: mutation.faviconPath }),
        ...(mutation.defaultThreadEnvMode === undefined
          ? {}
          : { defaultThreadEnvMode: mutation.defaultThreadEnvMode }),
        ...(mutation.scripts === undefined ? {} : { scripts: mutation.scripts }),
        ...(mutation.trackedFolders === undefined
          ? {}
          : { trackedFolders: mutation.trackedFolders }),
        ...(mutation.trackFolders === undefined ? {} : { trackFolders: mutation.trackFolders }),
        ...(mutation.untrackFolders === undefined
          ? {}
          : { untrackFolders: mutation.untrackFolders }),
        ...(mutation.pinned === undefined ? {} : { pinned: mutation.pinned }),
        ...(mutation.archived === undefined ? {} : { archived: mutation.archived }),
      });

    case "project.delete":
      return yield* projects.delete({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        ...(mutation.force === undefined ? {} : { force: mutation.force }),
        ...(mutation.expectedThreadIds === undefined
          ? {}
          : { expectedThreadIds: mutation.expectedThreadIds }),
        ...(mutation.snapshotSequence === undefined
          ? {}
          : { snapshotSequence: mutation.snapshotSequence }),
      });
  }
});

// A disconnect after deletion commits must not leave the in-memory clone record behind.
export const mutateProjectWithClone = Effect.fn("mutateProjectWithClone")(function* (
  projects: ProjectMutations,
  clones: Pick<ProjectCloneTracker["Service"], "discard">,
  mutation: ProjectMutation,
) {
  if (mutation.type !== "project.delete")
    return yield* projectMutationOperation(projects, mutation);
  return yield* projectMutationOperation(projects, mutation).pipe(
    Effect.tap(() => clones.discard(mutation.projectId)),
    Effect.uninterruptible,
  );
});
