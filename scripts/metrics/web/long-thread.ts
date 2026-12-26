#!/usr/bin/env node
/// <reference lib="dom" />
// TMPDIR=/dev/shm vp run report:client long-thread --checkout <root>
// Alternate built checkouts. A separate --profile run marks switches, paging,
// reopening, the switch loop and typing in the CPU profile.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import { chromium, type Page } from "playwright-core";

import { SCENARIO_MACHINE_ENV } from "../../scenarios/start-app.ts";
import { EVAL_INSTANCE, EVAL_MODEL, startEnvironment } from "../../mobile-behavior/environment.ts";
import { median, round } from "../core/report.ts";
import { MetricsError, machineLoad } from "../core/run.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const turns = 500;
const itemsPerTurn = 14;
const shortPrompt = "Check the short example";

// Only the settled history is synthetic. The server creates both threads, and sends the
// measured reply through the scripted provider, orchestration and the live subscription.
const seedHistory = Effect.fn("longThread.seedHistory")(
  function* (threadId: ThreadId) {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    for (let turn = 1; turn <= turns; turn++) {
      const runId = `run-${turn}`;
      const userMessageId = `user-${turn}`;
      const time = (offset: number) =>
        DateTime.formatIso(DateTime.subtract(now, { seconds: (turns - turn + 1) * 60 - offset }));
      const run = {
        id: runId,
        threadId,
        ordinal: turn,
        userMessageId,
        status: "completed",
        providerInstanceId: EVAL_INSTANCE,
        modelSelection: { instanceId: EVAL_INSTANCE, model: EVAL_MODEL },
        providerThreadId: null,
        rootNodeId: null,
        activeAttemptId: null,
        checkpointId: null,
        contextHandoffId: null,
        requestedAt: time(0),
        startedAt: time(0),
        completedAt: time(itemsPerTurn),
      };
      yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
        run_id: runId,
        thread_id: threadId,
        ordinal: turn,
        provider: EVAL_INSTANCE,
        provider_instance_id: EVAL_INSTANCE,
        status: run.status,
        requested_at: run.requestedAt,
        completed_at: run.completedAt,
        payload_json: encode(run),
      })}`;
      const messages = [
        {
          role: "user",
          id: userMessageId,
          createdBy: "user",
          creationSource: "web",
          text: `Inspect module ${turn} and show the change.`,
          createdAt: time(0),
        },
        {
          role: "assistant",
          id: `answer-${turn}`,
          createdBy: "agent",
          creationSource: "provider",
          text: `Updated **module ${turn}**. The focused checks pass.\n\n\`\`\`ts\nexport function square${turn}(x: number) {\n  return x * x;\n}\n\`\`\``,
          createdAt: time(itemsPerTurn - 1),
        },
      ] as const;
      yield* sql`INSERT INTO orchestration_v2_projection_messages ${sql.insert(
        Arr.map(messages, (m) => ({
          message_id: m.id,
          thread_id: threadId,
          run_id: runId,
          role: m.role,
          streaming: 0,
          created_at: m.createdAt,
          updated_at: m.createdAt,
          search_text: m.text.toLowerCase(),
          payload_json: encode({
            ...m,
            threadId,
            runId,
            nodeId: null,
            attachments: [],
            streaming: false,
            updatedAt: m.createdAt,
          }),
        })),
      )}`;
      const items = [
        {
          type: "user_message",
          messageId: userMessageId,
          inputIntent: "turn_start",
          text: messages[0].text,
          createdBy: "user",
          creationSource: "web",
          attachments: [],
        },
        {
          type: "reasoning",
          text: `Compare the exports and test coverage of module ${turn}.`,
          streaming: false,
        },
        ...Array.from({ length: itemsPerTurn - 3 }, (_, i) => ({
          type: "command_execution",
          input: `cat src/module${turn}/part${i}.ts`,
          output: "export const value = 4;",
          exitCode: 0,
        })),
        {
          type: "assistant_message",
          messageId: messages[1].id,
          text: messages[1].text,
          streaming: false,
        },
      ] as const;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items ${sql.insert(
        Arr.map(items, (item, index) => {
          const ordinal = turn * 1_000_000 + index + 1;
          const id = `item-${ordinal}`;
          const updatedAt = time(index);
          return {
            turn_item_id: id,
            thread_id: threadId,
            run_id: runId,
            type: item.type,
            status: run.status,
            ordinal,
            updated_at: updatedAt,
            payload_json: encode({
              ...item,
              id,
              threadId,
              runId,
              ordinal,
              updatedAt,
              startedAt: updatedAt,
              completedAt: updatedAt,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              parentItemId: null,
              nativeItemRef: null,
              title: null,
              status: run.status,
            }),
          };
        }),
      )}`;
    }
  },
  (effect) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(effect)),
);

const seed = Effect.fn("longThread.seed")(function* (root: string, checkout: string) {
  const path = yield* Path.Path;
  const baseDir = path.join(root, "seed");
  const filename = path.join(baseDir, "userdata/statev2.sqlite");
  const ids = yield* Effect.scoped(
    Effect.gen(function* () {
      const env = yield* startEnvironment({ baseDir, deviceHost: "127.0.0.1", checkout });
      const long = yield* env.createEmptyThread("Long thread");
      const short = yield* env.launch("Short thread", shortPrompt);
      yield* env.settled(short);
      return { long, short };
    }),
  );
  yield* seedHistory(ids.long).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
  return { ...ids, filename };
});

const browserStep = <A>(step: string, work: () => Promise<A>) =>
  Effect.tryPromise({
    try: work,
    catch: (cause) => new MetricsError({ message: `${step}: ${String(cause)}` }),
  });

const view = ".messages-timeline-scroll";
const editor = '.ProseMirror[contenteditable="true"]';
const bottom = `[data-message-id="answer-${turns}"][data-message-role="assistant"]`;
const first = '[data-message-id="user-1"]';
const short = '[data-message-role="user"]';
const typed = "check the helpers";
const frame = () =>
  new Promise<number>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now()))),
  );

async function see(page: Page, selector: string, text: string) {
  await page.waitForFunction(
    ([selector, text]) => {
      const row = Array.from(document.querySelectorAll(selector!)).find((element) =>
        element.textContent?.includes(text!),
      );
      const scroll = row?.closest(".messages-timeline-scroll")?.getBoundingClientRect();
      if (!row || !scroll) return false;
      const box = row.getBoundingClientRect();
      return box.bottom > scroll.top && box.top < scroll.bottom;
    },
    [selector, text],
  );
  return page.evaluate(frame);
}

async function switchTo(page: Page, id: string, selector: string, text: string) {
  const row = page.locator(`[data-sidebar-row="${id}"]`).first();
  await row.waitFor();
  const box = await row.boundingBox();
  if (!box) throw new Error("Missing sidebar row");
  await page.evaluate(() =>
    document.addEventListener(
      "click",
      (e) => {
        performance.mark("switch", { startTime: e.timeStamp });
      },
      { capture: true, once: true },
    ),
  );
  await row.click({ position: { x: box.width / 2, y: Math.min(14, box.height / 2) } });
  const visible = await see(page, selector, text);
  return round(
    visible - (await page.evaluate(() => performance.getEntriesByName("switch").at(-1)!.startTime)),
  );
}

async function history(page: Page) {
  const scroller = page.locator(view).first();
  const area = await scroller.boundingBox();
  if (!area) throw new Error("No timeline");
  await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
  const wheel = async (direction: number) => {
    // History is prepended above the viewport as we wheel up.
    const offset = () =>
      scroller.evaluate(
        (element, direction) =>
          direction < 0 ? element.scrollHeight - element.scrollTop : element.scrollTop,
        direction,
      );
    const start = await offset();
    await page.evaluate(() => {
      performance.mark("wheel");
      const record = () => {
        performance.mark("tick");
        if (
          performance.getEntriesByName("wheel").length > performance.getEntriesByName("stop").length
        )
          requestAnimationFrame(record);
      };
      requestAnimationFrame(record);
    });
    for (let i = 0; i < 20; i++) await page.mouse.wheel(0, direction * 120);
    await page.evaluate(frame);
    const moved = (await offset()) - start;
    if (moved < 1000) throw new Error(`Only scrolled ${moved} px`);
    return page.evaluate(() => {
      performance.mark("stop");
      const start = performance.getEntriesByName("wheel").at(-1)!.startTime;
      const frames = performance
        .getEntriesByName("tick")
        .map((entry) => entry.startTime)
        .filter((t) => t >= start);
      return Math.round(Math.max(...frames.slice(1).map((t, i) => t - frames[i]!)));
    });
  };
  const recentFrameMs = await wheel(-1);
  const started = await page.evaluate(() => performance.now());
  const earlier = '[aria-label="Load earlier turns"]';
  let pages = 0;
  while (pages < 60) {
    const height = await scroller.evaluate((element) => {
      element.scrollTop = 0;
      return element.scrollHeight;
    });
    await page.evaluate(frame);
    if (await page.locator(first).count()) {
      await scroller.evaluate((element) => {
        element.scrollTop = 0;
      });
      break;
    }
    await page.evaluate(
      (selector) => document.querySelector<HTMLButtonElement>(selector)?.click(),
      earlier,
    );
    await page.waitForFunction(
      ({ view, height, first }) => {
        const element = document.querySelector(view);
        return document.querySelector(first) || (element && element.scrollHeight > height + 1000);
      },
      { view, height, first },
    );
    pages++;
  }
  const historyMs = round((await see(page, first, "Inspect module 1 ")) - started);
  const oldFrameMs = await wheel(1);
  await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await see(page, bottom, `module ${turns}`);
  return { recentFrameMs, historyMs, oldFrameMs, pages };
}

async function typing(page: Page) {
  const composer = page.locator(editor).first();
  const reply = page.locator('[data-message-role="assistant"]').last();
  await page.waitForFunction(() =>
    document
      .querySelectorAll('[data-message-role="assistant"]')
      .item(document.querySelectorAll('[data-message-role="assistant"]').length - 1)
      ?.textContent?.includes("Part 1"),
  );
  await composer.focus();
  const before = (await reply.innerText()).length;
  await page.evaluate(() => {
    performance.mark("typing");
    new PerformanceObserver((list) => {
      for (const e of list.getEntries())
        if (e.name === "keydown") performance.mark("key", { detail: e.duration });
    }).observe({ type: "event", durationThreshold: 16 } as PerformanceObserverInit);
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) performance.mark("longTask", { detail: e.duration });
    }).observe({ type: "longtask" });
  });
  await page.keyboard.type(typed, { delay: 65 });
  await page.evaluate(frame);
  if ((await composer.innerText()).trim() !== typed || (await reply.innerText()).length <= before)
    throw new Error("Missed keys or no concurrent stream");
  const { keys, tasks } = await page.evaluate(() => ({
    keys: performance.getEntriesByName("key").map((e) => Number((e as PerformanceMark).detail)),
    tasks: performance
      .getEntriesByName("longTask")
      .map((e) => Number((e as PerformanceMark).detail)),
  }));
  // Event Timing omits paints below 16 ms.
  while (keys.length < typed.length) keys.push(16);
  return {
    keyMs: median(keys),
    worstKeyMs: Math.max(...keys),
    longTasks: tasks.length,
    blockedMs: tasks.reduce((n, t) => n + t, 0),
  };
}

const sample = Effect.fn("longThread.sample")(function* (checkout: string, profile: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const baseDir = path.join(root, "sample");
  if (!(yield* fs.exists(path.join(checkout, "apps/web/dist/index.html")))) {
    return yield* new MetricsError({
      message: "Build the checkout's web app before measuring it.",
    });
  }
  const ids = yield* seed(root, checkout);
  const env = yield* startEnvironment({
    baseDir,
    deviceHost: "127.0.0.1",
    checkout,
    serverEnv: SCENARIO_MACHINE_ENV,
    prepareWorkspace: () =>
      fs.copyFile(ids.filename, path.join(baseDir, "userdata/statev2.sqlite")),
  });
  const pair = yield* env.pairingUrl();
  const browser = yield* Effect.acquireRelease(
    browserStep("launch", () =>
      chromium.launch({
        headless: true,
        args: ["--disable-gpu", "--mute-audio", "--disable-webgl"],
      }),
    ),
    (b) => Effect.promise(() => b.close()),
  );
  const errors: string[] = [];
  let deltas = 0;
  const page = yield* browserStep("pair", async () => {
    const tab = await browser.newPage({ viewport: { width: 1512, height: 900 } });
    tab.setDefaultTimeout(15000);
    tab.on("websocket", (socket) =>
      socket.on("framereceived", ({ payload }) => {
        deltas += String(payload).match(/"kind":"text-delta"/g)?.length ?? 0;
      }),
    );
    tab.on("pageerror", (error) => errors.push(error.message));
    tab.on("response", (response) => {
      if (response.status() >= 400)
        errors.push(`${response.status()} ${new URL(response.url()).pathname}`);
    });
    await tab.goto(pair);
    await tab.waitForSelector("[data-sidebar-row]");
    return tab;
  });
  const cdp = yield* browserStep("CDP", () => page.context().newCDPSession(page));
  yield* browserStep("CPU counters", () =>
    cdp.send("Performance.enable", { timeDomain: "threadTicks" }),
  );
  const cpu = () =>
    browserStep("CPU", async () => {
      const { metrics } = await cdp.send("Performance.getMetrics");
      const active = metrics.find((metric) => metric.name === "TaskDuration");
      if (active === undefined) throw new Error("Missing renderer CPU time");
      return active.value * 1_000;
    });
  const heap = () =>
    browserStep("heap", async () => {
      await cdp.send("HeapProfiler.collectGarbage");
      return round((await cdp.send("Runtime.getHeapUsage")).usedSize / 1048576);
    });
  const toShort = () => switchTo(page, `${env.environmentId}:${ids.short}`, short, shortPrompt);
  const toLong = () =>
    switchTo(page, `${env.environmentId}:${ids.long}`, bottom, `module ${turns}`);
  const start = yield* cpu();
  const coldMs = yield* browserStep("cold", async () => {
    await cdp.send("Network.clearBrowserCache");
    await page.goto(`${env.origin}/${env.environmentId}/${ids.short}`);
    return round(await see(page, short, shortPrompt));
  });
  const launched = yield* cpu();
  const steps = [0];
  const time = () =>
    browserStep("phase", async () => {
      if (profile) steps.push((await page.evaluate(() => performance.now())) - coldMs);
    });
  yield* Effect.addFinalizer((exit) =>
    exit._tag === "Success"
      ? Effect.void
      : Effect.promise(async () => {
          const summary = await page.evaluate(() => ({
            title: document.title,
            pathname: location.pathname,
            text: document.body.innerText.slice(-600),
            rows: [...document.querySelectorAll("[data-message-id]")]
              .slice(-3)
              .map((e) => e.getAttribute("data-message-id")),
          }));
          return { ...summary, errors };
        }).pipe(
          Effect.flatMap((value) => Console.error(value)),
          Effect.ignore,
        ),
  );
  if (profile)
    yield* browserStep("start profile", async () => {
      await cdp.send("Profiler.enable");
      await cdp.send("Profiler.start");
    });
  const openMs = yield* browserStep("open", toLong);
  const opened = yield* cpu();
  const shortMs = yield* browserStep("short", toShort);
  const returnMs = yield* browserStep("long", toLong);
  const switched = yield* cpu();
  yield* time();
  const scroll = yield* browserStep("scroll", () => history(page));
  yield* time();
  const scrolled = yield* cpu();
  yield* browserStep("leave", toShort);
  const fullReturnMs = yield* browserStep("reopen history", toLong);
  const returned = yield* cpu();
  const initialMiB = yield* heap();
  yield* time();
  for (let i = 0; i < 12; i++) {
    yield* browserStep(`short revisit ${i}`, toShort);
    yield* browserStep(`long revisit ${i}`, toLong);
  }
  yield* time();
  // The scripted provider emits 2,080 chunks. Paragraph streaming coalesces them
  // on the server, so count how many text deltas actually reach the browser.
  yield* env.send(ids.long, "Summarize the changes. [[eval:stream:8400:4]]");
  const sending = yield* cpu();
  const keys = yield* browserStep("typing", () => typing(page));
  const composed = yield* cpu();
  if (profile) {
    yield* time();
    const result = yield* browserStep("stop profile", () => cdp.send("Profiler.stop"));
    yield* fs.writeFileString(profile, encode({ ...result.profile, steps }));
  }
  yield* browserStep("finish stream", () =>
    page
      .locator('[data-message-role="assistant"]')
      .filter({ hasText: "Part 28" })
      .last()
      .waitFor({ timeout: 60000 }),
  );
  yield* browserStep("settle", () =>
    page.locator('[aria-label="Stop generation"]').waitFor({ state: "hidden" }),
  );
  const finalMiB = yield* heap();
  yield* Console.log(
    encode({
      checkout,
      profile,
      coldCpuMs: round(launched - start),
      openCpuMs: round(opened - launched),
      switchCpuMs: round(switched - opened),
      scrollCpuMs: round(scrolled - switched),
      fullSwitchCpuMs: round(returned - scrolled),
      typingCpuMs: round(composed - sending),
      load: yield* machineLoad,
      errors,
      deltas,
      items: turns * itemsPerTurn,
      switches: 24,
      openMs,
      shortMs,
      returnMs,
      fullReturnMs,
      ...keys,
      ...scroll,
      coldMs,
      initialMiB,
      finalMiB,
    }),
  );
}, Effect.scoped);

export const longThreadCommand = Command.make(
  "long-thread",
  {
    checkout: Flag.String("checkout").pipe(Flag.withDefault(".")),
    profile: Flag.String("profile").pipe(Flag.withDefault("")),
  },
  ({ checkout, profile }) => sample(checkout, profile).pipe(Effect.provide(NodeCrypto.layer)),
).pipe(
  Command.withDescription(
    "Measure one 7,000-item thread in a built checkout with headless software rendering.",
  ),
);

if (import.meta.main) {
  Command.run(longThreadCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
