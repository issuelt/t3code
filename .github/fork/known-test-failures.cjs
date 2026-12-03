// Judges a Vitest JSON report against .github/fork/known-test-failures.json, the tests that also
// fail on clean upstream. Known failures become warnings and a step summary section; any other
// failure, or a failed run with no failing test in the report, fails the step.
// Usage: node known-test-failures.cjs <report.json> <vitest exit code>
const fs = require("node:fs");
const path = require("node:path");

/** @returns {{ known: object[], unknown: string[], fixed: object[], ok: boolean }} */
function judge(report, known, exitCode, root) {
  const failed = [];
  const passed = [];
  for (const suite of report?.testResults ?? []) {
    const file = path.relative(root, suite.name).split(path.sep).join("/");
    const failing = (suite.assertionResults ?? []).filter((test) => test.status === "failed");
    if (suite.status === "failed" && failing.length === 0) failed.push({ file, test: null });
    for (const test of suite.assertionResults ?? []) {
      (test.status === "failed" ? failed : passed).push({ file, test: test.title });
    }
  }
  const matches = (entry, result) => entry.file === result.file && entry.test === result.test;
  const knownFailed = known.filter((entry) => failed.some((result) => matches(entry, result)));
  const unknown = failed
    .filter((result) => !known.some((entry) => matches(entry, result)))
    .map((result) => `${result.file} > ${result.test ?? "(file failed to run)"}`);
  const fixed = known.filter((entry) => passed.some((result) => matches(entry, result)));
  const crashed = exitCode !== 0 && failed.length === 0;
  return { known: knownFailed, unknown, fixed, ok: unknown.length === 0 && !crashed && !!report };
}

function main() {
  const [reportPath, exitArg] = process.argv.slice(2);
  const exitCode = Number(exitArg);
  const root = process.env.GITHUB_WORKSPACE || process.cwd();
  const known = JSON.parse(
    fs.readFileSync(path.join(__dirname, "known-test-failures.json"), "utf8"),
  );
  const report = fs.existsSync(reportPath) ? JSON.parse(fs.readFileSync(reportPath, "utf8")) : null;
  if (!report) console.log(`::error::No Vitest report at ${reportPath}`);
  const result = judge(report, known, exitCode, root);
  const lines = [];
  for (const entry of result.known) {
    console.log(`::warning file=${entry.file}::Known upstream-only failure: ${entry.test}`);
    lines.push(`- \`${entry.file}\` > ${entry.test}: ${entry.reason}`);
  }
  for (const entry of result.fixed) {
    console.log(
      `::notice file=${entry.file}::Known failure passed in this shard; remove it from the list once it passes on upstream too: ${entry.test}`,
    );
  }
  for (const name of result.unknown) console.log(`::error::Test failed: ${name}`);
  if (exitCode !== 0 && result.unknown.length === 0 && result.known.length === 0) {
    console.log(`::error::Vitest exited ${exitCode} with no failing test in its report`);
  }
  const summary = [
    `### Known upstream-only failures (${result.known.length})`,
    "",
    ...(lines.length ? lines : ["None failed in this shard."]),
    ...(result.fixed.length
      ? [
          "",
          "Passed in this shard (these depend on test order, so one pass does not clear them):",
          ...result.fixed.map((e) => `- ${e.test}`),
        ]
      : []),
    "",
    `### Other failures (${result.unknown.length})`,
    "",
    ...(result.unknown.length ? result.unknown.map((name) => `- ${name}`) : ["None."]),
    "",
  ].join("\n");
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  process.exitCode = result.ok ? 0 : 1;
}

if (require.main === module) main();
module.exports = { judge };
