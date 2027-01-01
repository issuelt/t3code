import { expect, it } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type CaptainActivityItem } from "@t3tools/contracts/home";
import { privateMessages, selectHomeHost, technicalHost } from "./captain.logic";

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

it("uses the single readable Home without a desktop primary and never substitutes a chosen host", () => {
  const a = EnvironmentId.make("studio"),
    b = EnvironmentId.make("workshop");
  const one = [{ id: a, enabled: true }];
  expect(selectHomeHost(null, null, one)).toBe(a);
  expect(selectHomeHost(null, null, [...one, { id: b, enabled: true }])).toBeNull();
  expect(selectHomeHost(b, null, one)).toBe(b);
  expect(selectHomeHost(null, b, one)).toBe(b);
  expect(selectHomeHost(null, a, [...one, { id: b, enabled: true }])).toBe(a);
});
it("never substitutes a different Technical CoS when the selected worker is unavailable", () => {
  const a = EnvironmentId.make("studio"),
    b = EnvironmentId.make("workshop");
  const workers = [
    { environmentId: a, label: "Studio", mode: "enabled" as const, online: true, eligible: true },
    {
      environmentId: b,
      label: "Workshop",
      mode: "preferred" as const,
      online: true,
      eligible: true,
    },
  ];
  const config = { coordinationOnly: false, workers };
  expect(technicalHost(config, a, [a, b])).toBe(b);
  expect(technicalHost(config, a, [a])).toBeNull();
  workers[1]!.eligible = false;
  expect(technicalHost(config, a, [a, b])).toBe(a);
  expect(technicalHost({ ...config, coordinationOnly: true }, a, [a, b])).toBeNull();
  workers[0]!.eligible = false;
  expect(technicalHost(config, a, [a, b])).toBeNull();
  expect(technicalHost(null, a, [a])).toBe(a);
});
