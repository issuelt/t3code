const assert = require("node:assert/strict");
const { compareNightlies, nightlyVersion } = require("../scripts/check-nightly-release.cjs");
const repository = "issuelt/t3code";
const linux = "ubuntu-24.04";
const linuxArm = "ubuntu-24.04-arm";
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

const ownMac = "t3-fork-mac";

function requireJob(jobs, name, steps, runners = [linux]) {
  const matches = jobs.filter((job) => job.name === name);
  assert.equal(matches.length, 1, `Expected one ${name} job`);
  const [job] = matches;
  assert(success(job), `Unsuccessful ${name}`);
  assert(
    Array.isArray(job.labels) && job.labels.length === 1 && runners.includes(job.labels[0]),
    `Unexpected runner for ${name}`,
  );
  // The maintainer's one-job Mac runner registers in the repository's Default group.
  const group = job.labels[0] === ownMac ? "Default" : "GitHub Actions";
  assert.equal(job.runner_group_name, group, `Unexpected runner group for ${name}`);
  for (const step of steps) {
    const found = job.steps.filter((item) => item.name === step);
    assert(found.length === 1 && success(found[0]), `Missing successful ${name}: ${step}`);
  }
  return job;
}

async function evidence(github, repo, run, file, sha, event, partial = false) {
  assert(run && Number.isSafeInteger(run.id));
  if (partial) {
    assert.equal(file, packaging);
    assert.equal(event, "workflow_dispatch");
    assert.equal(run.status, "completed");
    assert(["failure", "cancelled"].includes(run.conclusion));
  } else {
    assert(success(run), `Missing green ${file} ${event}`);
  }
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
  assert.equal(jobs.length, 19, "Unexpected suite inventory");
  requireJob(jobs, "Select", [`Select suite ${revision}`]);
  requireJob(jobs, "Test", [
    "Test preview artifact validation",
    "Test release checks",
    "Test",
    "Upload client wire benchmark result",
  ]);
  requireJob(jobs, "Test Mobile", ["Test"]);
  requireJob(jobs, "Test Packages", ["Test"]);
  for (let shard = 1; shard <= 4; shard++) {
    requireJob(jobs, `Test Web ${shard}`, ["Test", "Require a passing Web report"]);
  }
  const servers = [];
  for (let shard = 1; shard <= 9; shard++) {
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

const checks = [
  "Verify checkout and parents",
  "Check Home delivery and workflow retry",
  "Check changed files",
];

// The runs of the pull request that `sha` merged. They count only while the merged files equal the
// files the pull request tested, so a second run on main would repeat them.
async function pullEvidence({ github, context, sha }) {
  const { repo } = context;
  assert.equal(`${repo.owner}/${repo.repo}`, repository);
  assert.match(sha, /^[0-9a-f]{40}$/);
  const { data: merge } = await github.rest.repos.getCommit({ ...repo, ref: sha });
  assert.equal(merge.sha, sha);
  // A squash drops the head commit, and with it the link to the pull request's runs.
  assert.equal(
    merge.parents.length,
    2,
    "Expected a two-parent merge commit from a pull request labelled full-tests or on a sync/ branch. Avoid squash merges.",
  );
  const [base, head] = merge.parents.map((parent) => parent.sha);
  const tree = merge.commit.tree.sha;
  for (const hash of [base, head, tree]) assert.match(hash, /^[0-9a-f]{40}$/);

  async function jobs(file) {
    const { data } = await github.rest.actions.listWorkflowRuns({
      ...repo,
      workflow_id: `${file}.yml`,
      head_sha: head,
      event: "pull_request",
      per_page: 30,
    });
    for (const run of data.workflow_runs) {
      // An unrelated label starts a run whose jobs are all skipped.
      if (run.conclusion === "skipped") continue;
      const entries = await evidence(github, repo, run, file, head, "pull_request");
      if (
        file === "fork-full-tests" &&
        entries.every((job) => job.name === "Select" || job.conclusion === "skipped")
      ) {
        continue;
      }
      return entries;
    }
    throw new Error(`No qualifying ${file} pull_request`);
  }

  const pullJobs = await jobs("fork-ci");
  const proofs = pullJobs.filter((job) => job.name.startsWith("check / PR "));
  assert.equal(proofs.length, 1);
  const proof = proofs[0].name;
  const pattern = /^check \/ PR ([1-9]\d*) ([a-f0-9]{40}) ([a-f0-9]{40})$/;
  const [, number, synthetic, testedTree] = pattern.exec(proof);
  assert.equal(testedTree, tree, "PR and merged trees differ");
  requireJobs(pullJobs, [
    ["Reuse pull request results", []],
    ["check / Fork changed-file checks", checks],
    [proof, [`Record tested tree ${base}`]],
  ]);
  const { data: pull } = await github.rest.pulls.get({ ...repo, pull_number: Number(number) });
  assert(pull.merged && pull.merge_commit_sha === sha && pull.base.ref === "main");
  assert(pull.head.sha === head && pull.head.repo.full_name === repository);
  return { jobs, synthetic };
}

async function tested({ github, context, sha }) {
  const { repo } = context;
  assert.equal(context.eventName, "workflow_dispatch");
  assert.equal(context.ref, "refs/heads/main");
  assert.equal(context.sha, sha);
  assert.equal(process.env.GITHUB_RUN_ATTEMPT, "1");
  const { jobs, synthetic } = await pullEvidence({ github, context, sha });
  requireSuite(await jobs("fork-full-tests"), synthetic);
  requireJobs(await jobs("agent-context-budget"), [
    ["Agent context budget", [`Compare fork budget ${synthetic}`]],
  ]);
  requireJobs(await jobs(packaging), [
    ["Select", [`Select package build ${synthetic}`]],
    ["version / version", []],
    ["linux / Build linux-x64", ["Build desktop artifact", `Smoke-test CLI archive ${synthetic}`]],
    ["linux-arm64 / Build linux-arm64", [`Smoke-test CLI archive ${synthetic}`], [linuxArm]],
  ]);
  const { data: main } = await github.rest.git.getRef({ ...repo, ref: "heads/main" });
  assert.equal(main.object.sha, sha, "Main moved");
}

// Tells a push to main whether its pull request already ran the same suite on the same files.
// Anything unproven runs again.
tested.reuse = async ({ github, context, core, suite }) => {
  let reused = false;
  try {
    assert.equal(context.eventName, "push");
    assert.equal(context.ref, "refs/heads/main");
    const { jobs, synthetic } = await pullEvidence({ github, context, sha: context.sha });
    if (suite === "full") requireSuite(await jobs("fork-full-tests"), synthetic);
    else assert.equal(suite, "changes");
    reused = true;
  } catch (error) {
    console.log(`Running the ${suite} suite: ${error.message}`);
  }
  core.setOutput("tested", String(reused));
  return reused;
};

function requireJobs(jobs, expected) {
  const required = new Set(expected.map((args) => requireJob(jobs, ...args)));
  for (const job of jobs) {
    if (!required.has(job)) {
      assert.equal(job.status, "completed");
      assert.equal(job.conclusion, "skipped", `Unexpected job: ${job.name}`);
    }
  }
}

function platforms(sha) {
  return {
    "desktop-linux-x64": [
      [
        "signed-linux / Build linux-x64",
        ["Build desktop artifact", `Smoke-test CLI archive ${sha}`, "Upload WSL runtime"],
      ],
    ],
    "cli-linux-arm64": [
      [
        "signed-linux-arm64 / Build linux-arm64",
        ["Build CLI archive", `Smoke-test CLI archive ${sha}`],
        [linuxArm],
      ],
    ],
    "desktop-mac-arm64": [
      [
        "Build mac-arm64",
        [
          "Check hosted Mac toolchain",
          "Recheck tested main before signing",
          "Import fork macOS signing certificate",
          "Build desktop artifact",
          "Verify macOS certificate pin and run packaged Apple Speech helpers",
          "Smoke-test CLI archive",
          "Remove fork macOS signing keychain",
        ],
        ["macos-26", "xcode-27", ownMac],
      ],
    ],
    "android-apk": [
      [
        "android / Build and sign",
        [
          "Build release APK",
          "Recheck tested main before signing",
          "Sign APK with the fork release key",
          "Verify the APK",
        ],
      ],
      ["android / Emulator test", ["Run the emulator checks", "Require every check to pass"]],
    ],
    "desktop-win-x64": [
      [
        "desktop-win / Build Windows x64 on Linux",
        ["Download WSL runtime from the build's Linux job", "Build"],
      ],
      [
        "desktop-win / Verify on Windows",
        ["Verify packaged natives and CLI archive"],
        ["windows-2025"],
      ],
    ],
  };
}

async function nightly(github, repo, run_id, sha, partial) {
  const actions = github.rest.actions;
  const { data: run } = await actions.getWorkflowRun({ ...repo, run_id });
  assert.equal(String(run.id), String(run_id));
  const jobs = await evidence(github, repo, run, packaging, sha, "workflow_dispatch", partial);
  const setup = [
    ["Select", [`Select package build ${sha}`]],
    [
      "version / version",
      ["Require the tested main revision before signing", "Resolve nightly version"],
    ],
  ];
  requireJob(jobs, ...setup[0]);
  const versionJob = requireJob(jobs, ...setup[1]);
  const prefix = "Record nightly ";
  const records = versionJob.steps.filter((step) => step.name.startsWith(prefix));
  assert.equal(records.length, 1);
  assert(success(records[0]));
  const version = records[0].name.slice(prefix.length);
  assert.match(version, /^\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/);
  const { data } = await actions.listWorkflowRunArtifacts({ ...repo, run_id, per_page: 100 });
  assert.equal(data.total_count, data.artifacts.length, "Truncated artifact list");

  function artifact(name) {
    const matches = data.artifacts.filter((item) => item.name === name);
    assert.equal(matches.length, 1, `Expected one ${name} in run ${run_id}`);
    const { id, digest, expired, expires_at, workflow_run: owner } = matches[0];
    assert(Number.isSafeInteger(id) && id > 0);
    assert.equal(owner.id, run.id);
    assert.equal(owner.head_sha, sha);
    assert.equal(owner.head_branch, "main");
    assert(Number.isSafeInteger(run.repository.id));
    assert.equal(owner.repository_id, run.repository.id);
    assert.equal(owner.head_repository_id, run.repository.id);
    assert.equal(expired, false);
    assert(Date.parse(expires_at) > Date.now(), `Expired ${name}`);
    assert.match(digest, /^sha256:[a-f0-9]{64}$/);
    return { name, run_id: run.id, id, digest };
  }
  return { jobs, setup, version, artifact };
}

function restoreJob({ name, run_id, id, digest }) {
  return [`Restore ${name} from ${run_id}`, [`Verify ${id} ${digest}`, "Upload verified files"]];
}

function requireWsl(jobs, { run_id, id, digest }) {
  requireJob(jobs, "version / version", [
    `Verify WSL source ${run_id} ${id} ${digest}`,
    "Upload WSL runtime",
  ]);
}

// Only original builds count. A third dispatch can use two different producers without
// relying on an intervening copy or extending the life of an expired artifact.
function producer(run, name, required, linuxArchive) {
  for (const args of required) requireJob(run.jobs, ...args);
  const artifact = run.artifact(name);
  if (name === "desktop-win-x64") {
    assert(linuxArchive, "Missing Linux CLI for Windows");
    if (linuxArchive.run_id !== artifact.run_id) {
      requireWsl(run.jobs, linuxArchive);
    }
  }
  return artifact;
}

tested.plan = async ({ github, context, tags, version }) => {
  const { repo, sha } = context;
  const { data } = await github.rest.actions.listWorkflowRuns({
    ...repo,
    workflow_id: `${packaging}.yml`,
    head_sha: sha,
    branch: "main",
    event: "workflow_dispatch",
    status: "completed",
    per_page: 30,
  });
  const candidates = [];
  for (const run of data.workflow_runs) {
    if (!["failure", "cancelled"].includes(run.conclusion) || run.run_attempt !== 1) continue;
    try {
      const source = await nightly(github, repo, run.id, sha, true);
      assert.equal(source.version.split("-")[0], version.split("-")[0]);
      tested.nextRun(tags, `v${source.version}`);
      candidates.push(source);
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      console.log(`Ignoring run ${run.id}: ${error.message}`);
    }
  }
  const reuse = {};
  let resumed;
  for (const [name, required] of Object.entries(platforms(sha))) {
    for (const source of candidates) {
      if (resumed && source.version !== resumed) continue;
      if (!source.jobs.some((job) => job.name === required[0][0] && success(job))) continue;
      try {
        reuse[name] = producer(source, name, required, reuse["desktop-linux-x64"]);
        resumed = source.version;
        break;
      } catch (error) {
        if (!(error instanceof assert.AssertionError)) throw error;
        console.log(`Rebuild ${name}: ${error.message}`);
      }
    }
  }
  return { version: resumed ?? version, reuse: Object.values(reuse) };
};

tested.build = async ({ github, context, sha, run_id, version }) => {
  const { repo } = context;
  const build = await nightly(github, repo, run_id, sha, false);
  assert.equal(build.version, version);
  const required = [...build.setup];
  const sources = new Map();
  const downloads = [];
  let linuxArchive;
  for (const [name, jobs] of Object.entries(platforms(sha))) {
    const current = build.artifact(name);
    const prefix = `Restore ${name} from `;
    const restore = build.jobs.find((job) => job.name.startsWith(prefix));
    let original;
    if (restore) {
      const id = restore.name.slice(prefix.length);
      assert.match(id, /^[1-9]\d*$/);
      if (!sources.has(id)) sources.set(id, await nightly(github, repo, id, sha, true));
      const source = sources.get(id);
      assert.equal(source.version, version);
      original = producer(source, name, jobs, linuxArchive);
      required.push(restoreJob(original));
    } else {
      required.push(...jobs);
      if (name === "desktop-win-x64" && linuxArchive.run_id !== current.run_id) {
        requireWsl(build.jobs, linuxArchive);
      }
    }
    if (name === "desktop-linux-x64") linuxArchive = original ?? current;
    downloads.push({ current, original });
  }
  requireJobs(build.jobs, required);
  return downloads;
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
