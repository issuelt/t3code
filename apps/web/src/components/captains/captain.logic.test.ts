import { expect, it } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type CaptainActivityItem } from "@t3tools/contracts/home";
import { privateMessages } from "./captain.logic";

it("separates Home histories across machines and fresh starts, even when ids repeat", () => {
  const captain = { environmentId: EnvironmentId.make("a"), threadId: ThreadId.make("lead") };
  const message: CaptainActivityItem = {
    ...captain,
    homeEnvironmentId: captain.environmentId,
    homeThreadId: ThreadId.make("home:1"),
    id: 5,
    sender: "home",
    kind: "private",
    text: "local",
    time: "2027-01-01T00:00:00Z",
  };
  const elsewhere = EnvironmentId.make("b");
  const items = [
    message,
    { ...message, id: 4, homeEnvironmentId: elsewhere },
    { ...message, id: 3, environmentId: elsewhere },
    { ...message, id: 2, homeThreadId: ThreadId.make("home:2") },
    { ...message, id: 1, sender: "captain" as const },
    { ...message, id: 0, threadId: ThreadId.make("other") },
  ];
  const home = { environmentId: captain.environmentId, threadId: message.homeThreadId };
  expect(privateMessages(captain, home, items).map((m) => m.id)).toEqual([5, 1]);
  expect(
    privateMessages(captain, { ...home, environmentId: elsewhere }, items).map((m) => m.id),
  ).toEqual([4]);
  expect(
    privateMessages(captain, { ...home, threadId: ThreadId.make("home:fresh") }, items),
  ).toEqual([]);
});
