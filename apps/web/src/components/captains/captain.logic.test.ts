import { expect, it } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type CaptainActivityItem } from "@t3tools/contracts/home";
import { selectHomeHost } from "@t3tools/client-runtime/state/home-shortcuts";
import { privateMessages, technicalHost } from "./captain.logic";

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
  expect(selectHomeHost(null, b, one)).toBe(a);
  expect(selectHomeHost(null, a, [...one, { id: b, enabled: true }])).toBeNull();
});
it("follows an enabled Home after .245 cached the first unconfigured host", () => {
  const local = EnvironmentId.make("local"),
    peer = EnvironmentId.make("peer");
  const off = { id: local, enabled: false },
    on = { id: peer, enabled: true };
  expect(selectHomeHost(null, local, [off, on])).toBe(peer);
  expect(selectHomeHost(local, local, [off, on])).toBe(peer);
  expect(selectHomeHost(peer, local, [off])).toBe(peer);
  expect(selectHomeHost(null, local, [{ ...off, enabled: true }, on])).toBeNull();
  expect(selectHomeHost(peer, local, [{ ...off, enabled: true }, on])).toBe(peer);
});
it("waits for loaded environments before setup and chooses one eligible host regardless of arrival order", () => {
  const a = EnvironmentId.make("a"),
    b = EnvironmentId.make("b");
  const local = { id: a, enabled: false },
    remote = { id: b, enabled: false };
  expect(selectHomeHost(null, a, [local], false)).toBeNull();
  expect(selectHomeHost(null, a, [local, { ...remote, enabled: true }], true)).toBe(b);
  expect(selectHomeHost(null, a, [{ ...local, canEnable: false }, remote])).toBe(b);
  expect(selectHomeHost(null, null, [local, remote])).toBe(
    selectHomeHost(null, null, [remote, local]),
  );
  expect(selectHomeHost(null, null, [remote, local])).toBe(a);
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
