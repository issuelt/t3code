/// <reference types="node" />
// oxlint-disable effecttsgo/global-date -- CI fixture script outside the Effect runtime.
// Made-up data for the fork features emulator_test.py's nitro_fork_feature_checks looks at: a
// queued agent message, a thread waiting on a provider limit, and a second linked environment.
// The server is running but has not seen these threads, so the rows go straight into the V2
// projection the restart after seeding reads.
import type * as NodeSqlite from "node:sqlite";

export const QUEUED_THREAD_TITLE = "Polish the fixture release notes";
export const LIMITED_THREAD_TITLE = "Retry the fixture nightly upload";
export const LINKED_ENVIRONMENT_LABEL = "Fixture lab bench";
/** The queued agent message's sender, whose title labels the folded agent row. */
const SENDER_THREAD_TITLE = "Make remote coding feel local";

export interface SeedInput {
  readonly database: NodeSqlite.DatabaseSync;
  readonly baseDir: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly replay: string;
}

export function seedNitroForkFeatures(input: SeedInput) {
  const { database } = input;
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const sender = database
    .prepare("SELECT thread_id FROM projection_threads WHERE title LIKE ? LIMIT 1")
    .get(`${SENDER_THREAD_TITLE}%`) as { readonly thread_id: string } | undefined;
  if (sender === undefined) throw new Error(`No seeded thread named ${SENDER_THREAD_TITLE}.`);

  const queuedRunId = "run:fixture-queued-agent";
  const queuedMessageId = "fixture-queued-agent";
  insertThread(input, "fixture-queued", QUEUED_THREAD_TITLE, at(20), at(2));
  insertRun(input, {
    id: queuedRunId,
    threadId: "fixture-queued",
    ordinal: 1,
    userMessageId: queuedMessageId,
    status: "queued",
    // A held queue waits for the user, so the restart after seeding does not start it.
    queuePosition: 1,
    queueHeld: true,
    rootNodeId: null,
    requestedAt: at(2),
    completedAt: null,
  });
  insertUserMessage(input, {
    id: queuedMessageId,
    threadId: "fixture-queued",
    runId: queuedRunId,
    ordinal: 1,
    time: at(2),
    status: "pending",
    inputIntent: "queued_turn",
    attribution: {
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: sender.thread_id,
    },
    text: "The release notes still name last week's build. Please update them before the nightly.",
  });

  const limitedRunId = "run:fixture-limited";
  const limitedNodeId = `node:${limitedRunId}`;
  insertThread(input, "fixture-limited", LIMITED_THREAD_TITLE, at(90), at(5));
  insertRun(input, {
    id: limitedRunId,
    threadId: "fixture-limited",
    ordinal: 1,
    userMessageId: "fixture-limited-ask",
    status: "failed",
    queuePosition: null,
    queueHeld: false,
    rootNodeId: limitedNodeId,
    requestedAt: at(10),
    completedAt: at(5),
  });
  insertUserMessage(input, {
    id: "fixture-limited-ask",
    threadId: "fixture-limited",
    runId: limitedRunId,
    ordinal: 1,
    time: at(10),
    status: "completed",
    inputIntent: "turn_start",
    attribution: { createdBy: "user", creationSource: "server" },
    text: "Upload the nightly build to the fixture bucket.",
  });
  const errorId = "fixture:turn-item:limited-error";
  const errorTime = at(5);
  database
    .prepare(
      `INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
        parent_item_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (?, 'fixture-limited', ?, ?, NULL, NULL, NULL, 2, 'error', 'failed', ?, ?)`,
    )
    .run(
      errorId,
      limitedRunId,
      limitedNodeId,
      errorTime,
      JSON.stringify({
        id: errorId,
        threadId: "fixture-limited",
        runId: limitedRunId,
        nodeId: limitedNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "failed",
        title: "Usage limit reached",
        startedAt: errorTime,
        completedAt: errorTime,
        updatedAt: errorTime,
        type: "error",
        failure: {
          class: "usage_limit",
          message: "The fixture provider's usage limit was reached.",
          code: "api_error_429",
          retryable: true,
          resetAt: new Date(now + 90 * 60_000).toISOString(),
        },
      }),
    );
  database
    .prepare(
      "INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal) VALUES ('fixture-limited', ?, 2)",
    )
    .run(errorId);

  // No address, so it lists as not answering instead of waiting on a probe.
  database
    .prepare(
      `INSERT INTO peer_environment_links (
        environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
        last_reached_at, last_error, fenced
      ) VALUES ('fixture-lab-bench', 'peer-link:fixture-lab-bench', ?, '[]', 'approval-required', ?, ?, NULL, NULL, 1)`,
    )
    .run(LINKED_ENVIRONMENT_LABEL, at(60 * 24), new Date(now + 20 * 24 * 3_600_000).toISOString());
}

export function insertThread(
  input: SeedInput,
  threadId: string,
  title: string,
  createdAt: string,
  updatedAt: string,
  activeProviderThreadId: string | null = null,
) {
  const thread = {
    createdBy: "user",
    creationSource: "server",
    id: threadId,
    projectId: input.projectId,
    title,
    providerInstanceId: "devReplay",
    modelSelection: JSON.parse(input.replay),
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.workspace,
    linkedPullRequest: null,
    pullRequests: [],
    branchPullRequest: null,
    activeProviderThreadId,
    historyOrigin: "native",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt,
    updatedAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    autoSettleDisabledAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  input.database
    .prepare(
      `INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json,
        provider_instance_id, fork_run_ids_json
      ) VALUES (?, ?, ?, 'devReplay', 'full-access', 'default', ?, ?, ?, NULL, NULL, ?, 'devReplay', NULL)`,
    )
    .run(
      threadId,
      input.projectId,
      title,
      activeProviderThreadId,
      createdAt,
      updatedAt,
      JSON.stringify(thread),
    );
}

export function insertRun(
  input: SeedInput,
  run: {
    readonly id: string;
    readonly threadId: string;
    readonly ordinal: number;
    readonly userMessageId: string;
    readonly status: "queued" | "failed" | "completed";
    readonly queuePosition: number | null;
    readonly queueHeld: boolean;
    readonly rootNodeId: string | null;
    readonly requestedAt: string;
    readonly completedAt: string | null;
  },
) {
  const { queueHeld, ...fields } = run;
  input.database
    .prepare(
      `INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at,
        completed_at, payload_json, provider_instance_id
      ) VALUES (?, ?, ?, 'devReplay', NULL, ?, ?, ?, ?, 'devReplay')`,
    )
    .run(
      run.id,
      run.threadId,
      run.ordinal,
      run.status,
      run.requestedAt,
      run.completedAt,
      JSON.stringify({
        ...fields,
        ...(queueHeld ? { queueHeld } : {}),
        providerInstanceId: "devReplay",
        modelSelection: JSON.parse(input.replay),
        providerThreadId: null,
        activeAttemptId: null,
        startedAt: run.status === "queued" ? null : run.requestedAt,
        checkpointId: null,
        contextHandoffId: null,
      }),
    );
}

export function insertUserMessage(
  input: SeedInput,
  message: {
    readonly id: string;
    readonly threadId: string;
    readonly runId: string;
    readonly ordinal: number;
    readonly time: string;
    readonly status: "pending" | "completed";
    readonly inputIntent: "queued_turn" | "turn_start";
    readonly attribution: Record<string, string>;
    readonly text: string;
  },
) {
  const { id, threadId, runId, ordinal, time, attribution, text } = message;
  input.database
    .prepare(
      `INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES (?, ?, ?, NULL, 'user', 0, ?, ?, ?)`,
    )
    .run(
      id,
      threadId,
      runId,
      time,
      time,
      JSON.stringify({
        ...attribution,
        id,
        threadId,
        runId,
        nodeId: null,
        role: "user",
        text,
        attachments: [],
        streaming: false,
        createdAt: time,
        updatedAt: time,
      }),
    );
  const itemId = `fixture:turn-item:${id}`;
  input.database
    .prepare(
      `INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
        parent_item_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (?, ?, ?, NULL, NULL, NULL, NULL, ?, 'user_message', ?, ?, ?)`,
    )
    .run(
      itemId,
      threadId,
      runId,
      ordinal,
      message.status,
      time,
      JSON.stringify({
        id: itemId,
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: message.status,
        title: null,
        startedAt: time,
        completedAt: message.status === "pending" ? null : time,
        updatedAt: time,
        ...attribution,
        type: "user_message",
        messageId: id,
        inputIntent: message.inputIntent,
        text,
        attachments: [],
      }),
    );
  input.database
    .prepare(
      "INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal) VALUES (?, ?, ?)",
    )
    .run(threadId, itemId, ordinal);
}
