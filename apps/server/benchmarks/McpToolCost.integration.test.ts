import { expect, it } from "@effect/vitest";
import {
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpThreadListResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { benchmarkLayer, makeToolCaller, measure } from "./McpToolCost.integration.ts";
import budget from "../src/provider/agentContextBudget.json" with { type: "json" };

it.live("bounds agent text for 20 threads, a long history and six model catalogs", () =>
  Effect.gen(function* () {
    const { results } = yield* measure;
    expect(results["tools/list"]?.bytes).toBe(budget.mcpToolListJsonBytes);
    for (const [name, limit] of Object.entries({
      t3_thread_list: 8500,
      t3_thread_read: 10500,
      orchestrator_capabilities: 8500,
    })) {
      const bytes = results[name]!.samples.map((sample) => sample.bytes);
      expect(Math.max(...bytes), name).toBeLessThanOrEqual(limit);
    }
  }),
);

it.live("can expand every preview and resolves model options only within a provider", () =>
  Effect.gen(function* () {
    const call = yield* makeToolCaller;
    const list = Schema.decodeUnknownEffect(OrchestratorMcpThreadListResult);
    const short = yield* list((yield* call("t3_thread_list", { limit: 5 })).data);
    const full = yield* list((yield* call("t3_thread_list", { limit: 5, full: true })).data);
    expect(short.note).toContain("full:true");
    expect(short.nextCursor).toBe(5);
    expect(full.nextCursor).toBe(short.nextCursor);
    expect(full.note).toBeUndefined();
    for (const [index, row] of short.threads.entries()) {
      const original = full.threads[index]!;
      expect(row.threadId).toBe(original.threadId);
      expect(row.title).toBe(original.title.slice(0, 93).trimEnd() + "...");
      expect(row.latestRunId).toBeUndefined();
      expect(original.latestRunId).toBeTruthy();
      expect(original.itemCount).toBeGreaterThan(0);
    }

    const capabilities = Schema.decodeUnknownEffect(OrchestratorMcpCapabilitiesResult);
    const compact = yield* capabilities((yield* call("orchestrator_capabilities", {})).data);
    const expanded = yield* capabilities(
      (yield* call("orchestrator_capabilities", { full: true })).data,
    );
    expect(compact.note).toContain("full:true");
    expect(expanded.note).toBeUndefined();
    for (const [index, provider] of compact.providers.entries()) {
      expect(provider.models[1]?.optionsFrom).toBe(provider.models[0]?.id);
      // The third model has the same choices but a different default.
      expect(provider.models[2]?.options).toBeDefined();
      const models = provider.models.map(({ optionsFrom, ...model }) =>
        optionsFrom === undefined
          ? model
          : { ...model, options: provider.models.find(({ id }) => id === optionsFrom)?.options },
      );
      expect(models).toEqual(expanded.providers[index]!.models);
    }
  }).pipe(Effect.provide(benchmarkLayer)),
);
