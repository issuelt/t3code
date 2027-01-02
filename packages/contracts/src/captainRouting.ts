import * as Schema from "effect/Schema";
import { ScopedProjectRef } from "./environment.ts";
import { EnvironmentId, ThreadId, RunId, MessageId, NonNegativeInt } from "./baseSchemas.ts";

export const CaptainWorkerMode = Schema.Literals(["preferred", "enabled", "paused"]);
export type CaptainWorkerMode = typeof CaptainWorkerMode.Type;

const WorkerSetting = Schema.Struct({
  environmentId: EnvironmentId,
  mode: CaptainWorkerMode,
});

export const CaptainWorker = Schema.Struct({
  ...WorkerSetting.fields,
  label: Schema.String,
  online: Schema.Boolean,
  eligible: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
});
export type CaptainWorker = typeof CaptainWorker.Type;

const ProjectChoice = Schema.Struct({
  key: Schema.NonEmptyString,
  host: ScopedProjectRef,
  members: Schema.Array(ScopedProjectRef),
});
export const CoordinatorRoute = Schema.Struct({
  ...ProjectChoice.fields,
  revision: Schema.optionalKey(NonNegativeInt),
  verifiedFolder: Schema.optionalKey(Schema.Boolean),
  threadId: Schema.NullOr(ThreadId),
  enabled: Schema.Boolean,
});
export type CoordinatorRoute = typeof CoordinatorRoute.Type;

export const CaptainRouting = Schema.Struct({
  coordinationOnly: Schema.Boolean,
  workers: Schema.Array(CaptainWorker),
  coordinators: Schema.optionalKey(Schema.Array(CoordinatorRoute)),
});
export type CaptainRouting = typeof CaptainRouting.Type;

export const CaptainConfigureInput = Schema.Union([
  Schema.Struct({
    coordinator: CoordinatorRoute,
    homeThreadId: ThreadId,
    replacesThreadId: Schema.optionalKey(ThreadId),
    offlineConfirmation: Schema.optionalKey(Schema.NonEmptyString),
  }),
  Schema.Struct({
    coordinationOnly: Schema.Boolean,
    workers: Schema.Array(WorkerSetting),
  }),
]);
export type CaptainConfigureInput = typeof CaptainConfigureInput.Type;

export const CaptainReceiptsInput = Schema.Struct({
  homeThreadId: ThreadId,
  importedMessageIds: Schema.optionalKey(Schema.Array(MessageId).check(Schema.isMaxLength(100))),
  runIds: Schema.Array(RunId).check(Schema.isMaxLength(100)),
});
export type CaptainReceiptsInput = typeof CaptainReceiptsInput.Type;

export const CaptainReceipt = Schema.Struct({
  runId: RunId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  name: Schema.String,
  deliveryRunId: RunId,
});
export type CaptainReceipt = typeof CaptainReceipt.Type;

export const ImportedCaptainReceipt = Schema.Struct({
  messageId: MessageId,
  homeEnvironmentId: EnvironmentId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  name: Schema.String,
  deliveryRunId: RunId,
});
export type ImportedCaptainReceipt = typeof ImportedCaptainReceipt.Type;
export const CaptainReceiptsResult = Schema.Struct({
  items: Schema.Array(CaptainReceipt),
  imported: Schema.optionalKey(Schema.Array(ImportedCaptainReceipt)),
});
export type CaptainReceiptsResult = typeof CaptainReceiptsResult.Type;
