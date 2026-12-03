const assert = require("node:assert/strict");
const { test } = require("node:test");
const { judge } = require("./known-test-failures.cjs");

const root = "/repo";
const known = [{ file: "apps/web/a.test.ts", test: "leaks", reason: "upstream" }];
const report = (...suites) => ({
  testResults: suites.map(([file, status, tests]) => ({
    name: `${root}/${file}`,
    status,
    assertionResults: tests.map(([title, testStatus]) => ({ title, status: testStatus })),
  })),
});

test("passes when only known tests fail", () => {
  const result = judge(
    report(["apps/web/a.test.ts", "failed", [["leaks", "failed"]]]),
    known,
    1,
    root,
  );
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.known.map((e) => e.test),
    ["leaks"],
  );
});

test("fails on any other failing test", () => {
  const result = judge(
    report([
      "apps/web/a.test.ts",
      "failed",
      [
        ["leaks", "failed"],
        ["other", "failed"],
      ],
    ]),
    known,
    1,
    root,
  );
  assert.equal(result.ok, false);
  assert.deepEqual(result.unknown, ["apps/web/a.test.ts > other"]);
});

test("fails on a file that failed without a failing test", () => {
  const result = judge(report(["apps/web/b.test.ts", "failed", []]), known, 1, root);
  assert.deepEqual(result.unknown, ["apps/web/b.test.ts > (file failed to run)"]);
});

test("fails a nonzero exit with nothing failing, and a missing report", () => {
  assert.equal(
    judge(report(["apps/web/a.test.ts", "passed", [["leaks", "passed"]]]), known, 1, root).ok,
    false,
  );
  assert.equal(judge(null, known, 0, root).ok, false);
});

test("reports a known failure that passed", () => {
  const result = judge(
    report(["apps/web/a.test.ts", "passed", [["leaks", "passed"]]]),
    known,
    0,
    root,
  );
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.fixed.map((e) => e.test),
    ["leaks"],
  );
});
