#!/usr/bin/env node
// Compare the IndexedDB adapter at a git ref with the checkout, using the same runtime for both.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { chromium, type BrowserContext } from "playwright";
import { build } from "vite";

import type * as Workload from "./shellCacheWorkload.ts";

declare const shellBench: typeof Workload;

const bundle = (source?: string) => Effect.promise(async () => {
  const output = await build({
    configFile: false,
    logLevel: "error",
    plugins: [{
      name: "shell-cache-base",
      enforce: "pre",
      load: (id) => id.endsWith("/apps/web/src/connection/storage.ts") ? source : undefined,
    }],
    build: {
      lib: { entry: `${import.meta.dirname}/shellCacheWorkload.ts`, name: "shellBench", formats: ["iife"] },
      write: false,
      target: "esnext",
    },
  });
  const result = Array.isArray(output) ? output[0] : output;
  if (!result || !("output" in result)) throw new Error("Missing browser bundle");
  return result.output[0].code;
});

interface TraceEvent {
  name: string;
  pid: number;
  tid: number;
  ts: number;
  dur: number;
  tdur: number;
}

async function measure(context: BrowserContext, code: string) {
  const page = await context.newPage();
  try {
    await page.goto("https://benchmark.invalid/");
    await page.addScriptTag({ content: code });
    const session = await context.newCDPSession(page);
    const events: TraceEvent[] = [];
    session.on("Tracing.dataCollected", ({ value }) => events.push(...value));
    await session.send("Tracing.start", { categories: "-*,toplevel,blink.user_timing" });
    const { saves, readMs } = await page.evaluate(() => shellBench.run());
    const complete = new Promise<void>((resolve) => session.once("Tracing.tracingComplete", () => resolve()));
    await session.send("Tracing.end");
    await complete;
    const starts = events.filter((e) => e.name === "shell-start");
    const ends = events.filter((e) => e.name === "shell-end");
    // The workload yields on both sides of each save so the tasks contain no fixture generation.
    const samples = saves.map((save, i) => {
      const start = starts[i]!;
      const end = ends[i]!;
      const tasks = events.filter((e) => e.name === "RunTask" && e.pid === start.pid && e.tid === start.tid &&
        e.ts < end.ts && e.ts + e.dur > start.ts);
      const cpuMs = tasks.reduce((sum, e) => sum + e.tdur, 0) / 1000;
      if (!(cpuMs > 0)) throw new Error("Missing renderer thread ticks");
      return { ...save, cpuMs, blockMs: Math.max(...tasks.map((e) => e.dur)) / 1000, elapsedMs: (end.ts - start.ts) / 1000 };
    });
    return { bytes: saves.reduce((sum, s) => sum + s.bytes, 0), readMs, samples };
  } finally {
    await page.close();
  }
}

function stats(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return { n: sorted.length, min: sorted[0], median: (sorted[mid]! + sorted[sorted.length - 1 - mid]!) / 2, max: sorted.at(-1) };
}

export const benchmark = Effect.fn("shellCache.benchmark")(function* (base: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const source = yield* spawner.string(ChildProcess.make("git", ["show", `${base}:apps/web/src/connection/storage.ts`]));
  const bundles = { base: yield* bundle(source), head: yield* bundle() };
  const context = yield* Effect.acquireRelease(
    Effect.promise(() => chromium.launchPersistentContext("", {
      headless: true, args: ["--disable-gpu", "--mute-audio"],
    })),
    (browser) => Effect.promise(() => browser.close()),
  );
  yield* Effect.promise(() => context.route("**/*", (route) => route.fulfill({
    contentType: "text/html", body: "<!doctype html>",
    headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" },
  })));
  yield* Console.log({ base, chromium: context.browser()?.version(), threads: 500, active: 12 });
  const results = [];
  for (let round = 0; round < 6; round++) {
    const order = round % 2 ? ["head", "base"] as const : ["base", "head"] as const;
    for (const side of order) {
      const result = yield* Effect.promise(() => measure(context, bundles[side]));
      results.push({ side, ...result });
      yield* Console.log(JSON.stringify({ side, round, ...result }));
    }
  }
  for (const side of ["base", "head"]) {
    const minutes = results.filter((r) => r.side === side);
    const samples = minutes.flatMap((r) => r.samples);
    yield* Console.log(side, {
      bytesPerMinute: stats(minutes.map((r) => r.bytes)),
      readMs: stats(minutes.map((r) => r.readMs)),
      cpuMs: stats(samples.map((s) => s.cpuMs)),
      putMs: stats(samples.map((s) => s.putMs)),
      blockMs: stats(samples.map((s) => s.blockMs)),
      elapsedMs: stats(samples.map((s) => s.elapsedMs)),
    });
  }
});

if (import.meta.main) {
  Command.run(Command.make("shell-cache", { base: Flag.string("base") }, ({ base }) =>
    benchmark(base).pipe(Effect.scoped)), { version: "0.0.0" }).pipe(
      Effect.provide(NodeServices.layer),
      NodeRuntime.runMain,
    );
}
