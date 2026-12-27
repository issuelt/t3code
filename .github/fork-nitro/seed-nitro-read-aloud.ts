/// <reference types="node" />
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- CI fixture script outside the Effect runtime.
// A made-up finished reply, long enough to pause, jump and leave while emulator_test.py's
// read_aloud_checks hears it, and a key for the hosted provider made-up-speech.mjs answers for.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  insertRun,
  insertThread,
  insertUserMessage,
  type SeedInput,
} from "./seed-nitro-fork-features.ts";

const THREAD_ID = "fixture-read-aloud";
const REPLY = [
  "The fixture harbor opens at seven. Boats with green flags leave first, and every captain signs the blue ledger before the ropes come off.",
  "At noon the crane moves twelve crates to the north pier. Two of them hold lanterns, one holds rope, and the rest are empty on purpose.",
  "The evening shift counts the crates again and writes the total on the board. If the numbers differ, the bell rings twice and everybody checks the north pier together.",
  "On stormy days the ferry stays inside the wall and the cook lights the small stove in the boathouse. Sailors dry their gloves there, trade stories about the outer reef, and wait until the wind turns west.",
  "Before midnight the keeper climbs the tower, winds the clock, and turns the lamp toward the open water. The last page of the ledger stays blank, so that the next morning always starts with a clean line and a fresh pen.",
].join("\n\n");

export function seedNitroReadAloud(input: SeedInput) {
  const { database, baseDir } = input;
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const runId = `run:${THREAD_ID}`;
  insertThread(input, THREAD_ID, "Read the harbor notes", at(50), at(7));
  insertRun(input, {
    id: runId,
    threadId: THREAD_ID,
    ordinal: 1,
    userMessageId: `${THREAD_ID}-ask`,
    status: "completed",
    queuePosition: null,
    queueHeld: false,
    rootNodeId: null,
    requestedAt: at(8),
    completedAt: at(7),
  });
  insertUserMessage(input, {
    id: `${THREAD_ID}-ask`,
    threadId: THREAD_ID,
    runId,
    ordinal: 1,
    time: at(8),
    status: "completed",
    inputIntent: "turn_start",
    attribution: { createdBy: "user", creationSource: "server" },
    text: "How does the fixture harbor work?",
  });
  const messageId = `${THREAD_ID}-reply`;
  const itemId = `fixture:turn-item:${messageId}`;
  const time = at(7);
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
        createdBy: "agent",
        creationSource: "server",
        id: messageId,
        threadId: THREAD_ID,
        runId,
        nodeId: null,
        role: "assistant",
        text: REPLY,
        attachments: [],
        streaming: false,
        createdAt: time,
        updatedAt: time,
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
        id: itemId,
        threadId: THREAD_ID,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: null,
        startedAt: time,
        completedAt: time,
        updatedAt: time,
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

  const settingsPath = NodePath.join(baseDir, "userdata", "settings.json");
  const settings = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
  settings.cloudSpeechCredentials = { xai: "made-up-fixture-key" };
  NodeFS.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
}
