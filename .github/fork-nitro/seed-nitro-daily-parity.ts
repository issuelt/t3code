/// <reference types="node" />
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- CI fixture script outside the Effect runtime.
// Made-up data for emulator_test.py's daily_parity_checks: a finished reply with formulas, and the
// usage limit source made-up-limits.mjs answers for, and a thread to stop.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  insertRun,
  insertThread,
  insertUserMessage,
  type SeedInput,
} from "./seed-nitro-fork-features.ts";

const THREAD_ID = "fixture-math";
const STOP_THREAD_ID = "fixture-stop";
const REPLY = [
  "The ramp loses height evenly, so the energy at the end is $E = m g h$ for a load of mass $m$.",
  "$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$",
  "That third is the share the brake takes.",
].join("\n\n");

export function seedNitroDailyParity(input: SeedInput) {
  const { database, baseDir } = input;
  const time = new Date(Date.now() - 8 * 60_000).toISOString();
  const runId = `run:${THREAD_ID}`;
  const messageId = `${THREAD_ID}-reply`;
  const itemId = `fixture:turn-item:${messageId}`;
  insertThread(input, THREAD_ID, "Work out the fixture ramp", time, time);
  insertRun(input, {
    id: runId,
    threadId: THREAD_ID,
    ordinal: 1,
    userMessageId: `${THREAD_ID}-ask`,
    status: "completed",
    queuePosition: null,
    queueHeld: false,
    rootNodeId: null,
    requestedAt: time,
    completedAt: time,
  });
  insertUserMessage(input, {
    id: `${THREAD_ID}-ask`,
    threadId: THREAD_ID,
    runId,
    ordinal: 1,
    time,
    status: "completed",
    inputIntent: "turn_start",
    attribution: { createdBy: "user", creationSource: "server" },
    text: "How much energy does the brake take?",
  });
  const message = { id: messageId, threadId: THREAD_ID, runId, nodeId: null, updatedAt: time };
  database
    .prepare(
      `INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES (?, ?, ?, NULL, 'assistant', 0, ?, ?, ?)`,
    )
    .run(
      messageId,
      THREAD_ID,
      runId,
      time,
      time,
      JSON.stringify({
        ...message,
        createdBy: "agent",
        creationSource: "server",
        role: "assistant",
        text: REPLY,
        attachments: [],
        streaming: false,
        createdAt: time,
      }),
    );
  database
    .prepare(
      `INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
        parent_item_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (?, ?, ?, NULL, NULL, NULL, NULL, 2, 'assistant_message', 'completed', ?, ?)`,
    )
    .run(
      itemId,
      THREAD_ID,
      runId,
      time,
      JSON.stringify({
        ...message,
        id: itemId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: null,
        startedAt: time,
        completedAt: time,
        type: "assistant_message",
        messageId,
        text: REPLY,
        streaming: false,
      }),
    );
  database
    .prepare(
      "INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal) VALUES (?, ?, 2)",
    )
    .run(THREAD_ID, itemId);

  seedStopThread(input, time);

  const settingsPath = NodePath.join(baseDir, "userdata", "settings.json");
  const settings = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
  settings.usageLimitSources = {
    "fixture-hub": {
      kind: "cliproxy",
      label: "Fixture hub",
      url: "https://limits.fixture.invalid",
      managementKey: "made-up",
    },
  };
  NodeFS.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
}

/** A finished turn; emulator_test.py runs another and leaves its Stop unanswered. */
function seedStopThread(input: SeedInput, time: string) {
  const runId = `run:${STOP_THREAD_ID}`;
  insertThread(input, STOP_THREAD_ID, "Stop the fixture crane", time, time);
  insertRun(input, {
    id: runId,
    threadId: STOP_THREAD_ID,
    ordinal: 1,
    userMessageId: `${STOP_THREAD_ID}-ask`,
    status: "completed",
    queuePosition: null,
    queueHeld: false,
    rootNodeId: null,
    requestedAt: time,
    completedAt: time,
  });
  insertUserMessage(input, {
    id: `${STOP_THREAD_ID}-ask`,
    threadId: STOP_THREAD_ID,
    runId,
    ordinal: 1,
    time,
    status: "completed",
    inputIntent: "turn_start",
    attribution: { createdBy: "user", creationSource: "server" },
    text: "Lift the twelve crates to the north pier.",
  });
}
