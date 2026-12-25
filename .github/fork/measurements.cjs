const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const report = require("../scripts/thread-transfer-report.cjs");

const directory = process.argv[2];
const transfer = report.readResult(directory);
const wire = report.readWireBenchmark(directory);
const client = report.readClientWireBenchmark(directory);
const scenarios = path.join(directory, "thread-transfer-scenarios.json");
const stat = fs.lstatSync(scenarios);
assert(stat.isFile() && stat.size <= 65536, "Invalid transfer scenarios");
const rows = report.validateScenarios(JSON.parse(fs.readFileSync(scenarios, "utf8")));
assert(transfer && wire && client, "Missing transfer measurements");
assert.deepEqual(transfer.scenario, {
  id: "thread-transfer-v2",
  historyTurns: 10,
  historyCommandToolsPerTurn: 5,
  historyMcpResultBytes: 900_000,
  measuredCommandTools: 20,
  measuredMcpResultBytes: 1_100_000,
});

function http(bytes, count) {
  return { "HTTP decoded": bytes, rows: count };
}

function socket(bytes, count) {
  return { "WebSocket decoded": bytes, "WebSocket messages": count };
}

const inventory = {
  "short turn resume": socket(13_000, 1),
  "long turn running, cold open": http(115_000, 76),
  "long turn running, history page": http(1_250_000, 845),
  "long turn finished, cold open": http(100_000, 35),
  "long turn finished, socket cold open": { ...socket(100_000, 1), rows: 35 },
  "long turn finished, work page": http(240_000, 150),
  "idle thread resume": socket(200, 1),
  "fleet shell snapshot": http(55_000, 27),
  "fleet shell subscribe": socket(200, 1),
  "fleet shell resume check": http(100, 0),
  "stale shell reload": http(55_000, 27),
  "stale shell resume": socket(400, 2),
  "long gap shell resume check": http(100, 0),
  "long gap shell resume": socket(2_250, 2),
  "stale todo list cold open": {
    ...http(85_000, 76),
    nodes: 4,
    subagents: 4,
    plans: 2,
    providerTurns: 2,
    checkpoints: 2,
  },
};

function within(observed, ceiling) {
  for (const [metric, limit] of Object.entries(ceiling)) {
    assert(observed[metric] <= limit, `${metric}: ${observed[metric]} exceeds ${limit}`);
  }
}

for (const [provider, { observed, ceiling }] of Object.entries(transfer.providers)) {
  assert.deepEqual(ceiling, {
    totalWireBytes: 7_000,
    threadSnapshotWireBytes: 5_000,
    measuredTurnWebSocketWireBytes: 2_000,
    measuredTurnWebSocketDecodedBytes: 25_000,
    measuredTurnWebSocketMessages: 8,
  });
  assert(
    Object.values(observed).every((value) => value > 0),
    `Empty ${provider} measurement`,
  );
  assert.equal(
    observed.totalWireBytes,
    observed.threadSnapshotWireBytes + observed.measuredTurnWebSocketWireBytes,
  );
  within(observed, ceiling);
  const expected = structuredClone(inventory);
  for (const row of rows.providers[provider]) {
    const { phase, metric, unit } = row;
    assert(Object.hasOwn(expected, phase) && Object.hasOwn(expected[phase], metric));
    assert.equal(unit, metric.endsWith(" decoded") ? "bytes" : "count");
    assert.equal(row.ceiling, expected[phase][metric]);
    assert(row.observed <= row.ceiling, metric);
    if (unit === "bytes" || metric === "WebSocket messages") assert(row.observed > 0, phase);
    delete expected[phase][metric];
    if (!Object.keys(expected[phase]).length) delete expected[phase];
  }
  assert.deepEqual(expected, {}, `Incomplete ${provider} scenarios`);
  function reading(phase, metric = "rows") {
    return rows.providers[provider].find((row) => row.phase === phase && row.metric === metric)
      .observed;
  }
  assert.equal(
    reading("long turn finished, socket cold open"),
    reading("long turn finished, cold open"),
  );
  assert.equal(reading("stale shell reload"), reading("fleet shell snapshot"));
  assert(reading("stale todo list cold open", "checkpoints") > 0);
  assert(reading("stale todo list cold open", "subagents") >= 2);
}

const weights = {
  "cold-connect-config": 1,
  "thread-open-paging": 3,
  "active-streaming-ws": 6,
  "reconnect-resume": 2,
  "terminal-vcs-diff-sse": 2,
  "telemetry-diagnostics": 2,
};
const wireSchema = {
  "config-cold-open": ["cold-connect-config", "ws", [6050, 41200], [41200, 41200]],
  "config-late-discovery": ["cold-connect-config", "ws", [15200, 122000], [122000, 122000]],
  "config-provider-refresh": ["cold-connect-config", "ws", [300, 1600], [1600, 1600]],
  "settings-single-field-edit": ["cold-connect-config", "ws", [350, 7900], [7900, 7900]],
  "server-lifecycle-subscribe": ["cold-connect-config", "ws", [650, 1100], [1150, 1100]],
  "shell-snapshot-cold": ["cold-connect-config", "http-get", [2900, 50500], [51000, 50500]],
  "shell-snapshot-conditional": ["cold-connect-config", "http-get", [2900, 50500], [51000, 50500]],
  "shell-live-updates": ["cold-connect-config", "ws", [1050, 9600], [9700, 9600]],
  "thread-folded-cold-open": ["thread-open-paging", "http-get", [25500, 428000], [429000, 428000]],
  "thread-folded-socket-open": ["thread-open-paging", "ws", [25000, 429000], [429000, 429000]],
  "thread-running-cold-open": ["thread-open-paging", "http-get", [10900, 169000], [169500, 169000]],
  "thread-history-page": ["thread-open-paging", "http-get", [50000, 980000], [980000, 980000]],
  "thread-work-page": ["thread-open-paging", "http-get", [11400, 238000], [238000, 238000]],
  "message-dispatch-tx": ["active-streaming-ws", "ws", [1100, 3400], [3400, 3400]],
  "turn-streaming-chunks": ["active-streaming-ws", "ws", [4100, 133500], [134000, 133500]],
  "command-output-stream": ["active-streaming-ws", "ws", [1000, 5900], [6100, 5900]],
  "ws-control-and-activity-tx": ["active-streaming-ws", "ws", [1150, 4600], [4700, 4600]],
  "shell-resume-check": ["reconnect-resume", "http-get", [500, 100], [500, 100]],
  "config-reconnect-unchanged": ["reconnect-resume", "ws", [900, 1550], [1550, 1550]],
  "resume-idle-thread": ["reconnect-resume", "ws", [500, 750], [750, 750]],
  "resume-short-turn": ["reconnect-resume", "ws", [1450, 12200], [12200, 12200]],
  "terminal-burst-and-reattach": ["terminal-vcs-diff-sse", "ws", [4200, 26000], [26500, 26000]],
  "vcs-status-stream": ["terminal-vcs-diff-sse", "ws", [1350, 12300], [12400, 12300]],
  "review-diff-preview": ["terminal-vcs-diff-sse", "ws", [2400, 66500], [66500, 66500]],
  "projects-list-entries": ["terminal-vcs-diff-sse", "ws", [650, 6700], [6700, 6700]],
  "pr-diff-http": ["terminal-vcs-diff-sse", "http-post", [1650, 27000], [27500, 27000]],
  "sse-event-stream": ["terminal-vcs-diff-sse", "http-sse", [22000, 20000], [20500, 20000]],
  "telemetry-history-poll": ["telemetry-diagnostics", "ws", [2950, 43800], [43800, 43800]],
};
const clientSchema = {
  "lifecycle-subscriptions-on-connect": ["count", 3],
  "diff-patch-refetches-on-unchanged-preview": ["count", 5],
  "command-unbounded-projection-prefetches": ["count", 2],
  "ws-client-acks-per-50-chunks": ["count", 50],
  "ws-client-ack-payload-bytes-per-50-chunks": ["bytes", 1550],
  "thread-visit-dispatches-per-60s-stream": ["count", 7],
  "pr-unrelated-refresh-refetches": ["count", 0],
  "gitlab-linked-issue-reads": ["count", 2],
  "thread-link-lookups-per-message": ["count", 1],
};

for (const { mode, composite, buckets } of Object.values(wire.modes)) {
  assert.deepEqual(composite.ceiling, {
    totalWireBytes: mode === "remote" ? 488_500 : 8_350_000,
    totalDecodedBytes: 8_330_000,
  });
  assert(composite.totalWireBytes > 0 && composite.totalDecodedBytes > 0);
  within(composite, composite.ceiling);
  assert.equal(buckets.length, Object.keys(weights).length);
  for (const bucket of buckets) {
    assert.equal(bucket.weight, weights[bucket.id]);
    for (const scenario of bucket.scenarios) {
      const [group, transport, remote, uncompressed] = wireSchema[scenario.id];
      assert.equal(bucket.id, group);
      assert.equal(scenario.transport, transport);
      assert(scenario.rxWireBytes > 0 && scenario.txWireBytes > 0, scenario.id);
      const [totalWireBytes, totalDecodedBytes] = mode === "remote" ? remote : uncompressed;
      assert.deepEqual(scenario.ceiling, { totalWireBytes, totalDecodedBytes });
      within(scenario, scenario.ceiling);
    }
  }
}
const { remote, uncompressed } = wire.modes;
assert(remote.composite.totalWireBytes < uncompressed.composite.totalWireBytes);
assert.equal(client.metrics.length, Object.keys(clientSchema).length);
assert(client.metrics.some((metric) => metric.observed > 0));
for (const metric of client.metrics) {
  assert.deepEqual([metric.unit, metric.ceiling], clientSchema[metric.id]);
  assert(metric.observed <= metric.ceiling, metric.id);
}
