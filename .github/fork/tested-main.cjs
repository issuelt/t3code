const assert = require("node:assert/strict");
const { compareNightlies, nightlyVersion } = require("../scripts/check-nightly-release.cjs");
const repository = "issuelt/t3code";
const linux = "ubuntu-24.04";
const packaging = "fork-nightly-package";
const workflowNames = {
  [packaging]: "Issuelt Nightly Package",
  "fork-ci": "Issuelt Change Checks",
  "fork-full-tests": "Fork Full Tests",
  "agent-context-budget": "Agent Context Budget",
};

function success(item) {
  return item.status === "completed" && item.conclusion === "success";
}

function requireJob(jobs, name, steps, label = linux, group = "GitHub Actions") {
  const matches = jobs.filter((job) => job.name === name);
  assert.equal(matches.length, 1, `Expected one ${name} job`);
  const [job] = matches;
  assert(success(job), `Unsuccessful ${name}`);
  assert.equal(job.runner_group_name, group, `Unexpected runner group for ${name}`);
  assert.deepEqual(job.labels, [label], `Unexpected runner for ${name}`);
  for (const step of steps) {
    const found = job.steps.filter((item) => item.name === step);
    assert(found.length === 1 && success(found[0]), `Missing successful ${name}: ${step}`);
  }
  return job;
}

async function evidence(github, repo, run, file, sha, event) {
  assert(run && Number.isSafeInteger(run.id) && success(run), `Missing green ${file} ${event}`);
  assert.equal(run.path, `.github/workflows/${file}.yml`);
  assert.equal(run.name, workflowNames[file]);
  assert.equal(run.event, event);
  assert.equal(run.repository.full_name, repository);
  assert.equal(run.repository.private, false);
  assert.equal(run.head_repository.full_name, repository);
  assert.equal(run.head_repository.private, false);
  assert.equal(run.head_sha, sha);
  assert.equal(run.run_attempt, 1);
  if (event !== "pull_request") assert.equal(run.head_branch, "main");
  const { data } = await github.request(
    "GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs",
    { ...repo, run_id: run.id, attempt_number: 1, per_page: 100 },
  );
  assert.equal(data.jobs.length, data.total_count, "Truncated job evidence");
  assert(
    data.jobs.length > 0 &&
      data.jobs.every(
        (job) => job.run_id === run.id && (job.run_attempt === undefined || job.run_attempt === 1),
      ),
  );
  console.log(`Checking ${file} run ${run.id}, attempt 1, ${sha}`);
  return data.jobs;
}

function requireSuite(jobs, revision) {
  assert.equal(jobs.length, 16, "Unexpected suite inventory");
  requireJob(jobs, "Select", [`Select suite ${revision}`]);
  requireJob(jobs, "Test", [
    "Test preview artifact validation",
    "Test release checks",
    "Test",
    "Upload client wire benchmark result",
  ]);
  for (let shard = 1; shard <= 4; shard++) {
    requireJob(jobs, `Test Web ${shard}`, ["Test", "Require a passing Web report"]);
  }
  const servers = [];
  for (let shard = 1; shard <= 8; shard++) {
    const steps = ["Test", "Detect transfer measurements"];
    servers.push(requireJob(jobs, `Test Server ${shard}`, steps));
  }
  for (const name of ["Upload thread transfer result", "Upload wire transfer benchmark result"]) {
    const uploads = servers.flatMap((job) => job.steps).filter((step) => step.name === name);
    assert.equal(uploads.filter(success).length, 1, name);
  }
  requireJob(jobs, "Rust", ["Check Rust formatting", "Test Rust crates"]);
  requireJob(jobs, "Full tests", [
    "Require every job to pass",
    "Require transfer measurements",
    "Require wire benchmark measurements",
    "Require client wire measurements",
    "Validate measurements and ceilings",
  ]);
}

async function tested({ github, context, sha }) {
  const { repo } = context;
  assert.equal(`${repo.owner}/${repo.repo}`, repository);
  assert.equal(context.eventName, "workflow_dispatch");
  assert.equal(context.ref, "refs/heads/main");
  assert.equal(context.sha, sha);
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.equal(process.env.GITHUB_RUN_ATTEMPT, "1");
  const { data: merge } = await github.rest.repos.getCommit({ ...repo, ref: sha });
  assert.equal(merge.sha, sha);
  assert.equal(merge.parents.length, 2, "Expected a merge preserving both parents");
  const [base, head] = merge.parents.map((parent) => parent.sha);
  const tree = merge.commit.tree.sha;
  for (const hash of [base, head, tree]) assert.match(hash, /^[0-9a-f]{40}$/);

  async function jobs(file, event) {
    const revision = event === "push" ? sha : head;
    const { data } = await github.rest.actions.listWorkflowRuns({
      ...repo,
      workflow_id: `${file}.yml`,
      ...(event === "push" ? { branch: "main" } : {}),
      head_sha: revision,
      event,
      per_page: 30,
    });
    for (const run of data.workflow_runs) {
      const entries = await evidence(github, repo, run, file, revision, event);
      if (
        event === "pull_request" &&
        file === "fork-full-tests" &&
        entries.some((job) => job.name === "Full tests" && job.conclusion === "skipped") &&
        entries.every((job) => job.name === "Select" || job.conclusion === "skipped")
      ) {
        continue;
      }
      return entries;
    }
    throw new Error(`No qualifying ${file} ${event}`);
  }

  const checks = [
    "Verify checkout and parents",
    "Check Home delivery and workflow retry",
    "Install test browsers",
    "Check changed files",
  ];
  const pushJobs = await jobs("fork-ci", "push");
  requireJobs(pushJobs, [["check / Fork changed-file checks", checks]]);
  requireSuite(await jobs("fork-full-tests", "push"), sha);
  const pullJobs = await jobs("fork-ci", "pull_request");
  const proofs = pullJobs.filter((job) => job.name.startsWith("check / PR "));
  assert.equal(proofs.length, 1);
  const proof = proofs[0].name;
  const pattern = /^check \/ PR ([1-9]\d*) ([a-f0-9]{40}) ([a-f0-9]{40})$/;
  const [, number, synthetic, testedTree] = pattern.exec(proof);
  assert.equal(testedTree, tree, "PR and merged trees differ");
  requireJobs(pullJobs, [
    ["check / Fork changed-file checks", checks],
    [proof, [`Record tested tree ${base}`]],
  ]);
  const { data: pull } = await github.rest.pulls.get({ ...repo, pull_number: Number(number) });
  assert(pull.merged && pull.merge_commit_sha === sha && pull.base.ref === "main");
  assert(pull.head.sha === head && pull.head.repo.full_name === repository);
  requireSuite(await jobs("fork-full-tests", "pull_request"), synthetic);
  requireJobs(await jobs("agent-context-budget", "pull_request"), [
    ["Agent context budget", [`Compare fork budget ${synthetic}`]],
  ]);
  requireJobs(await jobs(packaging, "pull_request"), [
    ["Check Apple Speech", [`Compile required Apple Speech helper ${synthetic}`], "macos-15-intel"],
    ["version / version", []],
    ["linux / Build linux-x64", ["Build desktop artifact", `Smoke-test CLI archive ${synthetic}`]],
  ]);
  const { data: main } = await github.rest.git.getRef({ ...repo, ref: "heads/main" });
  assert.equal(main.object.sha, sha, "Main moved");
}

function requireJobs(jobs, expected) {
  const required = new Set(expected.map((args) => requireJob(jobs, ...args)));
  for (const job of jobs) {
    if (!required.has(job)) {
      assert.equal(job.status, "completed");
      assert.equal(job.conclusion, "skipped", `Unexpected job: ${job.name}`);
    }
  }
}

tested.build = async ({ github, context, sha, run_id }) => {
  const { repo } = context;
  const { data: run } = await github.rest.actions.getWorkflowRun({ ...repo, run_id });
  assert.equal(String(run.id), run_id);
  const jobs = await evidence(github, repo, run, packaging, sha, "workflow_dispatch");
  // GitHub often has no macos-26 runner, so a one-job runner on the maintainer's Mac may build instead.
  const mac = jobs.find((job) => job.name === "Build mac-arm64");
  const ownMac = mac?.labels?.length === 1 && mac.labels[0] === "t3-fork-mac";
  requireJobs(jobs, [
    ["version / version", ["Require the tested main revision before signing"]],
    ["signed-linux / Build linux-x64", ["Build desktop artifact", `Smoke-test CLI archive ${sha}`]],
    [
      "Build mac-arm64",
      [
        "Recheck tested main before signing",
        "Import fork macOS signing certificate",
        "Build desktop artifact",
        "Verify macOS certificate pin and run packaged Apple Speech helpers",
        "Smoke-test CLI archive",
        "Remove fork macOS signing keychain",
      ],
      ...(ownMac ? ["t3-fork-mac", "Default"] : ["macos-26"]),
    ],
    [
      "signed-linux / Build Android APK",
      [
        "Resolve the runtime version",
        "Build APK",
        "Recheck tested main before signing",
        "Sign APK with the fork release key",
        "Require phone and emulator libraries",
      ],
    ],
    [
      "desktop-win / Build Windows x64 on Linux",
      ["Download WSL runtime from the build's Linux job", "Build"],
    ],
    [
      "desktop-win / Verify on Windows",
      ["Verify packaged natives and CLI archive"],
      "windows-2025",
    ],
  ]);
};

function parseNightly(tag) {
  assert.equal(typeof tag, "string");
  const version = nightlyVersion(tag);
  if (version) assert(version.every(Number.isSafeInteger), `Unsafe version: ${tag}`);
  else assert(!tag.includes("-nightly."), `Unrecognized nightly: ${tag}`);
  return version;
}

tested.nextRun = (tags, candidate) => {
  const proposed = candidate === undefined ? undefined : parseNightly(candidate);
  if (candidate !== undefined) assert(proposed, "Invalid nightly candidate");
  let minimum = 1;
  for (const tag of tags) {
    const version = parseNightly(tag);
    if (!version) continue;
    minimum = Math.max(minimum, version.at(-1) + 1);
    if (proposed) assert(compareNightlies(proposed, version) > 0, `Not newer than ${tag}`);
  }
  assert(Number.isSafeInteger(minimum));
  if (proposed) assert(proposed.at(-1) >= minimum, "Nightly counter already used");
  return minimum;
};

tested.sameVersion = (tag, candidate) => {
  const version = nightlyVersion(tag);
  return version && compareNightlies(version, parseNightly(candidate)) === 0;
};

module.exports = tested;
