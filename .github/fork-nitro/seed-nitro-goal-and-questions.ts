/// <reference types="node" />
// oxlint-disable effecttsgo/global-date -- CI fixture script outside the Effect runtime.
// Made-up data for emulator_test.py's nitro_goal_and_question_checks: a thread with a paused goal,
// one whose agent asks a question, and one whose next turn streams for minutes.
import {
  insertRun,
  insertThread,
  insertUserMessage,
  type SeedInput,
} from "./seed-nitro-fork-features.ts";

const GOAL_THREAD_TITLE = "Keep the fixture suite green";
const QUESTION_THREAD_TITLE = "Pick the fixture banner";
const STREAM_THREAD_TITLE = "Follow the long fixture stream";

export function seedNitroGoalAndQuestions(input: SeedInput) {
  const { database } = input;
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

  const finishedTurn = (threadId: string, text: string) => {
    const runId = `run:${threadId}`;
    insertRun(input, {
      id: runId,
      threadId,
      ordinal: 1,
      userMessageId: `${threadId}-ask`,
      status: "completed",
      queuePosition: null,
      queueHeld: false,
      rootNodeId: null,
      requestedAt: at(12),
      completedAt: at(11),
    });
    insertUserMessage(input, {
      id: `${threadId}-ask`,
      threadId,
      runId,
      ordinal: 1,
      time: at(12),
      status: "completed",
      inputIntent: "turn_start",
      attribution: { createdBy: "user", creationSource: "server" },
      text,
    });
    return runId;
  };

  const goalProviderThreadId = "provider-thread:fixture-goal";
  insertThread(input, "fixture-goal", GOAL_THREAD_TITLE, at(40), at(4), goalProviderThreadId);
  finishedTurn("fixture-goal", "/goal Keep every fixture test green until the nightly is out.");
  database
    .prepare(
      `INSERT INTO orchestration_v2_projection_provider_threads (
        provider_thread_id, thread_id, owner_node_id, provider, driver, provider_instance_id,
        provider_session_id, status, first_run_ordinal, last_run_ordinal, updated_at, payload_json
      ) VALUES (?, 'fixture-goal', NULL, 'devReplay', 'acpRegistry', 'devReplay', NULL, 'idle', 1, 1, ?, ?)`,
    )
    .run(
      goalProviderThreadId,
      at(4),
      JSON.stringify({
        id: goalProviderThreadId,
        driver: "acpRegistry",
        providerInstanceId: "devReplay",
        providerSessionId: null,
        appThreadId: "fixture-goal",
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        goal: {
          objective: "Keep every fixture test green until the nightly is out.",
          status: "paused",
          tokensUsed: 184_000,
          tokenBudget: 500_000,
          timeUsedSeconds: 1_500,
        },
        createdAt: at(40),
        updatedAt: at(4),
      }),
    );

  insertThread(input, "fixture-question", QUESTION_THREAD_TITLE, at(40), at(3));
  const runId = finishedTurn("fixture-question", "Design a banner for the fixture page.");
  const requestId = "fixture-banner-question";
  const nodeId = `node:user-decision:${requestId}`;
  const askedAt = at(3);
  database
    .prepare(
      `INSERT INTO orchestration_v2_projection_nodes (
        node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status, provider_thread_id,
        provider_turn_id, runtime_request_id, checkpoint_scope_id, started_at, completed_at, payload_json
      ) VALUES (?, 'fixture-question', ?, NULL, ?, 'user_input_request', 'waiting', NULL, NULL, ?, NULL, ?, NULL, ?)`,
    )
    .run(
      nodeId,
      runId,
      nodeId,
      requestId,
      askedAt,
      JSON.stringify({
        id: nodeId,
        threadId: "fixture-question",
        runId,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: askedAt,
        completedAt: null,
      }),
    );
  // A message question outlives the session that asked it, so the restart after seeding keeps it.
  database
    .prepare(
      `INSERT INTO orchestration_v2_projection_runtime_requests (
        runtime_request_id, thread_id, node_id, provider_turn_id, kind, status, created_at,
        resolved_at, payload_json
      ) VALUES (?, 'fixture-question', ?, NULL, 'user_input', 'pending', ?, NULL, ?)`,
    )
    .run(
      requestId,
      nodeId,
      askedAt,
      JSON.stringify({
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: askedAt,
        resolvedAt: null,
      }),
    );
  const itemId = `turn-item:user-decision:${requestId}`;
  database
    .prepare(
      `INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
        parent_item_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (?, 'fixture-question', ?, ?, NULL, NULL, NULL, 2, 'user_input_request', 'waiting', ?, ?)`,
    )
    .run(
      itemId,
      runId,
      nodeId,
      askedAt,
      JSON.stringify({
        id: itemId,
        threadId: "fixture-question",
        runId,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "waiting",
        title: null,
        startedAt: askedAt,
        completedAt: null,
        updatedAt: askedAt,
        type: "user_input_request",
        requestId,
        responseMode: "message",
        questions: [
          {
            id: "banner",
            header: "Banner",
            question: "Which banner should the fixture page show?",
            options: [
              { label: "The blue one", description: "Matches the fixture logo" },
              { label: "The plain one", description: "Text only" },
            ],
          },
        ],
      }),
    );
  database
    .prepare(
      "INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal) VALUES ('fixture-question', ?, 2)",
    )
    .run(itemId);

  // Replay's "Long stream" keeps a turn running while the check sends a follow-up.
  const longStream = { ...input, replay: '{"instanceId":"devReplay","model":"bench-stream"}' };
  insertThread(longStream, "fixture-stream", STREAM_THREAD_TITLE, at(40), at(6));
}
