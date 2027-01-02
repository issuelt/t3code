/// <reference types="node" />
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Hosted emulator fixture outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  insertRun,
  insertThread,
  insertUserMessage,
  type SeedInput,
} from "./seed-nitro-fork-features.ts";

// Same IDs on all three machines. Only the messages identify the machine that opened.
export function seedSharedHome(input: SeedInput, machine: string) {
  const { database, baseDir, projectId } = input;
  const userdata = NodePath.join(baseDir, "userdata");
  const environmentId = NodeFS.readFileSync(
    NodePath.join(userdata, "environment-id"),
    "utf8",
  ).trim();
  const settingsPath = NodePath.join(userdata, "settings.json");
  const settings = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
  const time = new Date().toISOString();
  const history = (id: string, title: string, text: string) => {
    const runId = `run:${id}`;
    const userMessageId = `message:${id}`;
    insertThread(input, id, title, time, time);
    insertRun(input, {
      id: runId,
      threadId: id,
      ordinal: 1,
      userMessageId,
      status: "completed",
      queuePosition: null,
      queueHeld: false,
      rootNodeId: null,
      requestedAt: time,
      completedAt: time,
    });
    insertUserMessage(input, {
      id: userMessageId,
      threadId: id,
      runId,
      ordinal: 1,
      time,
      status: "completed",
      inputIntent: "turn_start",
      attribution: { createdBy: "user", creationSource: "server" },
      text: `${machine} ${text}`,
    });
    return id;
  };
  const home = history("home:shared", `${machine} desk`, "ledger 7241");
  const technical = history("captain:engineering", `${machine} engineering`, "blueprint 8512");
  const coordinator = history("captain:harbor", `${machine} shipping`, "manifest 3693");
  settings.environmentName = `Fixture ${machine}`;
  settings.home = { threadId: home, watchAll: false, watches: [] };
  NodeFS.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  database
    .prepare("UPDATE projection_projects SET title='Harbor', has_custom_title=1 WHERE project_id=?")
    .run(projectId);
  const profile = database.prepare(
    `INSERT INTO captains(thread_id,name,job,shape,color,face,active,revision,role,project_id,pinned)
     VALUES (?,?,'Fixture','disk','#8cbcff','pixel',1,1,?,?,?)`,
  );
  profile.run(technical, "Technical CoS", "technical", projectId, 1);
  if (machine !== "Blue") {
    // Appearance alone must lose to the exact delivery, even on the phone's saved machine.
    database
      .prepare(`INSERT INTO home_appearance(environment_id,thread_id,name,job,shape,color,face)
      VALUES (?,?,'Home','Fixture','disk','#91d8b2','pixel')`)
      .run(environmentId, home);
    return;
  }
  database
    .prepare(
      `INSERT INTO captain_routes(home_id,thread_id,request_id,role,worker_id,home_run_id,
      delivery_thread_id,delivery_name,delivery_run_id)
     VALUES (?,?,'fixture-delivery','technical',?,?,?,'Technical CoS',?)`,
    )
    .run(environmentId, home, environmentId, `run:${home}`, technical, `run:${technical}`);
  profile.run(coordinator, "Project coordinator", "coordinator", projectId, 0);
  const host = { environmentId, projectId };
  const key = JSON.stringify(["project", environmentId, projectId]);
  const route = { key, host, members: [host], threadId: coordinator, enabled: true, revision: 1 };
  database
    .prepare("INSERT INTO project_coordinators(home_id,project_key,route_json) VALUES (?,?,?)")
    .run(environmentId, key, JSON.stringify(route));
}
