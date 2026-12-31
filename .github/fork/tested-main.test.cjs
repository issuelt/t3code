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
  job("Test Packages", ["Test"]),
  ...[1, 2, 3, 4].map((n) => job(`Test Web ${n}`, ["Test", "Require a passing Web report"])),
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) =>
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
  for (const name of ["Select", "Test Mobile", "Test Packages", "Test Server 9"]) {
    const missing = suite().filter((item) => item.name !== name);
    assert.equal(await reuse("full", { runs: full(missing) }), false, name);
    for (const conclusion of ["failure", "cancelled", "skipped"]) {
      const jobs = suite().map((item) => (item.name === name ? { ...item, conclusion } : item));
      assert.equal(await reuse("full", { runs: full(jobs) }), false, `${name}: ${conclusion}`);
    }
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

const nightlyVersion = "1.2.3-nightly.20261225.41";
const linux = "desktop-linux-x64";
const linuxArm = "cli-linux-arm64";
const mac = "desktop-mac-arm64";
const windows = "desktop-win-x64";
const android = "android-apk";

function nightly(id, missing = []) {
  const repository = { id: 11, full_name: "issuelt/t3code", private: false };
  const run = {
    id,
    name: "Issuelt Nightly Package",
    path: ".github/workflows/fork-nightly-package.yml",
    event: "workflow_dispatch",
    status: "completed",
    conclusion: missing.length ? "failure" : "success",
    run_attempt: 1,
    head_sha: sha,
    head_branch: "main",
    repository,
    head_repository: repository,
  };
  const builds = {
    [linux]: [
      job("signed-linux / Build linux-x64", [
        "Build desktop artifact",
        `Smoke-test CLI archive ${sha}`,
        "Upload WSL runtime",
      ]),
    ],
    [linuxArm]: [
      {
        ...job("signed-linux-arm64 / Build linux-arm64", [
          "Build CLI archive",
          `Smoke-test CLI archive ${sha}`,
        ]),
        labels: ["ubuntu-24.04-arm"],
      },
    ],
    [mac]: [
      {
        ...job("Build mac-arm64", [
          "Check hosted Mac toolchain",
          "Recheck tested main before signing",
          "Import fork macOS signing certificate",
          "Build desktop artifact",
          "Verify macOS certificate pin and run packaged Apple Speech helpers",
          "Smoke-test CLI archive",
          "Remove fork macOS signing keychain",
        ]),
        labels: ["macos-26"],
      },
    ],
    [android]: [
      job("android / Build and sign", [
        "Build release APK",
        "Recheck tested main before signing",
        "Sign APK with the fork release key",
        "Verify the APK",
      ]),
      job("android / Emulator test", ["Run the emulator checks", "Require every check to pass"]),
    ],
    [windows]: [
      job("desktop-win / Build Windows x64 on Linux", [
        "Download WSL runtime from the build's Linux job",
        "Build",
      ]),
      {
        ...job("desktop-win / Verify on Windows", ["Verify packaged natives and CLI archive"]),
        labels: ["windows-2025"],
      },
    ],
  };
  for (const name of missing) builds[name][0].conclusion = "cancelled";
  const jobs = [
    job("Select", [`Select package build ${sha}`]),
    job("version / version", [
      "Require the tested main revision before signing",
      "Resolve nightly version",
      `Record nightly ${nightlyVersion}`,
    ]),
    ...Object.values(builds).flat(),
  ];
  const artifacts = Object.keys(builds)
    .filter((name) => !missing.includes(name))
    .map((name, index) => ({
      id: id * 100 + index,
      name,
      digest: `sha256:${String(index).repeat(64)}`,
      expired: false,
      expires_at: "2099-01-01T00:00:00Z",
      workflow_run: {
        id,
        head_sha: sha,
        head_branch: "main",
        repository_id: 11,
        head_repository_id: 11,
      },
    }));
  return { run, builds, jobs, artifacts };
}

function restore(target, source, names) {
  for (const name of names) {
    for (const item of target.builds[name]) item.conclusion = "skipped";
    const { id, digest } = source.artifacts.find((artifact) => artifact.name === name);
    target.jobs.push(
      job(`Restore ${name} from ${source.run.id}`, [
        `Verify ${id} ${digest}`,
        "Upload verified files",
      ]),
    );
    if (name === linux && !names.includes(windows)) {
      target.jobs[1].steps.push(
        ...job("", [`Verify WSL source ${source.run.id} ${id} ${digest}`, "Upload WSL runtime"])
          .steps,
      );
    }
  }
}

function releases(...runs) {
  const byId = (run_id) => runs.find(({ run }) => String(run.id) === String(run_id));
  const github = {
    request: async (_route, { run_id, attempt_number }) => {
      assert.equal(attempt_number, 1);
      const jobs = byId(run_id).jobs.map((item) => ({
        run_id: Number(run_id),
        run_attempt: 1,
        ...item,
      }));
      return { data: { jobs, total_count: jobs.length } };
    },
    rest: {
      actions: {
        getWorkflowRun: async ({ run_id }) => ({ data: byId(run_id).run }),
        listWorkflowRuns: async () => ({ data: { workflow_runs: runs.map(({ run }) => run) } }),
        listWorkflowRunArtifacts: async ({ run_id }) => {
          const { artifacts } = byId(run_id);
          return { data: { artifacts, total_count: artifacts.length } };
        },
      },
    },
  };
  return {
    plan: (tags = []) =>
      tested.plan({ github, context, tags, version: "1.2.3-nightly.20261226.42" }),
    check: () => tested.build({ github, context, sha, version: nightlyVersion, run_id: "9" }),
  };
}

test("a dispatch after a Mac shortage keeps the version and every completed platform", async () => {
  const first = nightly(1, [mac]);
  const second = nightly(9);
  const { plan, check } = releases(second, first);
  assert.equal((await check()).filter((item) => item.original).length, 0);
  const { version, reuse } = await plan();
  assert.equal(version, nightlyVersion);
  const saved = [linux, linuxArm, android, windows];
  assert.deepEqual(
    reuse.map((item) => item.name),
    saved,
  );
  restore(second, first, saved);
  const checked = await check();
  assert.deepEqual(
    checked.flatMap((item) => item.original ?? []),
    reuse,
  );
  assert.deepEqual((await plan([`v${nightlyVersion}`])).reuse, []);
});

test("only a single approved Arm64 Mac can build or supply the nightly", async () => {
  for (const label of ["macos-26", "xcode-27"]) {
    const source = nightly(1, [android]);
    source.builds[mac][0].labels = [label];
    const current = nightly(9);
    current.builds[mac][0].labels = [label];
    const { plan, check } = releases(current, source);
    await check();
    assert((await plan()).reuse.some((item) => item.name === mac));
    restore(current, source, [mac]);
    await check();
    source.builds[mac][0].runner_group_name = "Default";
    assert(!(await plan()).reuse.some((item) => item.name === mac));
    await assert.rejects(check(), /Unexpected runner group/);
  }

  const current = nightly(9);
  const { check } = releases(current);
  for (const labels of [
    ["macos-15"],
    ["macos-26-intel"],
    ["xcode-27-xlarge"],
    ["macos-26", "xcode-27"],
    [],
  ]) {
    current.builds[mac][0].labels = labels;
    await assert.rejects(check(), /Unexpected runner/);
  }
  // The maintainer's one-job runner sits in the Default group, and only the Mac build may use it.
  current.builds[mac][0].labels = ["t3-fork-mac"];
  await assert.rejects(check(), /Unexpected runner group/);
  current.builds[mac][0].runner_group_name = "Default";
  await check();
  current.builds[linux][0].labels = ["t3-fork-mac"];
  current.builds[linux][0].runner_group_name = "Default";
  await assert.rejects(check(), /Unexpected runner/);
  current.builds[linux][0].labels = ["ubuntu-24.04"];
  current.builds[linux][0].runner_group_name = "GitHub Actions";
  current.builds[mac][0].labels = ["xcode-27"];
  current.builds[mac][0].runner_group_name = "GitHub Actions";
  current.builds[mac][0].steps[0].conclusion = "skipped";
  await assert.rejects(check(), /Check hosted Mac toolchain/);
});

test("promotion independently rejects foreign, stale or incomplete evidence", async () => {
  for (const [reason, change] of Object.entries({
    commit: (source) => {
      source.run.head_sha = other;
    },
    branch: (source) => {
      source.run.head_branch = "other";
    },
    event: (source) => {
      source.run.event = "pull_request";
    },
    workflow: (source) => {
      source.run.path = ".github/workflows/other.yml";
    },
    repository: (source) => {
      source.run.head_repository = { full_name: "another/t3code" };
    },
    version: (source) => {
      source.jobs[1].steps[2].name = "Record nightly 1.2.3-nightly.20261225.40";
    },
    attempt: (source) => {
      source.run.run_attempt = 2;
    },
    jobAttempt: (source) => {
      source.jobs[0].run_attempt = 2;
    },
    expired: (source) => {
      source.artifacts[0].expired = true;
    },
    expiry: (source) => {
      source.artifacts[0].expires_at = "2000-01-01T00:00:00Z";
    },
    owner: (source) => {
      source.artifacts[0].workflow_run.id = 9;
    },
    digest: (source) => {
      source.artifacts[0].digest = `sha256:${"f".repeat(64)}`;
    },
    missing: (source) => {
      source.artifacts.shift();
    },
    duplicate: (source) => {
      source.artifacts.push(source.artifacts[0]);
    },
    windows: (source) => {
      source.builds[windows][1].conclusion = "failure";
    },
    emulator: (source) => {
      source.builds[android][1].steps.pop();
    },
    armRunner: (source) => {
      source.builds[linuxArm][0].labels = ["ubuntu-24.04"];
    },
    armSmokeTest: (source) => {
      source.builds[linuxArm][0].steps.pop();
    },
    signing: (source) => {
      source.builds[android][0].steps[2].conclusion = "skipped";
    },
    runner: (source) => {
      source.builds[linux][0].runner_group_name = "Default";
    },
    mac: (_, final) => {
      final.builds[mac][0].steps.find((step) => step.name.includes("Apple Speech")).conclusion =
        "skipped";
    },
    extra: (_, final) => {
      final.jobs.push(job("other", []));
    },
    inspectedAttempt: (_, final) => {
      final.run.run_attempt = 2;
    },
    inspectedFile: (_, final) => {
      final.artifacts[0].expired = true;
    },
  })) {
    const source = nightly(1, [mac]);
    const final = nightly(9);
    restore(final, source, [linux, linuxArm, android, windows]);
    change(source, final);
    await assert.rejects(releases(final, source).check(), assert.AssertionError, reason);
  }
});

test("a third dispatch takes only original builds and preserves the Linux CLI used on Windows", async () => {
  const first = nightly(1, [mac, windows]);
  const second = nightly(2, [mac]);
  restore(second, first, [linux, linuxArm, android]);
  const final = nightly(9);
  restore(final, first, [linux, linuxArm, android]);
  restore(final, second, [windows]);
  const { plan, check } = releases(final, second, first);
  const { reuse } = await plan();
  assert.deepEqual(
    reuse.map((item) => item.run_id),
    [1, 1, 1, 2],
  );
  assert.deepEqual(
    (await check()).flatMap((item) => item.original ?? []),
    reuse,
  );
  second.jobs[1].steps.pop();
  await assert.rejects(check(), /Upload WSL runtime/);
  assert.equal(
    (await plan()).reuse.some((item) => item.name === windows),
    false,
  );
});

test("missing verification or stale files rebuild only the affected platforms", async () => {
  const first = nightly(1);
  first.run.conclusion = "failure";
  first.builds[android][1].conclusion = "failure";
  first.artifacts.find((item) => item.name === windows).expired = true;
  const { plan } = releases(first);
  assert.deepEqual(
    (await plan()).reuse.map((item) => item.name),
    [linux, linuxArm, mac],
  );
  first.run.run_attempt = 2;
  assert.deepEqual((await plan()).reuse, []);
});

test("the archive gate checks both GitHub digests and the contents of repacked files", () => {
  require("node:child_process").execFileSync(
    "python3",
    ["-B", "-P", "-s", "stage-nightly.test.py"],
    {
      cwd: __dirname,
    },
  );
});
