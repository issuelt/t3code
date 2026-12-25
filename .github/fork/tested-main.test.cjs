const assert = require("node:assert/strict");
const { test } = require("node:test");
const tested = require("./tested-main.cjs");

const [sha, base, head, tree, synthetic, other] = ["a", "b", "c", "d", "e", "f"].map((c) =>
  c.repeat(40),
);
const context = {
  repo: { owner: "issuelt", repo: "t3code" },
  eventName: "push",
  ref: "refs/heads/main",
  sha,
};
const names = {
  "fork-ci": "Issuelt Change Checks",
  "fork-full-tests": "Fork Full Tests",
};

const job = (name, steps, conclusion = "success") => ({
  name,
  status: "completed",
  conclusion,
  runner_group_name: "GitHub Actions",
  labels: ["ubuntu-24.04"],
  steps: steps.map((step) => ({ name: step, status: "completed", conclusion: "success" })),
});

const suite = () => [
  job("Select", [`Select suite ${synthetic}`]),
  job("Test", [
    "Test preview artifact validation",
    "Test release checks",
    "Test",
    "Upload client wire benchmark result",
  ]),
  job("Test Mobile", ["Test"]),
  ...[1, 2, 3, 4].map((n) => job(`Test Web ${n}`, ["Test", "Require a passing Web report"])),
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) =>
    job(`Test Server ${n}`, [
      "Test",
      "Detect transfer measurements",
      ...(n === 1
        ? ["Upload thread transfer result", "Upload wire transfer benchmark result"]
        : []),
    ]),
  ),
  job("Rust", ["Check Rust formatting", "Test Rust crates"]),
  job("Full tests", [
    "Require every job to pass",
    "Require transfer measurements",
    "Require wire benchmark measurements",
    "Require client wire measurements",
    "Validate measurements and ceilings",
  ]),
];
const changes = (testedTree = tree) => [
  job("Reuse pull request results", []),
  job("check / Fork changed-file checks", [
    "Verify checkout and parents",
    "Check Home delivery and workflow retry",
    "Check changed files",
  ]),
  job(`check / PR 7 ${synthetic} ${testedTree}`, [`Record tested tree ${base}`]),
];

async function reuse(which, { runs, parents = [base, head], pull = {} } = {}) {
  const all = runs ?? {
    "fork-ci": [{ jobs: changes() }],
    "fork-full-tests": [{ jobs: suite() }],
  };
  const byId = new Map();
  let id = 0;
  const listed = Object.fromEntries(
    Object.entries(all).map(([file, entries]) => [
      file,
      entries.map(({ jobs, ...rest }) => {
        id += 1;
        byId.set(id, jobs);
        const repository = { full_name: "issuelt/t3code", private: false };
        return {
          id,
          name: names[file],
          path: `.github/workflows/${file}.yml`,
          event: "pull_request",
          status: "completed",
          conclusion: "success",
          run_attempt: 1,
          head_sha: head,
          repository,
          head_repository: repository,
          ...rest,
        };
      }),
    ]),
  );
  const github = {
    request: async (_route, { run_id }) => {
      const jobs = byId.get(run_id).map((item) => ({ ...item, run_id }));
      return { data: { jobs, total_count: jobs.length } };
    },
    rest: {
      repos: {
        getCommit: async () => ({
          data: { sha, parents: parents.map((p) => ({ sha: p })), commit: { tree: { sha: tree } } },
        }),
      },
      actions: {
        listWorkflowRuns: async ({ workflow_id }) => ({
          data: { workflow_runs: listed[workflow_id.replace(".yml", "")] },
        }),
      },
      pulls: {
        get: async () => ({
          data: {
            merged: true,
            merge_commit_sha: sha,
            base: { ref: "main" },
            head: { sha: head, repo: { full_name: "issuelt/t3code" } },
            ...pull,
          },
        }),
      },
    },
  };
  const outputs = {};
  const core = { setOutput: (name, value) => (outputs[name] = value) };
  const result = await tested.reuse({ github, context, core, suite: which });
  assert.equal(outputs.tested, String(result));
  return result;
}

const full = (jobs) => ({ "fork-ci": [{ jobs: changes() }], "fork-full-tests": [{ jobs }] });

test("main reuses both suites when the pull request tested the same files", async () => {
  assert.equal(await reuse("changes"), true);
  assert.equal(await reuse("full"), true);
});

test("main tests again when the merged files differ from the tested files", async () => {
  const runs = { "fork-ci": [{ jobs: changes(other) }], "fork-full-tests": [{ jobs: suite() }] };
  assert.equal(await reuse("changes", { runs }), false);
  assert.equal(await reuse("full", { runs }), false);
});

test("main tests again after a squash or a direct push", async () => {
  assert.equal(await reuse("changes", { parents: [base] }), false);
  assert.equal(await reuse("changes", { pull: { merge_commit_sha: other } }), false);
});

test("the full suite reruns when any of its jobs is missing, failed or skipped", async () => {
  assert.equal(await reuse("full", { runs: full(suite().slice(1)) }), false);
  for (const conclusion of ["failure", "cancelled", "skipped"]) {
    const jobs = suite().map((item) =>
      item.name === "Test Mobile" ? { ...item, conclusion } : item,
    );
    assert.equal(await reuse("full", { runs: full(jobs) }), false, conclusion);
  }
});

test("a pull request without the full suite leaves it to main", async () => {
  const jobs = suite().map((item) =>
    item.name === "Select" ? item : { ...item, conclusion: "skipped" },
  );
  assert.equal(await reuse("full", { runs: full(jobs) }), false);
  assert.equal(await reuse("changes", { runs: full(jobs) }), true);
});

test("a run for an unrelated label is passed over for the real one", async () => {
  const label = suite().map((item) =>
    item.name === "Select"
      ? item
      : {
          ...item,
          conclusion: "skipped",
          name: item.name === "Full tests" ? "Suite not selected" : item.name,
        },
  );
  const runs = (jobs, conclusion = "success") => ({
    "fork-ci": [{ jobs: changes() }],
    "fork-full-tests": [{ jobs: label }, { jobs, conclusion }],
  });
  assert.equal(await reuse("full", { runs: runs(suite()) }), true);
  assert.equal(await reuse("full", { runs: runs(suite(), "failure") }), false);
});

test("a run skipped by an unrelated label hides neither a pass nor a failure", async () => {
  const skipped = { jobs: [], conclusion: "skipped" };
  const passed = { "fork-ci": [skipped, { jobs: changes() }] };
  assert.equal(await reuse("changes", { runs: passed }), true);
  const failed = { "fork-ci": [skipped, { jobs: changes(), conclusion: "failure" }] };
  assert.equal(await reuse("changes", { runs: failed }), false);
});
