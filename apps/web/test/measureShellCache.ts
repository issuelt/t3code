#!/usr/bin/env node
// Compare the IndexedDB adapter and shell codecs at a git ref with the working tree.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { chromium, type BrowserContext } from "playwright";
import { build } from "vite";

import type * as Workload from "./shellCacheWorkload.ts";

declare const shellBench: typeof Workload;

const sources = [
  "apps/web/src/connection/storage.ts",
  "packages/client-runtime/src/platform/shellCacheEncoding.ts",
  "packages/client-runtime/src/platform/shellCacheDecoding.ts",
];

const bundle = (base?: ReadonlyMap<string, string>) =>
  Effect.promise(async () => {
    const loaded = new Set<string>();
    const output = await build({
      configFile: false,
      logLevel: "error",
      plugins: [
        {
          name: "shell-cache-base",
          enforce: "pre",
          load(id) {
            if (!base) return;
            const source = sources.find((path) => id.endsWith(`/${path}`));
            if (!source) return;
            loaded.add(source);
            return base.get(source);
          },
        },
      ],
      build: {
        lib: {
          entry: `${import.meta.dirname}/shellCacheWorkload.ts`,
          name: "shellBench",
          formats: ["iife"],
        },
        write: false,
        target: "esnext",
      },
    });
    if (base && loaded.size !== base.size) throw new Error("Did not load all baseline sources");
    const result = Array.isArray(output) ? output[0] : output;
    if (!result || !("output" in result)) throw new Error("Missing browser bundle");
    return result.output[0].code;
  });

const TraceEvent = Schema.Struct({
  name: Schema.String,
  pid: Schema.Number,
  tid: Schema.Number,
  ts: Schema.Number,
  dur: Schema.optionalKey(Schema.Number),
  tts: Schema.Number,
  tdur: Schema.optionalKey(Schema.Number),
});
const isTraceEvent = Schema.is(TraceEvent);
const encodeResult = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

async function measure(context: BrowserContext, code: string, url: string) {
  const page = await context.newPage();
  try {
    await page.goto(url);
    await page.addScriptTag({ content: code });
    const session = await context.newCDPSession(page);
    const events: Array<typeof TraceEvent.Type> = [];
    session.on("Tracing.dataCollected", ({ value }) => {
      const batch: readonly unknown[] = value;
      events.push(...batch.filter(isTraceEvent));
    });
    await session.send("Tracing.start", {
      categories: "-*,blink.user_timing,disabled-by-default-devtools.timeline",
    });
    const saves = await page.evaluate(() => shellBench.run());
    await page.reload();
    await page.addScriptTag({ content: code });
    await page.evaluate(() => shellBench.read());
    const complete = new Promise<void>((resolve) =>
      session.once("Tracing.tracingComplete", () => resolve()),
    );
    await session.send("Tracing.end");
    await complete;
    const starts = events.filter((e) => e.name === "shell-start");
    const ends = events.filter((e) => e.name === "shell-end");
    // The workload yields on both sides of each save so the tasks contain no fixture generation.
    if (starts.length !== saves.length || ends.length !== saves.length)
      throw new Error("Missing marks");
    const samples = saves.map((save, i) => {
      const start = starts[i]!;
      const end = ends[i]!;
      const tasks = events.filter(
        (e) =>
          e.name === "RunTask" &&
          e.pid === start.pid &&
          e.tid === start.tid &&
          e.ts < end.ts &&
          e.ts + (e.dur ?? 0) > start.ts,
      );
      const cpuMs = (end.tts - start.tts) / 1000;
      if (!(cpuMs > 0) || !tasks.length) throw new Error("Missing renderer thread ticks");
      const blocks = tasks.map(
        (e) => Math.min(end.ts, e.ts + (e.dur ?? 0)) - Math.max(start.ts, e.ts),
      );
      const elapsedMs = (end.ts - start.ts) / 1000;

      return {
        ...save,
        cpuMs,
        blockCpuMs: Math.max(...tasks.map((e) => e.tdur ?? 0)) / 1000,
        blockMs: Math.max(...blocks) / 1000,
        offCpuMs: elapsedMs - cpuMs,
        elapsedMs,
      };
    });
    const readStart = events.find((e) => e.name === "shell-read-start")!;
    const readEnd = events.find((e) => e.name === "shell-read-end")!;
    const readCpuMs = (readEnd.tts - readStart.tts) / 1000;
    if (!(readCpuMs > 0)) throw new Error("Missing reload thread ticks");
    return {
      bytes: saves.reduce((sum, s) => sum + s.bytes, 0),
      readMs: (readEnd.ts - readStart.ts) / 1000,
      readCpuMs,
      samples,
    };
  } finally {
    await page.close();
  }
}

function stats(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return {
    n: sorted.length,
    min: sorted[0],
    median: (sorted[mid]! + sorted[sorted.length - 1 - mid]!) / 2,
    max: sorted.at(-1),
  };
}

export const benchmark = Effect.fn("shellCache.benchmark")(function* (base: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const originals = new Map<string, string>();
  for (const path of sources) {
    originals.set(
      path,
      yield* spawner.string(ChildProcess.make("git", ["show", `${base}:${path}`])),
    );
  }
  const bundles = { base: yield* bundle(originals), head: yield* bundle() };
  const context = yield* Effect.acquireRelease(
    Effect.promise(() =>
      chromium.launchPersistentContext("", {
        headless: true,
        args: ["--disable-gpu", "--mute-audio"],
      }),
    ),
    (browser) => Effect.promise(() => browser.close()),
  );
  yield* Effect.promise(() =>
    context.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html>",
        headers: {
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
        },
      }),
    ),
  );
  yield* Console.log({ base, chromium: context.browser()?.version(), threads: 500, active: 12 });
  const results = [];
  for (let round = 0; round < 8; round++) {
    const order = round % 2 ? (["head", "base"] as const) : (["base", "head"] as const);
    for (const side of order) {
      const result = yield* Effect.promise(() =>
        measure(context, bundles[side], `https://${side}-${round}.invalid/`),
      );
      results.push({ side, ...result });
      yield* Console.log(yield* encodeResult({ side, round, ...result }));
    }
  }
  // Reopen an old-format database using the new reader, outside both timed runs.
  yield* Effect.promise(async () => {
    const page = await context.newPage();
    try {
      await page.goto("https://base-0.invalid/");
      await page.addScriptTag({ content: bundles.head });
      await page.evaluate(() => shellBench.read());
    } finally {
      await page.close();
    }
  });
  yield* Console.log("All reloads and the legacy read matched the generated list.");
  for (const side of ["base", "head"]) {
    const minutes = results.filter((r) => r.side === side);
    const samples = minutes.flatMap((r) => r.samples);
    yield* Console.log(side, {
      bytesPerMinute: stats(minutes.map((r) => r.bytes)),
      cpuMsPerMinute: stats(minutes.map((r) => r.samples.reduce((sum, s) => sum + s.cpuMs, 0))),
      readMs: stats(minutes.map((r) => r.readMs)),
      readCpuMs: stats(minutes.map((r) => r.readCpuMs)),
      offCpuMs: stats(samples.map((s) => s.offCpuMs)),
      blockCpuMs: stats(samples.map((s) => s.blockCpuMs)),
      cpuMs: stats(samples.map((s) => s.cpuMs)),
      putMs: stats(samples.map((s) => s.putMs)),
      blockMs: stats(samples.map((s) => s.blockMs)),
      elapsedMs: stats(samples.map((s) => s.elapsedMs)),
    });
  }
});

if (import.meta.main) {
  Command.run(
    Command.make("shell-cache", { base: Flag.String("base") }, ({ base }) =>
      benchmark(base).pipe(Effect.scoped),
    ),
    { version: "0.0.0" },
  ).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
