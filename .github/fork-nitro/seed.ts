/// <reference types="node" />
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- CI fixture script outside the Effect runtime.
// Seeds the showcase T3 Code project into a fresh server data folder, then points its threads at
// the free Replay (dev) provider so a sent message gets a recorded reply instead of a paid model.
// Run from the checkout under test: the showcase seeder comes from there, not from beside this file.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import { seedNitroForkFeatures } from "./seed-nitro-fork-features.ts";

const { SHOWCASE_PROJECTS, seedShowcaseEnvironment } = (await import(
  NodeURL.pathToFileURL(NodePath.resolve("scripts/mobile-showcase-environment.ts")).href
)) as typeof import("../../scripts/mobile-showcase-environment.ts");

const [command, baseDir] = process.argv.slice(2);
if (!baseDir || (command !== "workspace" && command !== "seed")) {
  console.error("Usage: seed.ts <workspace|seed> <base-dir>");
  process.exit(2);
}
const project = SHOWCASE_PROJECTS.find((candidate) => candidate.id === "t3code");
if (!project) throw new Error("The showcase has no t3code project.");

if (command === "workspace") {
  console.log(NodePath.join(baseDir, "workspace", project.directory));
} else {
  const { dbPath } = await seedShowcaseEnvironment({ baseDir, projectIds: [project.id] });
  const database = new NodeSqlite.DatabaseSync(dbPath);
  const replay = JSON.stringify({ instanceId: "devReplay", model: "multi-turn" });
  database.prepare("UPDATE projection_threads SET model_selection_json = ?").run(replay);
  database.prepare("UPDATE projection_projects SET default_model_selection_json = ?").run(replay);
  // The seeded sessions name Codex; without them the first send starts a Replay session.
  database.exec("DELETE FROM projection_thread_sessions");
  seedNitroForkFeatures({
    database,
    baseDir,
    projectId: project.id,
    workspace: NodePath.join(baseDir, "workspace", project.directory),
    replay,
  });
  const threads = database
    .prepare("SELECT thread_id, title FROM projection_threads ORDER BY updated_at DESC")
    .all();
  database.close();
  console.log(JSON.stringify(threads));
}
