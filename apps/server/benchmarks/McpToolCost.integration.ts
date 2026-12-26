/** Run with node apps/server/benchmarks/McpToolCost.integration.ts. No provider processes or network. */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as References from "effect/References";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- the benchmark calls tools registered by McpHttpServer and registers none.
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";

import * as McpToolkitSupport from "../testkit/McpToolkitSupport.ts";
import * as Fixture from "../testkit/PersistenceFixtures.ts";
import { advertisedJsonSchema } from "../src/mcp/advertisedJsonSchema.ts";
import * as McpHttpServer from "../src/mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../src/mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../src/mcp/toolkits/attachment/tools.ts";
import { DeviceToolkit } from "../src/mcp/toolkits/device/tools.ts";
import { EnvironmentToolkit } from "../src/mcp/toolkits/environment/tools.ts";
import { FeedbackToolkit } from "../src/mcp/toolkits/feedback/tools.ts";
import { HomeToolkit } from "../src/mcp/toolkits/home/tools.ts";
import { HtmlToolkit } from "../src/mcp/toolkits/html/tools.ts";
import { IssuesToolkit } from "../src/mcp/toolkits/issues/tools.ts";
import { MessageToolkit } from "../src/mcp/toolkits/message/tools.ts";
import { OrchestratorToolkit } from "../src/mcp/toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "../src/mcp/toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "../src/mcp/toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "../src/mcp/toolkits/project/tools.ts";
import { PullRequestsToolkit } from "../src/mcp/toolkits/pullRequests/tools.ts";
import { ThemeToolkit } from "../src/mcp/toolkits/theme/tools.ts";
import { ThreadToolkit } from "../src/mcp/toolkits/thread/tools.ts";
import { WorkflowToolkit } from "../src/mcp/toolkits/workflow/tools.ts";
import { WorktreeToolkit } from "../src/mcp/toolkits/worktree/tools.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistryMock from "../src/provider/testUtils/providerRegistryMock.ts";

const providers = Array.from({ length: 6 }, (_, i): ServerProvider => ({
  instanceId:
    i === 0 ? Fixture.TEST_PROVIDER_INSTANCE_ID : ProviderInstanceId.make(`provider-${i}`),
  driver: Fixture.TEST_PROVIDER_DRIVER,
  enabled: true,
  installed: true,
  version: "1",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: Array.from({ length: 12 }, (_, j) => ({
    slug: j === 0 ? Fixture.TEST_MODEL_SELECTION.model : `model-${j}`,
    name: `Model ${j}`,
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select",
          options: ["low", "medium", "high", "xhigh"].map((id) => ({
            id,
            label: id,
            isDefault: id === (j === 2 ? "high" : "medium"),
          })),
        },
        {
          id: "serviceTier",
          label: "Tier",
          type: "select",
          options: ["default", "priority"].map((id) => ({ id, label: id })),
        },
        { id: "fastMode", label: "Fast", type: "boolean" },
      ],
    },
  })),
  slashCommands: [],
  skills: [],
}));
export const benchmarkLayer = McpHttpServer.layerOrchestratorToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(
    McpToolkitSupport.makeMcpTestBaseLayer({
      adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(
        providers.map(({ instanceId, driver }) =>
          McpToolkitSupport.makeScriptedProviderAdapter({
            instanceId,
            driver,
            model: Fixture.TEST_MODEL_SELECTION.model,
            cwd: process.cwd(),
            capabilities: CodexProviderCapabilities,
            turns: [],
          }),
        ),
      ),
      providerRegistry: ProviderRegistryMock.layer(providers),
    }),
  ),
);

const clientInfo = { name: "benchmark", version: "1" };
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo,
  initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
  getClient: Effect.die("No client requests"),
});
const id = (index: number) =>
  ThreadId.make(`00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
const session = "00000000-0000-4000-8000-000000000123";
const caller: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("00000000-0000-4000-8000-000000000321"),
  requestNamespace: session,
  thread: {
    threadId: id(0),
    providerSessionId: session,
    providerInstanceId: Fixture.TEST_PROVIDER_INSTANCE_ID,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const seed = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  for (let i = 0; i < 20; i++) {
    const threadId = id(i);
    const now = DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, i));
    const thread = Fixture.makeThread(threadId, now, {
      projectId: ProjectId.make("project-1"),
      title: `${i} ${"abcdefghijklmnopqrstuvwx ".repeat(6)}`.trim(),
    });
    const run = Fixture.makeRun(threadId, RunId.make(`run:${threadId}`), now, {
      rootNodeId: NodeId.make(`node:${threadId}`),
      status: i === 0 ? "running" : "completed",
    });
    const events: OrchestrationV2DomainEvent[] = [
      Fixture.threadCreatedEvent(threadId, thread),
      Fixture.runEvent(run.id, "run.created", run),
    ];
    events.push(
      Fixture.nodeUpdatedEvent(
        run.rootNodeId!,
        Fixture.makeNode(threadId, run.rootNodeId!, now, {
          runId: run.id,
          kind: "root_turn",
          status: run.status === "running" ? "running" : "completed",
        }),
      ),
    );
    for (let j = 0; j < (i === 1 ? 2000 : 10); j++) {
      const messageId = MessageId.make(`message:${threadId}:${j}`);
      const text = "abcdefghij ".repeat(60);
      const message = Fixture.makeMessage(threadId, messageId, now, { runId: run.id, text });
      const item = Fixture.makeTurnItem(threadId, TurnItemId.make(`item:${threadId}:${j}`), now, {
        type: "assistant_message",
        messageId,
        text,
        streaming: false,
        runId: run.id,
        ordinal: j + 1,
      });
      events.push(
        Fixture.messageUpdatedEvent(messageId, message),
        Fixture.turnItemUpdatedEvent(item.id, item),
      );
    }
    yield* sink.write({ events });
  }
});

// Same name, description and input schema as AgentContextBudget, before provider-specific deferral.
function toolList() {
  const tools: Tool.Any[] = [
    AttachmentToolkit,
    DeviceToolkit,
    EnvironmentToolkit,
    FeedbackToolkit,
    HomeToolkit,
    HtmlToolkit,
    IssuesToolkit,
    MessageToolkit,
    OrchestratorToolkit,
    PreviewToolkit,
    PreviewControlsToolkit,
    ProjectToolkit,
    PullRequestsToolkit,
    ThemeToolkit,
    ThreadToolkit,
    WorkflowToolkit,
    WorktreeToolkit,
  ].flatMap((toolkit) => Object.values(toolkit.tools));
  return tools
    .filter((tool) => {
      const enabled = Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen);
      return (
        enabled !== McpInvocationContext.hiddenFromThreads &&
        enabled !== McpInvocationContext.linkedCallersOnly
      );
    })
    .map((tool) => ({
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: advertisedJsonSchema(tool),
    }));
}

const jsonBytes = (data: unknown) => Buffer.byteLength(JSON.stringify(data));
const size = (bytes: number) => ({ bytes, estimatedTokens: Math.ceil(bytes / 4) });
const median = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  return (
    (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2
  );
};

function timer() {
  const cpu = process.cpuUsage();
  const start = performance.now();
  return () => {
    const ms = performance.now() - start;
    const { user, system } = process.cpuUsage(cpu);
    return { ms, cpuMs: (user + system) / 1000 };
  };
}

type Sample = { bytes: number; ms: number; cpuMs: number };

export const makeToolCaller = Effect.gen(function* () {
  yield* seed;
  const server = yield* McpServer.McpServer;
  return Effect.fnUntraced(function* (name: string, args: Record<string, unknown>) {
    const stop = timer();
    const result = yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    const timing = stop();
    const block = result.content[0];
    if (result.isError || block?.type !== "text" || !result.structuredContent) {
      throw new Error(`${name} failed: ${block?.type === "text" ? block.text : "missing text"}`);
    }
    return {
      bytes: Buffer.byteLength(block.text),
      ...timing,
      data: result.structuredContent as Record<string, unknown>,
    };
  });
});

export const measure = Effect.gen(function* () {
  const run = yield* makeToolCaller;
  const samples = new Map<string, Sample[]>();
  const catalog = toolList();
  const record = (name: string, sample: Sample) => {
    const rows = samples.get(name) ?? [];
    rows.push(sample);
    samples.set(name, rows);
  };
  const startedAt = DateTime.formatIso(yield* DateTime.now);
  for (let round = -1; round < 12; round++) {
    const call = Effect.fnUntraced(function* (name: string, args: Record<string, unknown>) {
      const { data, ...sample } = yield* run(name, args);
      if (round >= 0) record(name, sample);
      return data;
    });
    const stop = timer();
    const catalogBytes = jsonBytes(catalog);
    if (round >= 0) record("tools/list", { bytes: catalogBytes, ...stop() });
    const listed = yield* call("t3_thread_list", { limit: 20, includeSubagents: false });
    const read = yield* call("t3_thread_read", { threadId: id(1) });
    const capabilities = yield* call("orchestrator_capabilities", {});
    const task = yield* call("delegate_task", { task: "x".repeat(60) });
    const status = yield* call("task_status", { taskId: task.taskId });
    const sent = yield* call("t3_thread_send", {
      threadId: id(round + 3),
      message: "x".repeat(60),
    });
    if (
      !Array.isArray(listed.threads) ||
      listed.threads.length !== 20 ||
      !Array.isArray(read.items) ||
      read.items.length !== 10 ||
      read.earlierPosition !== 1990 ||
      !Array.isArray(capabilities.providers) ||
      capabilities.providers.length !== providers.length ||
      !task.childThreadId ||
      !task.taskId ||
      status.taskId !== task.taskId ||
      !sent.runId ||
      sent.threadId !== id(round + 3)
    ) {
      throw new Error(
        "Unexpected MCP result. Check the workload and cursors before comparing runs.",
      );
    }
  }
  return {
    startedAt,
    method:
      "UTF-8 text bytes / 4, one warmup, in-process callTool wall and process CPU ms, tools/list JSON serialization only",
    tools: catalog.length,
    results: Object.fromEntries(
      [...samples].map(([name, rows]) => {
        const times = rows.map((row) => row.ms);
        const cpu = rows.map((row) => row.cpuMs);
        return [
          name,
          {
            ...size(median(rows.map((row) => row.bytes))),
            medianMs: median(times),
            worstMs: Math.max(...times),
            medianCpuMs: median(cpu),
            worstCpuMs: Math.max(...cpu),
            runs: rows.length,
            samples: rows.map((row) => ({ ...row, ...size(row.bytes) })),
          },
        ];
      }),
    ),
  };
}).pipe(Effect.provide(benchmarkLayer), Effect.provideService(References.MinimumLogLevel, "Error"));

if (import.meta.main)
  measure.pipe(
    Effect.flatMap((result) => Console.log(JSON.stringify(result))),
    NodeRuntime.runMain,
  );
