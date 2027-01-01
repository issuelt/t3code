import { assert, describe, it } from "@effect/vitest";
import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isSentWhileWaiting } from "@t3tools/shared/orchestrationV2Timeline";
import * as Effect from "effect/Effect";

import { ClaudeBackgroundWorkBlocksQueryReplacementError } from "../src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const altModel = { instanceId: ProviderInstanceId.make("codex_alt"), model: "gpt-5.5" };
const claudeModel = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" };

/** The queued messages that clients list with a card. */
const queueCards = ({
  runs,
  messages,
}: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">): ReadonlyArray<string> =>
  runs
    .filter((run) => run.status === "queued" && !isSentWhileWaiting(run))
    .flatMap((run) => messages.find((message) => message.id === run.userMessageId)?.text ?? []);

describe("Spec: Queue and Holds", () => {
  it.effect.each(["provider_error", "usage_limit"] as const)(
    "holds a queued message after a %s failure until resumed or reset passes",
    (failureClass) => {
      const story = Story.make({ name: `queue-hold-${failureClass}` });
      const t1 = Thread.ref(`queue-hold-${failureClass}`);
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "queued")),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "Provider failed",
            class: failureClass,
            code: "provider_failed",
            ...(failureClass === "usage_limit" ? { resetInMs: 60 * 60_000 } : {}),
          }),
        ),
        ...(failureClass === "provider_error"
          ? [
              Story.runs(t1, ["failed", "queued:held"]),
              Story.when(Thread.resumeQueue(t1)),
              Story.turnStarts(t1, "queued"),
              Story.emit(Provider.turnCompleted(t1)),
              Story.runs(t1, ["failed", "completed"]),
            ]
          : [
              Story.resumeQueuedRuns(),
              Story.runs(t1, ["failed", "queued"]),
              Story.projection(t1, (p) => {
                assert.isFalse(p.turnItems.some((item) => item.runId === p.runs[1]?.id));
              }),
              Story.when(Thread.resumeQueue(t1)),
              Story.rejected("OrchestratorDispatchError", /Continue the limited thread/),
              Story.runs(t1, ["failed", "queued"]),
            ]),
      );
    },
  );

  it.effect("releases held agent messages once a later run completes, not the user's", () => {
    const story = Story.make({ name: "queue-release-held-agent" });
    const t1 = Thread.ref("held-agent");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(
        Thread.queue(t1, "agent-issue", { createdBy: "agent", creationSource: "server" }),
        Thread.queue(t1, "user-follow-up"),
      ),
      Story.emit(Provider.turnFailed(t1, { message: "transient 502" })),
      Story.runs(t1, ["failed", "queued:held", "queued:held"]),

      // A new turn completing releases the held agent message while leaving the user's held.
      Story.when(Thread.send(t1, "tick", { createdBy: "agent", creationSource: "server" })),
      Story.turnStarts(t1, "tick"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "agent-issue"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "queued:held", "completed", "completed"]),
    );
  });

  it.effect.each(["the reset passes", "the user resumes"] as const)(
    "holds a limited provider's queue through another provider's turn until %s",
    (release) => {
      const story = Story.make({
        name: `queue-limit-switch-${release}`,
        defaultModel: codexModel,
        providers: {
          codex: { driver: "codex" },
          codex_alt: { driver: "codex" },
        },
      });
      const t1 = Thread.ref(`limit-switch-${release}`);
      return story(
        Story.when(Thread.create(t1, { modelSelection: codexModel })),
        Story.when(Thread.send(t1, "limited")),
        Story.turnStarts(t1, "limited"),
        Story.when(Thread.queue(t1, "queued-codex", { modelSelection: codexModel })),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "Usage limit reached",
            class: "usage_limit",
            code: "usage_limit",
            resetInMs: 60 * 60_000,
          }),
        ),

        // A turn on another provider unloads codex and completes while codex remains limited.
        Story.when(Thread.send(t1, "alt-turn", { modelSelection: altModel })),
        Story.call(story.providers.codex.unloadThread, { threadId: t1 }),
        Story.succeed(story.providers.codex.unloadThread),
        Story.call(story.providers.codex_alt.startTurn, { threadId: t1, text: /alt-turn/ }),
        Story.succeed(story.providers.codex_alt.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.resumeQueuedRuns(),
        Story.runs(t1, ["failed", "queued", "completed"]),

        ...(release === "the reset passes"
          ? [Story.advance("61 minutes"), Story.resumeQueuedRuns()]
          : [
              Story.when(Thread.resumeQueue(t1)),
              Story.call(story.providers.codex_alt.unloadThread, { threadId: t1 }),
              Story.succeed(story.providers.codex_alt.unloadThread),
            ]),
        Story.call(story.providers.codex.startTurn, { threadId: t1, text: /queued-codex/ }),
        Story.succeed(story.providers.codex.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["failed", "completed", "completed"]),
      );
    },
  );

  it.effect(
    "starts queued agent and scheduled deliveries on a model selection set while they waited",
    () => {
      const picked = { ...codexModel, model: "gpt-5.5" };
      const story = Story.make({
        name: "queue-later-model-pick",
        defaultModel: codexModel,
        providers: {
          codex: { driver: "codex" },
          codex_alt: { driver: "codex" },
        },
      });
      const t1 = Thread.ref("later-pick-agent");
      const t2 = Thread.ref("later-pick-scheduled");
      return story(
        // Agent message with no explicit model inherits the selection picked while waiting.
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "agent msg", { createdBy: "agent", creationSource: "mcp" })),
        Story.when(Thread.queue(t1, "user msg")),
        Story.when(Thread.queue(t1, "pinned", { modelSelection: codexModel })),
        Story.when(Thread.setModel(t1, picked)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.call(story.providers.codex.applyModelSelection, { threadId: t1 }),
        Story.succeed(story.providers.codex.applyModelSelection),
        Story.call(story.providers.codex.startTurn, { threadId: t1, text: /agent msg/ }),
        Story.succeed(story.providers.codex.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          assert.deepEqual(p.runs[1]?.modelSelection, picked);
          assert.deepEqual(p.thread.modelSelection, picked);
        }),

        Story.turnStarts(t1, "user msg"),
        Story.projection(t1, (p) => {
          assert.deepEqual(p.runs[2]?.modelSelection, picked);
          assert.deepEqual(p.runs[3]?.modelSelection, codexModel);
        }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "pinned", { model: codexModel.model }),
        Story.emit(Provider.turnCompleted(t1)),

        // Scheduled task delivery follows a provider/model change made while the queue was held.
        Story.runningTurn(t2, "busy"),
        Story.when(
          Thread.queue(t2, "scheduled prompt", {
            scheduledTaskId: ScheduledTaskId.make("task:later-pick"),
          }),
        ),
        Story.when(Thread.stop(t2)),
        Story.call(story.providers.codex.interruptTurn, { threadId: t2 }),
        Story.succeed(story.providers.codex.interruptTurn),
        Story.emit(Provider.turnInterrupted(t2)),
        Story.when(Thread.setModel(t2, altModel)),
        Story.when(Thread.resumeQueue(t2)),
        Story.call(story.providers.codex.unloadThread, { threadId: t2 }),
        Story.succeed(story.providers.codex.unloadThread),
        Story.call(story.providers.codex_alt.startTurn, {
          threadId: t2,
          text: /scheduled prompt/,
        }),
        Story.succeed(story.providers.codex_alt.startTurn),
        Story.emit(Provider.turnRunning(t2)),
        Story.emit(Provider.turnCompleted(t2)),
        Story.projection(t2, (p) => {
          assert.deepEqual(p.runs[1]?.modelSelection, altModel);
          assert.equal(p.thread.providerInstanceId, altModel.instanceId);
        }),
      );
    },
  );

  const usageLimitReached = {
    message: "Usage limit reached",
    class: "usage_limit",
    code: "usage_limit",
    resetInMs: 60 * 60_000,
  } as const;

  it.effect.each(["after", "before"] as const)(
    "holds the queue behind a rewound usage-limited turn for an edit sent %s the rewind ends",
    (sent) => {
      const story = Story.make({ name: `queue-limit-rewind-${sent}` });
      const t1 = Thread.ref(`limit-rewind-${sent}`);
      const sendEdit = Story.when(Thread.send(t1, "edited prompt"));
      return story(
        Story.runningTurn(t1, "limited"),
        Story.when(Thread.queue(t1, "follow-up")),
        Story.emit(Provider.turnFailed(t1, usageLimitReached)),
        Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: t1 }),
        ...(sent === "before"
          ? [sendEdit, Story.succeed(Provider.rollbackThread)]
          : [
              Story.succeed(Provider.rollbackThread),
              Story.advance("61 minutes"),
              Story.resumeQueuedRuns(),
              Story.runs(t1, ["rolled_back", "queued:held"]),
              sendEdit,
            ]),
        Story.turnStarts(t1, "edited prompt"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "follow-up"),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect("joins an unqueued send to the next turn of its own conversation only", () => {
    const t = Thread.ref("unqueued-conversation");
    // Without steering the message waits, so it is the starting turn that decides.
    return Story.make({
      name: "queue-unqueued-conversation",
      providers: { codex: { capabilities: { turns: { supportsActiveSteering: false } } } },
    })(
      Story.runningTurn(t, "start"),
      Story.when(
        Thread.queue(t, "daily check", {
          freshContext: true,
          scheduledTaskId: ScheduledTaskId.make("daily"),
        }),
        Thread.queue(t, "chosen"),
        Thread.queue(t, "mine", { deliverWhenReady: true }),
      ),
      Story.projection(t, (p) => {
        assert.deepEqual(queueCards(p), ["daily check", "chosen"]);
      }),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /daily check$/),
      Story.runs(t, ["completed", "running", "queued", "queued"]),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, "chosen\n\nmine"),
      Story.emit(Provider.turnCompleted(t)),
      Story.runs(t, ["completed", "completed", "completed", "cancelled"]),
    );
  });

  const steered = (t: ReturnType<typeof Thread.ref>, text: string) => [
    Story.call(Provider.steerTurn, { threadId: t, text }),
    Story.succeed(Provider.steerTurn),
  ];

  it.effect("a send that waited for the turn is steered in when it arrives in time", () => {
    const t = Thread.ref("late-when-ready");
    return Story.make({ name: "queue-late-when-ready" })(
      Story.runningTurn(t, "start"),
      Story.when(Thread.queue(t, "late", { deliverWhenReady: true })),
      ...steered(t, "late"),
      Story.when(Thread.send(t, "then", { deliveryIntent: "steer" })),
      ...steered(t, "then"),
      Story.emit(Provider.turnCompleted(t)),
      Story.runs(t, ["completed"]),
    );
  });

  it.effect("nothing sent later overtakes a send that still waits, even across /clear", () => {
    const t = Thread.ref("when-ready-clear");
    return Story.make({ name: "queue-when-ready-clear" })(
      Story.runningTurn(t, "start"),
      Story.when(
        Thread.queue(t, "fresh words", { deliverWhenReady: true, freshContext: true }),
        Thread.send(t, "after", { deliveryIntent: "steer" }),
      ),
      Story.projection(t, (p) => {
        assert.deepEqual(queueCards(p), []);
      }),
      Story.runs(t, ["running", "queued", "queued"]),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, "fresh words\n\nafter"),
      Story.emit(Provider.turnCompleted(t)),
      Story.runs(t, ["completed", "completed", "cancelled"]),
    );
  });

  it.effect(
    "a send that waits for automatic compaction keeps its place ahead of a later one",
    () => {
      const t = Thread.ref("when-ready-compaction");
      return Story.make({
        name: "queue-when-ready-compaction",
        providers: {
          codex: { capabilities: { turns: { activeSteeringDuringCompaction: false } } },
        },
      })(
        Story.runningTurn(t, "start"),
        Story.emit(
          Provider.turnItem(t, {
            id: "compaction",
            status: "running",
            type: "compaction",
            driver: ProviderDriverKind.make("codex"),
          }),
        ),
        Story.when(
          Thread.queue(t, "late", { deliverWhenReady: true }),
          Thread.send(t, "then", { deliveryIntent: "steer" }),
        ),
        Story.runs(t, ["running", "queued", "queued"]),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, "late\n\nthen"),
        Story.emit(Provider.turnCompleted(t)),
        Story.runs(t, ["completed", "completed", "cancelled"]),
      );
    },
  );

  it.effect.each(["while it runs", "during its start"] as const)(
    "a steer the provider declines %s holds no later one back",
    (when) => {
      const t = Thread.ref(`declined-${when.replaceAll(" ", "-")}`);
      const steer = (text: string) => Story.when(Thread.send(t, text, { deliveryIntent: "steer" }));
      return Story.make({ name: `queue-declined-${when.replaceAll(" ", "-")}` })(
        Story.when(Thread.create(t)),
        Story.when(Thread.send(t, "start")),
        Story.call(Provider.startTurn, { threadId: t, text: "start" }),
        ...(when === "during its start" ? [steer("skill")] : []),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(t)),
        ...(when === "while it runs" ? [steer("skill")] : []),
        Story.call(Provider.steerTurn, { threadId: t, text: "skill" }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        steer("later"),
        Story.call(Provider.steerTurn, { threadId: t, text: "later" }),
        Story.succeed(Provider.steerTurn),
        Story.projection(t, (p) => {
          assert.deepEqual(queueCards(p), []);
        }),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, "skill"),
        Story.emit(Provider.turnCompleted(t)),
      );
    },
  );

  it.effect.each(["steer", "auto", "Send now", "declined steer"] as const)(
    "a %s during automatic compaction joins the turn once that ends",
    (how) => {
      const t = Thread.ref(`compaction-${how.replace(" ", "-")}`);
      const compaction = (status: "running" | "completed") =>
        Provider.turnItem(t, {
          id: "compaction",
          status,
          type: "compaction",
          driver: ProviderDriverKind.make("codex"),
        });
      const steer = Story.when(Thread.send(t, "first", { deliveryIntent: "steer" }));
      return Story.make({
        name: `queue-compaction-${how.replace(" ", "-")}`,
        providers: {
          codex: { capabilities: { turns: { activeSteeringDuringCompaction: false } } },
        },
      })(
        Story.runningTurn(t, "start"),
        ...(how === "declined steer"
          ? [
              steer,
              Story.call(Provider.steerTurn, { threadId: t, text: "first" }),
              Story.emit(compaction("running")),
              Story.fail(Provider.steerTurn, Provider.steerDeclined()),
            ]
          : [
              Story.emit(compaction("running")),
              ...(how === "Send now"
                ? [Story.when(Thread.queue(t, "first")), Story.when(Thread.promoteQueued(t))]
                : [Story.when(Thread.send(t, "first", { deliveryIntent: how }))]),
            ]),
        Story.projection(t, (p) => {
          assert.deepEqual(queueCards(p), []);
        }),
        Story.emit(compaction("completed")),
        ...steered(t, "first"),
        Story.when(Thread.send(t, "later", { deliveryIntent: "steer" })),
        ...steered(t, "later"),
        Story.emit(Provider.turnCompleted(t)),
      );
    },
  );

  it.effect.each(["completed", "failed"] as const)(
    "a send that waits for automatic compaction joins the turn once that has %s",
    (outcome) => {
      const t = Thread.ref(`when-ready-compaction-${outcome}`);
      const compaction = (status: "running" | "completed" | "failed") =>
        Provider.turnItem(t, {
          id: "compaction",
          status,
          type: "compaction",
          driver: ProviderDriverKind.make("codex"),
        });
      return Story.make({
        name: `queue-when-ready-compaction-${outcome}`,
        providers: {
          codex: { capabilities: { turns: { activeSteeringDuringCompaction: false } } },
        },
      })(
        Story.runningTurn(t, "start"),
        Story.emit(compaction("running")),
        Story.when(
          Thread.queue(t, "first", { deliverWhenReady: true }),
          Thread.queue(t, "second", { deliverWhenReady: true }),
        ),
        // Usage arrives while it still compacts.
        Story.emit(Provider.turnRunning(t)),
        Story.projection(t, (p) => {
          assert.deepEqual(queueCards(p), []);
        }),
        Story.runs(t, ["running", "queued", "queued"]),
        Story.emit(compaction(outcome)),
        Story.call(Provider.steerTurn, { threadId: t, text: "first" }),
        Story.succeed(Provider.steerTurn),
        Story.call(Provider.steerTurn, { threadId: t, text: "second" }),
        Story.succeed(Provider.steerTurn),
        Story.when(Thread.queue(t, "third", { deliverWhenReady: true })),
        Story.call(Provider.steerTurn, { threadId: t, text: "third" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(t)),
      );
    },
  );

  it.effect.each(["steer", "auto", "Send now"] as const)(
    "a %s during the start of a scheduled side session waits for the conversation",
    (how) => {
      const t = Thread.ref(`scheduled-start-${how.replace(" ", "-")}`);
      return Story.make({
        name: `queue-scheduled-start-${how.replace(" ", "-")}`,
        providers: { codex: { scriptOpenSession: true } },
      })(
        Story.when(Thread.create(t)),
        Story.when(
          Thread.send(t, "daily", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("daily"),
          }),
        ),
        Story.call(Provider.openSession, { threadId: t }),
        ...(how === "Send now"
          ? [Story.when(Thread.queue(t, "my text")), Story.when(Thread.promoteQueued(t))]
          : [Story.when(Thread.send(t, "my text", { deliveryIntent: how }))]),
        Story.projection(t, (p) => {
          assert.deepEqual(queueCards(p), []);
        }),
        Story.succeed(Provider.openSession),
        Story.turnStarts(t, /daily$/),
        Story.runs(t, ["running", "queued"]),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, "my text"),
        Story.emit(Provider.turnCompleted(t)),
        Story.runs(t, ["completed", "completed"]),
      );
    },
  );

  it.effect.each([
    { held: "before the start", edited: false },
    { held: "before the start", edited: true },
    { held: "before the offer", edited: false },
    { held: "before the offer", edited: true },
    { held: "after the offer", edited: false },
  ] as const)(
    "a parked send held $held reaches the provider once (edited: $edited)",
    ({ held, edited }) => {
      const t = Thread.ref("parked-hold");
      const offered = held === "after the offer";
      const hold = [
        Story.when(Thread.holdQueue(t)),
        ...(edited ? [Story.when(Thread.editQueued(t, 0, { text: "mine, edited" }))] : []),
      ];
      return Story.make({
        name: "queue-parked-hold",
        providers: { codex: { scriptOpenSession: true, offerBeforeStartReply: offered } },
      })(
        Story.when(Thread.create(t)),
        Story.when(Thread.send(t, "first")),
        Story.call(Provider.openSession, { threadId: t }),
        Story.when(Thread.send(t, "mine", { deliveryIntent: "steer" })),
        ...(held === "before the start" ? hold : []),
        Story.succeed(Provider.openSession),
        ...(held === "before the start"
          ? []
          : [
              Story.call(Provider.startTurn, { threadId: t, text: "first\n\nmine" }),
              ...hold,
              Story.succeed(Provider.startTurn),
            ]),
        ...(offered
          ? // The provider has it: Resume must not send it again.
            [
              Story.emit(Provider.turnRunning(t)),
              Story.runs(t, ["running", "cancelled"]),
              Story.when(Thread.resumeQueue(t)),
            ]
          : [
              Story.turnStarts(t, "first"),
              Story.runs(t, ["running", "queued:held"]),
              Story.projection(t, (p) => {
                assert.deepEqual(queueCards(p), [edited ? "mine, edited" : "mine"]);
              }),
              Story.when(Thread.resumeQueue(t)),
              ...steered(t, edited ? "mine, edited" : "mine"),
            ]),
        Story.emit(Provider.turnCompleted(t)),
        Story.runs(t, ["completed", "cancelled"]),
      );
    },
  );

  it.effect("a parked send edited to another model gets its own turn", () => {
    const t = Thread.ref("parked-model-edit");
    const story = Story.make({
      name: "queue-parked-model-edit",
      defaultModel: codexModel,
      providers: {
        codex: { driver: "codex", scriptOpenSession: true },
        claude: { driver: "claudeAgent" },
      },
    });
    const { codex, claude } = story.providers;
    return story(
      Story.when(Thread.create(t)),
      Story.when(Thread.send(t, "first")),
      Story.call(codex.openSession, { threadId: t }),
      Story.when(Thread.send(t, "mine", { deliveryIntent: "steer" })),
      Story.when(Thread.holdQueue(t)),
      Story.when(Thread.editQueued(t, 0, { text: "mine", modelSelection: claudeModel })),
      Story.when(Thread.resumeQueue(t)),
      Story.succeed(codex.openSession),
      Story.turnStarts(t, "first", { provider: codex }),
      Story.runs(t, ["running", "queued"]),
      Story.emit(Provider.turnCompleted(t)),
      Story.call(codex.unloadThread, { threadId: t }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t, /mine$/, { provider: claude }),
      Story.emit(Provider.turnCompleted(t)),
      Story.runs(t, ["completed", "completed"]),
    );
  });

  it.effect("gives a waiting command its own turn, and later sends join after it in order", () => {
    const t = Thread.ref("unqueued-command");
    const cards = (expected: ReadonlyArray<string>) =>
      Story.projection(t, (p) => {
        assert.deepEqual(queueCards(p), expected);
      });
    return Story.make({ name: "queue-unqueued-command" })(
      Story.runningTurn(t, "start"),
      Story.when(Thread.queue(t, "chosen")),
      Story.when(Thread.send(t, "/review", { deliveryIntent: "steer" })),
      cards(["chosen"]),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, "chosen"),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, "/review"),
      cards([]),
      Story.emit(Provider.turnCompleted(t)),
      Story.runs(t, ["completed", "completed", "completed"]),
    );
  });

  it.effect.each(["stop", "usage limit"] as const)(
    "a message held by a %s gets its card back",
    (reason) => {
      const t = Thread.ref(`unqueued-held-${reason.replace(" ", "-")}`);
      const view = (expected: ReadonlyArray<string>) =>
        Story.projection(t, (p) => {
          assert.deepEqual(queueCards(p), expected);
        });
      return Story.make({ name: `queue-unqueued-held-${reason.replace(" ", "-")}` })(
        Story.runningTurn(t, "start"),
        Story.when(Thread.send(t, "/review", { deliveryIntent: "steer" })),
        view([]),
        ...(reason === "stop"
          ? [Story.when(Thread.stop(t, Thread.ref("caller"))), Story.turnInterrupts(t)]
          : [Story.emit(Provider.turnFailed(t, usageLimitReached))]),
        view(["/review"]),
        ...(reason === "stop"
          ? [
              Story.when(Thread.resumeQueue(t)),
              Story.turnStarts(t, "/review"),
              Story.emit(Provider.turnCompleted(t)),
            ]
          : []),
      );
    },
  );

  it.effect("a steer left unread by a usage limit waits with a card", () => {
    const t = Thread.ref("unread-usage-limit");
    return Story.make({
      name: "queue-unread-usage-limit",
      providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
    })(
      Story.runningTurn(t, "start"),
      Story.when(Thread.send(t, "mine", { deliveryIntent: "steer" })),
      Story.call(Provider.steerTurn, { threadId: t, text: "mine" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnFailed(t, usageLimitReached)),
      Story.projection(t, (p) => {
        assert.deepEqual(queueCards(p), ["mine"]);
      }),
    );
  });

  it.effect("drains a prompt sent after Send now while a usage-limited turn rewinds", () => {
    const story = Story.make({
      name: "queue-limit-rewind-send-now",
      defaultModel: codexModel,
      providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
    });
    const { codex, claude } = story.providers;
    const t1 = Thread.ref("limit-rewind-send-now");
    return story(
      Story.runningTurn(t1, "limited"),
      Story.when(Thread.queue(t1, "plain follow-up")),
      Story.when(Thread.queue(t1, "claude follow-up", { modelSelection: claudeModel })),
      Story.emit(Provider.turnFailed(t1, usageLimitReached)),
      Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
      Story.call(codex.rollbackThread, { threadId: t1 }),
      Story.when(Thread.startQueued(t1, 1)),
      Story.when(Thread.send(t1, "fresh prompt")),
      Story.succeed(codex.rollbackThread),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t1, "claude follow-up", { provider: claude }),
      Story.emit(Provider.turnCompleted(t1)),
      // Neither waits for a second send or Resume. A message that named no model follows the thread.
      Story.turnStarts(t1, "plain follow-up", { provider: claude }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "fresh prompt", { provider: claude }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect.each([
    { outcome: "sends the queued message after the limit", name: "once" },
    { outcome: "sends the queued message after the limit, asked twice,", name: "twice" },
    { outcome: "keeps a later Stop's hold", name: "stopped" },
  ] as const)("$outcome when the rewind fails", ({ name }) => {
    const stopped = name === "stopped";
    const story = Story.make({
      name: `queue-limit-rewind-fails-${name}`,
      expectedFailedEffects: ["provider-thread.rollback"],
    });
    const t1 = Thread.ref(`limit-rewind-fails-${name}`);
    const failedAttempt = [
      Story.call(Provider.rollbackThread, { threadId: t1 }),
      Story.fail(Provider.rollbackThread, Provider.rollbackError("rewind failed")),
      Story.advance("5 minutes"),
    ];
    return story(
      Story.runningTurn(t1, "limited"),
      Story.when(Thread.queue(t1, "follow-up")),
      Story.emit(Provider.turnFailed(t1, usageLimitReached)),
      Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
      Story.runs(t1, ["failed", "queued:held"]),
      ...(stopped ? [Story.when(Thread.stop(t1))] : []),
      ...(name === "twice" ? [Story.when(Thread.rollback(t1, 0, { restoreFiles: false }))] : []),
      // The effect worker gives up after five attempts, for each request.
      ...Array.from({ length: name === "twice" ? 10 : 5 }, () => failedAttempt).flat(),
      Story.runs(t1, ["failed", stopped ? "queued:held" : "queued"]),
      Story.advance("61 minutes"),
      // The automatic continuation is an agent's message, which releases no hold on a user's.
      Story.when(Thread.send(t1, "continue", { createdBy: "agent", creationSource: "server" })),
      Story.turnStarts(t1, "continue"),
      Story.emit(Provider.turnCompleted(t1)),
      ...(stopped
        ? [Story.runs(t1, ["failed", "queued:held", "completed"])]
        : [Story.turnStarts(t1, "follow-up"), Story.emit(Provider.turnCompleted(t1))]),
    );
  });

  it.effect("places held queued messages after a continuation that started first", () => {
    const story = Story.make({ name: "queue-continuation-order" });
    const t1 = Thread.ref("continuation-order");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "first-queued"), Thread.queue(t1, "second-queued")),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.runs(t1, ["interrupted", "queued:held", "queued:held"]),

      Story.when(Thread.send(t1, "continue")),
      Story.turnStarts(t1, "continue"),
      Story.when(Thread.resumeQueue(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "first-queued"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "second-queued"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.projection(t1, (p) => {
        const texts = p.runs.map(
          (run) => p.messages.find((msg) => msg.id === run.userMessageId)?.text,
        );
        assert.deepEqual(texts, ["active", "continue", "first-queued", "second-queued"]);
        const ordinals = p.runs.map((run) => run.ordinal);
        assert.deepEqual(
          ordinals,
          ordinals.toSorted((a, b) => a - b),
        );
      }),
    );
  });

  it.effect(
    "rejects moving a queued message ahead of a wake notification and starts wakes behind a failure",
    () => {
      const story = Story.make({ name: "queue-wake-ordering" });
      const t1 = Thread.ref("wake-ordering");
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(
          Thread.queue(t1, "provider-wake", {
            createdBy: "agent",
            creationSource: "provider",
            notification: {
              source: { kind: "background_task" },
              outcome: "updated",
              summary: "Background activity updated",
            },
          }),
          Thread.queue(t1, "queued-user"),
        ),
        // Wake notifications stay ahead of user-queued messages.
        Story.when(Thread.reorderQueued(t1, 1, 0)),
        Story.rejected("OrchestratorDispatchError", /cannot be reordered ahead/),

        // When the active run fails, the provider wake still starts while the user's message is held.
        Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
        Story.turnStarts(t1, "provider-wake"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["failed", "completed", "queued:held"]),
      );
    },
  );

  it.effect("edits, re-targets provider/model, and removes queued runs", () => {
    const story = Story.make({
      name: "queue-edit-remove",
      defaultModel: claudeModel,
      providers: {
        claude: { driver: "claudeAgent" },
        codex: { driver: "codex" },
        codex_alt: { driver: "codex" },
      },
    });
    const t1 = Thread.ref("queue-edit");
    const editedSelection = {
      ...altModel,
      options: [
        { id: "reasoningEffort", value: "medium" },
        { id: "fastMode", value: true },
      ],
    };
    return story(
      Story.when(Thread.create(t1, { modelSelection: claudeModel })),
      Story.when(Thread.send(t1, "active")),
      Story.call(story.providers.claude.startTurn, { threadId: t1, text: "active" }),
      Story.succeed(story.providers.claude.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.when(
        Thread.queue(t1, "original", { modelSelection: codexModel }),
        Thread.queue(t1, "to-remove", { modelSelection: codexModel }),
      ),

      Story.when(
        Thread.editQueued(t1, 0, {
          text: "edited prompt",
          modelSelection: editedSelection,
        }),
      ),
      Story.when(Thread.cancelQueued(t1, 1)),
      Story.projection(t1, (p) => {
        const edited = p.runs[1]!;
        const cancelled = p.runs[2]!;
        assert.deepEqual(edited.modelSelection, editedSelection);
        assert.equal(cancelled.status, "cancelled");
        assert.isFalse(
          p.visibleTurnItems.some(
            (row) => row.item.type === "user_message" && row.item.runId === cancelled.id,
          ),
        );
      }),

      Story.emit(Provider.turnCompleted(t1)),
      Story.call(story.providers.claude.unloadThread, { threadId: t1 }),
      Story.succeed(story.providers.claude.unloadThread),
      Story.call(story.providers.codex_alt.startTurn, {
        threadId: t1,
        text: /edited prompt/,
      }),
      Story.succeed(story.providers.codex_alt.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "cancelled"]),
    );
  });

  it.effect("Send now releases a held message when it skips an agent's compaction", () => {
    const story = Story.make({ name: "send-now-held-over-compaction" });
    const t1 = Thread.ref("held-over-compaction");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "follow-up")),
      Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
      Story.runs(t1, ["failed", "queued:held"]),

      Story.when(Thread.send(t1, "/compact", { createdBy: "agent", creationSource: "mcp" })),
      Story.call(Provider.compactThread, { threadId: t1 }),
      Story.succeed(Provider.compactThread),
      Story.emit(Provider.turnRunning(t1)),

      Story.when(Thread.promoteQueued(t1, 0)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.turnStarts(t1, "follow-up"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "interrupted", "completed"]),
    );
  });

  it.effect("Send now releases a held command to run after an agent's turn", () => {
    const story = Story.make({ name: "send-now-held-command" });
    const t1 = Thread.ref("held-command");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "/compact"), Thread.queue(t1, "still held")),
      Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
      Story.runs(t1, ["failed", "queued:held", "queued:held"]),

      Story.when(Thread.send(t1, "agent work", { createdBy: "agent", creationSource: "mcp" })),
      Story.turnStarts(t1, /agent work/),
      Story.when(Thread.promoteQueued(t1, 0)),
      Story.runs(t1, ["failed", "queued", "queued:held", "running"]),
      Story.emit(Provider.turnCompleted(t1)),
      Story.call(Provider.compactThread, { threadId: t1 }),
      Story.succeed(Provider.compactThread),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "queued:held", "completed", "completed"]),
    );
  });

  it.effect.each(["disabled", "limited"] as const)(
    "Send now keeps a %s provider's command held, so other held work still runs",
    (reason) => {
      const story = Story.make({
        name: `send-now-held-${reason}`,
        defaultModel: codexModel,
        providers: {
          codex: { driver: "codex" },
          codex_alt: { driver: "codex", enabled: reason !== "disabled" },
        },
      });
      const { codex, codex_alt: alt } = story.providers;
      const t1 = Thread.ref(`held-${reason}`);
      const earlier = reason === "limited" ? (["failed"] as const) : [];
      return story(
        Story.when(
          Thread.create(t1, { modelSelection: reason === "limited" ? altModel : codexModel }),
        ),
        ...(reason === "limited"
          ? [
              Story.when(Thread.send(t1, "limited")),
              Story.turnStarts(t1, "limited"),
              Story.emit(
                Provider.turnFailed(t1, {
                  message: "Usage limit reached",
                  class: "usage_limit",
                  code: "usage_limit",
                  resetInMs: 60 * 60_000,
                }),
              ),
            ]
          : []),
        Story.when(Thread.send(t1, "active", { modelSelection: codexModel })),
        ...(reason === "limited"
          ? [Story.call(alt.unloadThread, { threadId: t1 }), Story.succeed(alt.unloadThread)]
          : []),
        Story.call(codex.startTurn, { threadId: t1, text: /active/ }),
        Story.succeed(codex.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.when(
          Thread.queue(t1, "agent-issue", {
            createdBy: "agent",
            creationSource: "server",
            modelSelection: codexModel,
          }),
          Thread.queue(t1, "/compact", { modelSelection: altModel }),
        ),
        Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
        Story.runs(t1, [...earlier, "failed", "queued:held", "queued:held"]),

        Story.when(
          Thread.send(t1, "tick", {
            createdBy: "agent",
            creationSource: "server",
            modelSelection: codexModel,
          }),
        ),
        Story.turnStarts(t1, /tick/),
        Story.when(Thread.promoteQueued(t1, 1)),
        Story.rejected(
          "OrchestratorDispatchError",
          reason === "disabled" ? /is disabled for this project/ : /Continue the limited thread/,
        ),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "agent-issue"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, [...earlier, "failed", "queued:held", "completed", "completed"]),
      );
    },
  );

  it.effect("Send now starts only the held message whose target turn just ended", () => {
    const story = Story.make({ name: "send-now-held-after-target-ended" });
    const t1 = Thread.ref("held-after-target-ended");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "follow-up"), Thread.queue(t1, "still held")),
      Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
      Story.when(Thread.send(t1, "agent work", { createdBy: "agent", creationSource: "mcp" })),
      Story.turnStarts(t1, /agent work/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "queued:held", "queued:held", "completed"]),
      Story.when(Thread.promoteQueued(t1, 0)),
      Story.turnStarts(t1, "follow-up"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "queued:held", "completed", "completed"]),
    );
  });

  it.effect.each(["misses the turn", "is declined", "waits on an ended turn"] as const)(
    "Send now still runs a held message next when its steer %s",
    (outcome) => {
      const story = Story.make({ name: "send-now-held-steer" });
      const t1 = Thread.ref("held-steer");
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "follow-up"), Thread.queue(t1, "still held")),
        Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
        Story.runs(t1, ["failed", "queued:held", "queued:held"]),
        Story.when(Thread.send(t1, "agent work", { createdBy: "agent", creationSource: "mcp" })),
        Story.turnStarts(t1, /agent work/),
        ...(outcome === "waits on an ended turn"
          ? [
              Story.emit(Provider.turnCompletedSnapshot(t1)),
              Story.when(Thread.promoteQueued(t1, 0)),
              Story.emit(Provider.turnCompleted(t1)),
            ]
          : [
              Story.when(Thread.promoteQueued(t1, 0)),
              Story.call(Provider.steerTurn, { threadId: t1, text: /follow-up/ }),
              ...(outcome === "is declined"
                ? [
                    Story.fail(Provider.steerTurn, Provider.steerDeclined()),
                    Story.emit(Provider.turnCompleted(t1)),
                  ]
                : [
                    Story.emit(Provider.turnCompleted(t1)),
                    Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
                  ]),
            ]),
        Story.turnStarts(t1, /follow-up/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) =>
          assert.deepEqual(
            p.runs.flatMap((run) => (run.status === "queued" ? [run.queueHeld] : [])),
            [true],
          ),
        ),
      );
    },
  );

  it.effect("[#70392] an agent's message refused for background work is not lost silently", () => {
    const target = Thread.ref("refused-send-target");
    const sender = Thread.ref("refused-send-sender");
    let held = false;
    return Story.make({
      name: "agent-send-background-refusal",
      providers: { codex: { hasPendingBackgroundWork: Effect.succeed(true) } },
    })(
      Story.runningTurn(sender, "Tell the other thread"),
      Story.runningTurn(target, "Start the build"),
      Story.emit(Provider.backgroundTasks(target, [{ taskId: "build", kind: "command" }])),
      Story.emit(Provider.turnCompleted(target)),
      Story.when(
        Thread.send(target, "PINEAPPLE-42", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: sender,
          deliveryIntent: "auto",
        }),
      ),
      Story.call(Provider.startTurn, { threadId: target, text: /PINEAPPLE-42/ }),
      Story.fail(
        Provider.startTurn,
        Provider.startError(new ClaudeBackgroundWorkBlocksQueryReplacementError()),
      ),
      // Either outcome is fine: the message waits for the work, or its sender hears of the refusal.
      Story.projection(target, (p) => {
        held = p.runs.at(-1)?.status !== "failed";
      }),
      Story.projection(sender, (p) => {
        assert.isTrue(
          held || p.messages.length > 1,
          "the message failed and its sender was never told",
        );
      }),
    );
  });
});
