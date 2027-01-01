import { expect, it } from "@effect/vitest";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  appearanceInput,
  eligibleWorkers,
  importedReceiptBatches,
  receiptBatches,
  rosterEnvironment,
} from "../../../../mobile/src/features/home/captainClient.ts";
import { portraitSvg } from "../../../../mobile/src/features/home/captainPortrait.ts";
import { decodeInlineSvgDataUrl } from "../../ui/dataImageUri.ts";
import { isPresentedRoute } from "../../navigation/routePresentations.ts";

it("limits the roster to the selected connected Home or one default", () => {
  const shortcut = (name: string, connectionState = "connected") => ({
    thread: { environmentId: EnvironmentId.make(name), id: "home:current" },
    connectionState,
  });
  const homes = [shortcut("offline", "disconnected"), shortcut("first"), shortcut("second")];
  expect(rosterEnvironment(homes, null, null)).toBeUndefined();
  expect(
    rosterEnvironment([shortcut("first")], EnvironmentId.make("worker"), null),
  ).toBeUndefined();
  expect(
    rosterEnvironment([shortcut("first")], null, null, EnvironmentId.make("offline")),
  ).toBeUndefined();
  expect(rosterEnvironment(homes, null, "second:home:current")).toBe("second");
  expect(rosterEnvironment(homes, EnvironmentId.make("offline"), null)).toBeUndefined();
  expect(rosterEnvironment(homes, null, "offline:home:current")).toBeUndefined();
  expect(rosterEnvironment(homes, null, "missing:home:current")).toBeUndefined();
  expect(rosterEnvironment(homes, EnvironmentId.make("second"), "offline:home:current")).toBe(
    "second",
  );
});

it("leaves offline, paused, inaccessible and coordination-only hosts out of Technical selection", () => {
  const local = EnvironmentId.make("local");
  const worker = (name: string) => ({
    environmentId: EnvironmentId.make(name),
    label: name,
    mode: "preferred" as const,
    online: true,
    eligible: true,
  });
  const workers = [
    worker(local),
    worker("unpaired"),
    { ...worker("ineligible"), eligible: false },
    { ...worker("offline"), online: false },
    { ...worker("paused"), mode: "paused" as const },
    { ...worker("normal"), mode: "enabled" as const },
    worker("preferred"),
  ];
  const connected = new Set(
    workers.filter((w) => w.label !== "unpaired").map((w) => w.environmentId),
  );
  expect(
    eligibleWorkers(local, { coordinationOnly: true, workers }, connected).eligible.map(
      (w) => w.label,
    ),
  ).toEqual(["preferred", "normal"]);
  const routing = {
    coordinationOnly: false,
    workers: [{ ...worker(local), mode: "enabled" as const }, worker("preferred")],
  };
  expect(eligibleWorkers(local, routing, connected).technicalId).toBe("preferred");
  expect(eligibleWorkers(local, routing, new Set([local])).technicalId).toBeUndefined();
});

it("batches loaded runs within the server limit and invalidates a finished run", () => {
  const runs = Array.from({ length: 101 }, (_, n) => ({
    id: RunId.make("run" + n),
    userMessageId: MessageId.make("message" + n),
    status: "running" as const,
  }));
  const batches = receiptBatches(runs);
  expect(batches.get(runs[0]!.userMessageId)?.ids).toHaveLength(100);
  const last = runs[100]!;
  expect(batches.get(last.userMessageId)?.ids).toEqual([last.id]);
  expect(
    receiptBatches([{ ...last, status: "completed" }]).get(last.userMessageId)?.status,
  ).not.toEqual(batches.get(last.userMessageId)?.status);
  expect(isPresentedRoute("CaptainPanel")).toBe(true);
});

it("saves only appearance fields on the correct host and renders the chosen portrait as a local image", () => {
  const profile = {
    environmentId: EnvironmentId.make("host"),
    threadId: ThreadId.make("home:current"),
    name: "Home",
    job: "Home",
    shape: "spark",
    color: "#ffd46a",
    face: "smile",
    status: "idle" as const,
  };
  const appearance = { color: "#8ac7ff", shape: "arch", face: "glasses" };
  const result = appearanceInput(profile, appearance, profile);
  expect(result).toEqual({
    threadId: profile.threadId,
    homeAppearance: true,
    captain: { name: "Home", job: "Home", ...appearance },
  });
  expect(
    appearanceInput(profile, appearance, {
      ...profile,
      environmentId: EnvironmentId.make("other"),
    }),
  ).not.toHaveProperty("homeAppearance");
  const svg = portraitSvg(result.captain);
  expect(decodeInlineSvgDataUrl("data:image/svg+xml," + encodeURIComponent(svg))).toContain(
    appearance.color,
  );
});

it("batches only local runless prompts for imported receipts", () => {
  const rows = Array.from({ length: 101 }, (_, index) => ({
    visibility: "local",
    item: { type: "user_message", runId: null, messageId: MessageId.make("m" + index) },
  }));
  const batches = importedReceiptBatches([
    { ...rows[0], visibility: "inherited", item: { ...rows[0]!.item, messageId: "foreign" } },
    { ...rows[0], item: { ...rows[0]!.item, runId: "current", messageId: "live" } },
    { ...rows[0], item: { ...rows[0]!.item, type: "assistant_message", messageId: "answer" } },
    ...rows,
    rows[0],
  ] as unknown as Parameters<typeof importedReceiptBatches>[0]);
  expect(batches.size).toBe(101);
  expect(batches.get(rows[0]!.item.messageId)).toHaveLength(100);
  expect(batches.get(rows[100]!.item.messageId)).toEqual([rows[100]!.item.messageId]);
});
