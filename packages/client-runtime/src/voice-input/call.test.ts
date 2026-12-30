import { MessageId, RunId, NodeId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import { createReadAloudController } from "../readAloud.ts";
import { expect, it } from "vite-plus/test";
import { callReplies, callTurns, isPlaybackEcho } from "./call.ts";

const context = {
  version: 1 as const,
  records: [],
  voiceCall: { workModel: { instanceId: ProviderInstanceId.make("test"), model: "work" } },
};

it("reads the first sentence once and holds a task result through an interruption", () => {
  const spoken: string[] = [];
  const pending: Array<() => void> = [];
  const call = callReplies((text, started) => {
    if (started)
      pending.push(() => {
        started();
        spoken.push(text);
      });
    else spoken.push(text);
  });
  const runId = RunId.make("call");
  const userMessageId = MessageId.make("spoken");
  const runs = [{ id: runId, userMessageId }];
  const reply = {
    id: MessageId.make("reply"),
    role: "assistant" as const,
    runId,
    streaming: true,
    text: "One. Two",
  };
  call.update({ runs, messages: [{ ...reply, id: userMessageId, role: "user", context }, reply] });
  expect(spoken).toEqual([]);
  call.sent(userMessageId);
  call.update({ runs, messages: [{ ...reply, id: userMessageId, role: "user", context }, reply] });
  call.update({ runs, messages: [{ ...reply, id: userMessageId, role: "user", context }, reply] });
  expect(spoken).toEqual(["One."]);
  const resultRun = RunId.make("result");
  const result = {
    runs: [...runs, { id: resultRun, userMessageId: MessageId.make("notice") }],
    messages: [
      { ...reply, streaming: false, text: "One. Two." },
      {
        ...reply,
        role: "user" as const,
        id: MessageId.make("notice"),
        runId: resultRun,
        delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [NodeId.make("child")] },
      },
      {
        ...reply,
        id: MessageId.make("answer"),
        runId: resultRun,
        streaming: false,
        text: "Tests passed.",
      },
    ],
  };
  call.update({
    ...result,
    messages: result.messages
      .map((message) =>
        message.runId === resultRun && message.role === "assistant"
          ? { ...message, streaming: true, text: "Tests" }
          : message,
      )
      .slice(1),
  });
  call.interrupt();
  call.update(result);
  expect(spoken).toEqual(["One."]);
  call.resume();
  expect(pending).toHaveLength(1);
  pending.length = 0;
  call.interrupt();
  call.resume();
  expect(pending).toHaveLength(1);
  pending[0]!();
  call.interrupt();
  call.resume();
  call.update(result);
  expect(pending).toHaveLength(1);
  expect(spoken).toEqual(["One.", "Tests passed."]);
});

it("ignores a click, retains a pause, and does not echo the spoken answer", () => {
  const phases: string[] = [];
  const feed = callTurns(
    () => phases.push("start"),
    () => phases.push("sent"),
  );
  for (const amplitude of [0.2, 0, 0, 0, 0, 0, 0.12, 0.12, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 0]) {
    feed(new Float32Array(1600).fill(amplitude));
  }
  expect(phases).toEqual(["start", "sent"]);
  expect(isPlaybackEcho("IT is Rome.", "It is Rome!")).toBe(true);
  expect(isPlaybackEcho("Stop", "Stop at the station.")).toBe(false);
});

it("keeps typed replies private when a task completion steers their run", () => {
  const spoken: string[] = [];
  const call = callReplies((text) => spoken.push(text));
  const parentRunId = RunId.make("call");
  const runId = RunId.make("typed");
  const id = MessageId.make("spoken");
  call.sent(id);
  const typed = {
    id: MessageId.make("private"),
    runId,
    role: "assistant" as const,
    text: "Private reply.",
    streaming: false,
  };
  const projection = {
    runs: [
      { id: parentRunId, userMessageId: id },
      { id: runId, userMessageId: MessageId.make("typed-start") },
      { id: RunId.make("another"), userMessageId: MessageId.make("private-completion") },
    ],
    messages: [
      { ...typed, id, role: "user" as const, runId: parentRunId, context },
      typed,
      {
        ...typed,
        id: MessageId.make("completion"),
        role: "user" as const,
        delegatedCompletion: { parentRunId, generation: 1, taskIds: [NodeId.make("job")] },
      },
      { ...typed, id: MessageId.make("summary"), text: "Done." },
      { ...typed, id: MessageId.make("typed"), role: "user" as const },
      { ...typed, id: MessageId.make("next") },
      {
        ...typed,
        id: MessageId.make("private-completion"),
        role: "user" as const,
        runId: RunId.make("another"),
        delegatedCompletion: {
          parentRunId: runId,
          generation: 1,
          taskIds: [NodeId.make("private-job")],
        },
      },
      { ...typed, id: MessageId.make("private-summary"), runId: RunId.make("another") },
    ],
  };
  call.update(projection);
  call.update(projection);
  expect(call.owns(runId)).toBe(false);
  expect(spoken).toEqual([]);
});

it("does not read jobs from a voice run after someone steers it by typing", () => {
  const spoken: string[] = [];
  const call = callReplies((text) => spoken.push(text));
  const runId = RunId.make("call");
  const userMessageId = MessageId.make("voice");
  call.sent(userMessageId);
  const runs = [{ id: runId, userMessageId }];
  const message = {
    id: userMessageId,
    runId,
    role: "user" as const,
    context,
    text: "Hello.",
    streaming: false,
  };
  call.update({ runs, messages: [message] });
  expect(call.owns(runId)).toBe(true);
  const result = RunId.make("result");
  const messages = [
    message,
    { ...message, id: MessageId.make("typed") },
    {
      ...message,
      id: MessageId.make("notice"),
      runId: result,
      delegatedCompletion: {
        parentRunId: runId,
        generation: 1,
        taskIds: [NodeId.make("private-job")],
      },
    },
    {
      ...message,
      id: MessageId.make("summary"),
      runId: result,
      role: "assistant" as const,
      text: "Private result.",
    },
  ];
  const withResult = [...runs, { id: result, userMessageId: MessageId.make("notice") }];
  call.update({ runs: withResult, messages });
  call.update({ runs: withResult, messages: messages.slice(2) });
  expect(call.owns(runId)).toBe(false);
  expect(spoken).toEqual([]);
});

it("never grants playback to a typed run when a voice steer arrives before its answer", () => {
  const spoken: string[] = [];
  const call = callReplies((text) => spoken.push(text));
  const runId = RunId.make("typed");
  const userMessageId = MessageId.make("typed-root");
  const steer = MessageId.make("voice-steer");
  const message = {
    id: userMessageId,
    runId,
    role: "user" as const,
    text: "Typed.",
    streaming: false,
  };
  call.sent(steer);
  call.update({
    runs: [{ id: runId, userMessageId }],
    messages: [
      message,
      { ...message, id: steer, context },
      { ...message, id: MessageId.make("reply"), role: "assistant", text: "Typed answer." },
    ],
  });
  expect(call.owns(runId)).toBe(false);
  expect(spoken).toEqual([]);
});

it("revokes playback if a queued voice prompt is replaced with typed text under the same ID", () => {
  const call = callReplies(() => {
    throw new Error("Read a typed reply.");
  });
  const runId = RunId.make("edited");
  const userMessageId = MessageId.make("same-id");
  const runs = [{ id: runId, userMessageId }];
  const root = {
    id: userMessageId,
    runId,
    role: "user" as const,
    text: "Original",
    streaming: false,
  };
  call.sent(userMessageId);
  call.update({ runs, messages: [{ ...root, context }] });
  expect(call.owns(runId)).toBe(true);
  call.update({
    runs,
    messages: [
      { ...root, text: "Edited" },
      { ...root, role: "assistant", id: MessageId.make("answer") },
    ],
  });
  expect(call.owns(runId)).toBe(false);
});

it("speaks a streamed turn item before its message exists and reads only the final suffix", () => {
  const spoken: string[] = [];
  const call = callReplies((text, _started, range) =>
    spoken.push(range && "after" in range ? text.slice(range.after).trim() : text),
  );
  const runId = RunId.make("voice");
  const userMessageId = MessageId.make("question");
  const messageId = MessageId.make("answer");
  const runs = [{ id: runId, userMessageId }];
  const prompt = {
    id: userMessageId,
    role: "user" as const,
    text: "Question",
    streaming: false,
    context,
    runId,
  };
  const item = {
    type: "assistant_message" as const,
    runId,
    messageId,
    text: "One. Tw",
    streaming: true,
    status: "running" as const,
  };
  call.sent(userMessageId);
  call.update({ runs, messages: [prompt], turnItems: [item] });
  expect(spoken).toEqual(["One."]);
  const answer = {
    id: messageId,
    role: "assistant" as const,
    runId,
    text: "One. Two.",
    streaming: false,
  };
  call.update({ runs, messages: [prompt, answer], turnItems: [item] });
  call.update({ runs, messages: [prompt, answer] });
  expect(spoken).toEqual(["One.", "Two."]);
});

it("waits for ambiguous list markers and announces a wholly skipped reply once", async () => {
  const spoken: string[] = [];
  const controller = createReadAloudController(async (text) => ({
    play: async () => {
      spoken.push(text);
    },
    pause: () => {},
    stop: () => {},
    finished: Promise.resolve(),
  }));
  const settings = {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system" as const,
    skipCodeBlocks: true,
  };
  let playback = Promise.resolve();
  const call = callReplies((text, _started, range) => {
    playback = playback.then(() => controller.start("call", text, settings, range));
  });
  const runId = RunId.make("call");
  const userMessageId = MessageId.make("prompt");
  const runs = [{ id: runId, userMessageId }];
  const prompt = {
    id: userMessageId,
    runId,
    context,
    streaming: false,
    role: "user" as const,
    text: "Question",
  };
  const update = (id: string, text: string, streaming = false) =>
    call.update({
      runs,
      messages: [prompt, { id: MessageId.make(id), role: "assistant", runId, text, streaming }],
    });
  call.sent(userMessageId);
  update("withdrawn", "");
  update("list", "1.", true);
  update("list", "1. First\n2. Second");
  update("number", "56.", true);
  update("number", "56.");
  update("hidden", "```ts\nprivate. ", true);
  await playback;
  expect(spoken).toEqual(["First.\nSecond.", "56."]);
  update("hidden", "```ts\nprivate. text\n```");
  update("hidden", "```ts\nprivate. text\n```");
  update("mixed", "Done. ", true);
  update("mixed", "Done. ![image](secret)");
  update("fence", "Intro\n\n~~~ts\nfirst. ", true);
  update("fence", "Intro\n\n~~~ts\nfirst. secret\n~~~");
  update("indented", "    56.");
  update("nested", "1)     private. ", true);
  update("nested", "1)     private. secret");
  update("spaces", "Done. ", true);
  update("spaces", "Done.    56.");
  update("inline", "Done. ", true);
  update("inline", "Done. 1. First\n\n    private. secret");
  update("entity", "Done. ", true);
  update("entity", "Done. A &amp; B");
  await playback;
  expect(spoken.slice(2)).toEqual([
    "I can't read this reply aloud. Please check the chat.",
    "Done.",
    "Intro.",
    "I can't read this reply aloud. Please check the chat.",
    "I can't read this reply aloud. Please check the chat.",
    "Done.",
    "56.",
    "Done.",
    "1. First.",
    "Done.",
    "A & B.",
  ]);
});

it("drops an unseen cold reply when the next question is sent, keeping the older job", () => {
  const spoken: string[] = [];
  const call = callReplies((text) => spoken.push(text));
  const runs = ["first", "second"].map((id) => ({
    id: RunId.make(id),
    userMessageId: MessageId.make(id),
  }));
  const messages = runs.flatMap(({ id: runId, userMessageId: id }) => [
    { runId, id, role: "user" as const, context, text: "Question", streaming: false },
    {
      runId,
      id: MessageId.make(id + "-reply"),
      role: "assistant" as const,
      text: id + ".",
      streaming: false,
    },
  ]);
  call.sent(runs[0]!.userMessageId);
  call.interrupt();
  call.update({ runs, messages: messages.slice(0, 2) });
  call.sent(runs[1]!.userMessageId);
  call.resume();
  call.update({ runs, messages });
  expect(spoken).toEqual(["second."]);
  expect(call.owns(runs[0]!.id)).toBe(true);
  const result = { id: RunId.make("result"), userMessageId: MessageId.make("notice") };
  call.update({
    runs: [...runs, result],
    messages: [
      ...messages,
      {
        id: result.userMessageId,
        role: "user",
        text: "Task finished",
        runId: result.id,
        streaming: false,
        delegatedCompletion: {
          parentRunId: runs[0]!.id,
          generation: 1,
          taskIds: [NodeId.make("child")],
        },
      },
      {
        id: MessageId.make("summary"),
        role: "assistant",
        text: "Tests passed.",
        runId: result.id,
        streaming: false,
      },
    ],
  });
  expect(spoken).toEqual(["second.", "Tests passed."]);
});
