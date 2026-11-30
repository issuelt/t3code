import * as Schema from "effect/Schema";

import { ProjectId } from "./baseSchemas.ts";

/** Whether work moving to another environment brings its working directory's files. */
export const WorkFilesMode = Schema.Literals(["transfer", "skip"]);
export type WorkFilesMode = typeof WorkFilesMode.Type;

export class WorkFilesTransferError extends Schema.TaggedError<WorkFilesTransferError>()(
  "WorkFilesTransferError",
  { message: Schema.String },
) {}

/** Asks a linked environment for a one-time upload to its project's checkout. */
export const WorkFilesReceiveInput = Schema.Struct({
  projectId: ProjectId,
  /** The source checkout's HEAD; null outside git, "" before the first commit. */
  head: Schema.NullOr(Schema.String),
  deletions: Schema.Array(Schema.String).check(Schema.isMaxLength(5_000)),
  /** The `t3_thread_launch` key these files go before; a retry after that launch gets `launched`. */
  clientRequestId: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
});
export type WorkFilesReceiveInput = typeof WorkFilesReceiveInput.Type;

export const WorkFilesReceiveResult = Schema.Union([
  Schema.Struct({
    /** POST the gzip tar here, on the same origin, with the link's bearer token. */
    relativeUrl: Schema.String,
    expiresAt: Schema.Number,
  }),
  /** The launch `clientRequestId` names already ran here, so its files went before it. */
  Schema.Struct({ launched: Schema.Literal(true) }),
]);
export type WorkFilesReceiveResult = typeof WorkFilesReceiveResult.Type;

export const WorkFilesApplied = Schema.Struct({ files: Schema.Int, deletions: Schema.Int });
export type WorkFilesApplied = typeof WorkFilesApplied.Type;
