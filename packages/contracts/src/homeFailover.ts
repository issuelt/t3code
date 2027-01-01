import * as Schema from "effect/Schema";
import {
  AuthSessionId,
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { CaptainWorkerMode, CoordinatorRoute } from "./captainRouting.ts";
import { HomeSettings } from "./homeSettings.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestratorMcpImportedSender } from "./orchestratorMcp.ts";

export const HomeFailoverConfigureInput = Schema.Union([
  Schema.Struct({ role: Schema.Literal("off") }),
  Schema.Struct({
    role: Schema.Literal("offer"),
    backupEnvironmentId: EnvironmentId,
    homeThreadId: ThreadId,
  }),
  Schema.Struct({
    role: Schema.Literal("primary"),
    backupEnvironmentId: EnvironmentId,
    homeThreadId: ThreadId,
  }),
  Schema.Struct({
    role: Schema.Literal("backup"),
    primaryEnvironmentId: EnvironmentId,
    sessionId: AuthSessionId,
    homeThreadId: ThreadId,
    modelSelection: ModelSelection,
  }),
]);
export type HomeFailoverConfigureInput = typeof HomeFailoverConfigureInput.Type;

export const HomeFailoverStatus = Schema.Struct({
  canDisable: Schema.Boolean,
  offers: Schema.Array(
    Schema.Struct({
      sessionId: AuthSessionId,
      label: Schema.String,
      primaryEnvironmentId: EnvironmentId,
      homeThreadId: ThreadId,
    }),
  ),
  role: Schema.Literals(["off", "primary", "backup"]),
  state: Schema.Literals(["off", "waiting", "active", "standby", "paused", "promoted", "retired"]),
  peerEnvironmentId: Schema.optionalKey(EnvironmentId),
  homeThreadId: Schema.optionalKey(ThreadId),
  reason: Schema.optionalKey(Schema.String),
  revision: NonNegativeInt,
});
export type HomeFailoverStatus = typeof HomeFailoverStatus.Type;

// Only conversation text and coordination records cross the link. Each server owns its
// provider, auth, files, sessions, tool outputs and runtime request handles.
export const HomeReplica = Schema.Struct({
  home: HomeSettings,
  appearance: Schema.NullOr(
    Schema.Struct({
      name: Schema.String,
      job: Schema.String,
      shape: Schema.String,
      color: Schema.String,
      face: Schema.String,
    }),
  ),
  messages: Schema.Array(
    Schema.Struct({
      role: Schema.Literals(["user", "assistant"]),
      createdAt: IsoDateTime,
      text: Schema.String,
      sender: Schema.optionalKey(OrchestratorMcpImportedSender),
    }),
  ),
  activity: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      payload_json: Schema.String,
      recorded_at: Schema.String,
      command_id: Schema.NullOr(Schema.String),
    }),
  ),
  coordination: Schema.Array(
    Schema.Struct({
      request_message_id: Schema.String,
      responder_environment_id: EnvironmentId,
      responder_thread_id: ThreadId,
      origin_run_id: Schema.NullOr(Schema.String),
      owner: Schema.Literals(["job", "coordination"]),
      awaited: NonNegativeInt,
    }),
  ),
  deliveries: Schema.Array(Schema.Struct({ id: Schema.String, command_id: Schema.String })),
  requests: Schema.Array(
    Schema.Struct({
      request_message_id: Schema.String,
      environment_id: EnvironmentId,
      thread_id: ThreadId,
      run_id: Schema.String,
      terminal_run_id: Schema.NullOr(Schema.String),
      wait_refused: NonNegativeInt,
      answered: NonNegativeInt,
    }),
  ),
  coordinators: Schema.optionalKey(Schema.Array(CoordinatorRoute)),
  workers: Schema.Array(
    Schema.Struct({
      worker_id: EnvironmentId,
      mode: CaptainWorkerMode,
      coordination_only: NonNegativeInt,
    }),
  ),
  routes: Schema.Array(
    Schema.Struct({
      home_run_id: Schema.NullOr(Schema.String),
      messageIndex: Schema.optionalKey(NonNegativeInt),
      origin_home_id: Schema.optionalKey(EnvironmentId),
      delivery_thread_id: Schema.NullOr(ThreadId),
      delivery_name: Schema.NullOr(Schema.String),
      delivery_run_id: Schema.NullOr(Schema.String),
      request_id: Schema.String,
      role: Schema.String,
      project_id: Schema.NullOr(Schema.String),
      worker_id: EnvironmentId,
    }),
  ),
});
export type HomeReplica = typeof HomeReplica.Type;

export const HomeExchange = Schema.Struct({
  primaryEnvironmentId: EnvironmentId,
  backupEnvironmentId: EnvironmentId,
  homeThreadId: ThreadId,
  pairing: TrimmedNonEmptyString,
  revision: NonNegativeInt,
  action: Schema.Literals(["offer", "check", "seed", "sync", "begin", "finish", "release"]),
  receipts: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  operation: Schema.optionalKey(TrimmedNonEmptyString),
  key: Schema.optionalKey(TrimmedNonEmptyString),
  replica: Schema.optionalKey(HomeReplica),
});
export type HomeExchange = typeof HomeExchange.Type;
export const HomeExchangeResult = Schema.Struct({
  state: Schema.Literals(["ready", "accepted", "retired", "duplicate", "released", "conflict"]),
  revision: NonNegativeInt,
  acceptsReceipts: Schema.optionalKey(Schema.Boolean),
  expiresAt: Schema.optionalKey(IsoDateTime),
});
export type HomeExchangeResult = typeof HomeExchangeResult.Type;
