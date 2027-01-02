import {
  createListThreadShellsAtom,
  type HomeShortcutEnvironment,
} from "@t3tools/client-runtime/state/home-shortcuts";
import { createCaptainRows, withoutCaptainRows } from "@t3tools/client-runtime/state/coordinators";
import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  finishThreadMessageJump,
  pendingThreadMessageJump,
} from "@t3tools/client-runtime/thread-message-jump";
import { HomeUnavailableError } from "@t3tools/contracts/home";
import type { ServerConfig } from "@t3tools/contracts/server";
import type {
  EnvironmentThreadShell,
  EnvironmentThreadStructure,
} from "@t3tools/client-runtime/state/models";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Effect from "effect/Effect";

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { createCaptainClient } from "./captainClient";
import { createPhoneHome, homeAction } from "../../state/phoneHome";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { CaptainListResult } from "@t3tools/contracts/home";
import { useDeliveryJump } from "./deliveryJump";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { CaptainMachines, PhoneHomeSettings } from "./CaptainMachines";
import { CaptainPanel, CaptainReceipts } from "./CaptainPanel";
import {
  CaptainShelf,
  ProjectCoordinatorSettings,
  type CaptainRowProps,
  type CaptainUI,
} from "./CaptainShelf";

const calls = vi.fn();
const allowed = Atom.make(true);
const operateAllowed = Atom.make(true).pipe(Atom.keepAlive);
const routingAllowed = Atom.make(true).pipe(Atom.keepAlive);
const activityAllowed = Atom.make(true).pipe(Atom.keepAlive);
const generation = Atom.make(1);
function command(label: string) {
  return {
    label,
    permissionAtom: () =>
      label === "captain.routing"
        ? routingAllowed
        : label === "captain.activity"
          ? activityAllowed
          : label === "captain.ensure" ||
              label === "captain.set" ||
              label === "home.enable" ||
              label === "home.disable"
            ? operateAllowed
            : allowed,
    requiredScopes: () => [],
    run: (_: unknown, input: unknown) =>
      Effect.suspend(() => {
        const answer = calls(label, input);
        return answer instanceof Promise ? Effect.promise(() => answer) : Effect.succeed(answer);
      }),
  };
}

const environmentId = EnvironmentId.make("hub");
const home = { environmentId, threadId: ThreadId.make("home:current") };
const peer = EnvironmentId.make("worker");
const target = { environmentId: peer, threadId: ThreadId.make("captain:engineering") };
const runId = RunId.make("r1");
const messageId = MessageId.make("m1");
const coordinator = { environmentId, threadId: ThreadId.make("captain:project") };
const projectId = ProjectId.make("project");
const homeScope = { homeEnvironmentId: environmentId, homeThreadId: home.threadId };

function Row({ detail, title, onPress, disabled, activity, danger, selected }: CaptainRowProps) {
  return (
    <>
      <button
        data-detail={detail}
        data-selected={selected}
        data-danger={danger}
        disabled={disabled}
        onClick={onPress}
      >
        {title}
      </button>
      {activity ? <button aria-label="activity" onClick={activity} /> : null}
    </>
  );
}

function setup(selectedKey: string | null = null, clones: boolean | "distinct" = false) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  const connected = Atom.make<readonly EnvironmentId[]>([environmentId, peer]).pipe(Atom.keepAlive);
  const config = (modern: boolean, routing = modern, shared = modern) =>
    ({
      settings: { home: { threadId: home.threadId } },
      environment: {
        capabilities: {
          captainHome: modern,
          captainProjects: modern,
          sharedCoordinators: shared,
          captainRouting: routing,
          captainReceipts: modern,
        },
      },
    }) as ServerConfig;
  const configs = Atom.make(
    new Map([
      [environmentId, config(true)],
      [peer, config(true)],
    ]),
  ).pipe(Atom.keepAlive);
  const runs = [
    { id: runId, userMessageId: messageId, status: "completed" },
    { id: RunId.make("r2"), userMessageId: MessageId.make("m2"), status: "failed" },
  ];
  const detail = Atom.make({
    projection: { runs, turnItems: [] },
  } as unknown as EnvironmentThreadStructure);
  const rows = createCaptainRows();
  registry.mount(rows);
  const shell = Atom.make<EnvironmentThreadShell | null>(null);
  const captains = createCaptainClient(
    {
      generation: () => generation,
      enableHome: command("home.enable"),
      disableHome: command("home.disable"),
      list: command("captain.list"),
      routing: command("captain.routing"),
      configure: command("captain.configure"),
      failover: command("home.failover"),
      pair: command("home.failover.configure"),
      receipts: command("captain.receipts"),
      ensure: command("captain.ensure"),
      activity: command("captain.activity"),
      set: command("captain.set"),
    },
    configs,
    connected,
    Atom.make(
      (clones ? [environmentId, peer] : [environmentId]).map((environmentId) => ({
        environmentId,
        id: projectId,
        title: clones === "distinct" && environmentId === peer ? "Remote" : "Example",
        workspaceRoot: "/example",
        repositoryIdentity:
          clones === true
            ? {
                canonicalKey: "github.com/example/app",
                rootPath: "/example",
                locator: {
                  source: "git-remote" as const,
                  remoteName: "origin",
                  remoteUrl: "https://github.com/example/app.git",
                },
              }
            : null,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "",
        updatedAt: "",
      })),
    ),
    (ref) => (ref.environmentId === peer ? shell : Atom.make(null)),
    () => detail,
  );
  const panel = vi.fn();
  const open = vi.fn();
  const copy = {
    working: "Working",
    waiting: "Waiting",
    approval: "Approval",
    input: "Input",
    failed: "Failed",
    decision: "Decision",
    attention: "Needs attention",
    technical: "Technical",
    activity: "Activity",
    openThread: "Open thread",
    projects: "Projects",
    reviewHomes: "Review Home conversations",
    homeHistory: "Home history",
    disableExtraHome:
      "Multiple Homes are active. Turn off an extra Home to keep one Home across devices.",
    disableHome: "Disable Home",
    confirmDisable: "Confirm disable",
    cancel: "Cancel",
    reconnectHome:
      "Reconnect your environments to find your Home. You can still open a conversation.",
    recoverHome: "Open your original conversation and choose Use as Home in Home actions.",
    updateHome: "Update the servers to recover Home. Your conversations are still available.",
    coordinator: "Project coordinator",
    on: "On",
    off: "Off",
    disableCoordinator: "Disable coordinator",
    replaceCoordinator: "Replace deleted coordinator",
    confirmSeparate: "Keep separate",
    enableCoordinator: "Enable coordinator",
    handed: (name: string) => "Sent to " + name,
    unavailable: "Unavailable",
  } as CaptainUI["copy"];
  const ui = { captains, copy, Row, panel, openThread: open };
  calls
    .mockReset()
    .mockImplementation(
      (
        tag: string,
        {
          environmentId: id,
          input,
        }: { environmentId: string; input: { role?: string; coordinator?: unknown } },
      ) => {
        const technical = { ...target, role: "technical", name: "Engineering", status: "idle" };
        switch (tag) {
          case "captain.routing":
            return {
              coordinators: [],
              coordinationOnly: false,
              workers: [
                { environmentId, eligible: true, online: true, mode: "enabled" },
                { environmentId: peer, eligible: true, online: true, mode: "preferred" },
              ],
            };
          case "captain.configure":
            return {
              workers: [],
              coordinationOnly: false,
              coordinators: input.coordinator ? [input.coordinator] : [],
            };
          case "captain.list":
            return {
              home: id === environmentId ? { ...home, name: "Home", status: "idle" } : null,
              captains:
                id === peer
                  ? [{ ...technical, role: "specialist", pinned: true, name: "Pinned" }]
                  : [],
            };
          case "captain.ensure":
            return input.role === "coordinator"
              ? { ...coordinator, role: "coordinator", name: "Project", projectId, status: "idle" }
              : technical;
          case "captain.receipts":
            return {
              items: [{ ...target, name: "Engineering", runId, deliveryRunId: "delivery" }],
            };
          case "captain.activity":
            return {
              items: [
                { ...target, ...homeScope, id: 1, time: "2027-01-01T00:00:00Z", text: "paired" },
                { ...target, ...homeScope, homeThreadId: "home:old", id: 2, text: "wrong pair" },
              ],
              next: null,
            };
          default:
            throw new Error(tag);
        }
      },
    );
  return {
    shell,
    rows,
    shelf: (
      <CaptainShelf
        rows={rows}
        {...ui}
        open={open}
        label="Home"
        home={home}
        selectedKey={selectedKey}
        fallback="Classic"
      />
    ),
    ui,
    registry,
    connected,
    configs,
    detail,
    config,
    open,
    panel,
    container,
    render: async (child: ReactNode) =>
      act(async () =>
        root.render(<RegistryContext.Provider value={registry}>{child}</RegistryContext.Provider>),
      ),
    click: async (title: string, index = 0) =>
      act(async () =>
        Array.from(container.querySelectorAll("button"))
          .filter((b) => b.textContent === title)
          .at(index)!
          .click(),
      ),
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
    },
  };
}

it("keeps Technical on Home even when a remote worker is preferred and puts coordinator opt-in in project settings", async () => {
  using view = setup();
  const { phoneHome } = personal(view, [environmentId]);
  const dispatch = calls.getMockImplementation()!;
  const verified = JSON.stringify(["repo", "github.com/example/app", ""]);
  calls.mockImplementation((tag, arg) => {
    if (tag === "captain.configure" && arg.input.coordinator.threadId === null)
      return { coordinators: [{ ...arg.input.coordinator, key: verified }] };
    if (tag === "captain.ensure" && arg.input.role === "technical")
      return {
        ...target,
        environmentId: arg.environmentId,
        role: "technical",
        name: "Engineering",
      };
    return dispatch(tag, arg);
  });
  await view.render(view.shelf);
  expect(view.container.textContent).not.toContain("Projects");
  expect(view.container.textContent).not.toContain("Example");
  expect(view.container.textContent).toMatch(/^HomeTechnicalPinned/);
  await view.click("Pinned");
  expect(view.open).toHaveBeenCalledWith(target, "Pinned");
  expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.ensure");
  await view.click("Technical");
  expect(calls).toHaveBeenCalledWith("captain.ensure", {
    environmentId,
    input: { role: "technical" },
  });
  expect(view.open).toHaveBeenLastCalledWith(
    { environmentId, threadId: target.threadId },
    "Engineering",
  );
  expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.activity");
  await view.render(
    <ProjectCoordinatorSettings
      {...view.ui}
      phoneHome={phoneHome}
      members={view.registry.get(view.ui.captains.projects)}
      open={view.open}
    />,
  );
  await view.click("Enable coordinator");
  expect(calls).toHaveBeenCalledWith("captain.ensure", {
    environmentId,
    input: { role: "coordinator", projectId, optIn: true },
  });
  expect(view.open).toHaveBeenLastCalledWith(coordinator, "Example");
  expect(
    calls.mock.calls
      .filter(([tag]) => tag === "captain.configure")
      .map(([, req]) => req.input.coordinator),
  ).toMatchObject([
    { enabled: false, threadId: null },
    { enabled: true, threadId: coordinator.threadId, key: verified },
  ]);
  await view.render(view.shelf);
  await act(async () =>
    view.registry.set(view.configs, new Map([[environmentId, view.config(false)]])),
  );
  expect(view.container.textContent).toBe("Classic");
});

it("hides .245 scratch coordinators but keeps pinned specialists", async () => {
  using view = setup(scopedThreadKey(coordinator));
  const dispatch = calls.getMockImplementation()!;
  view.registry.set(
    view.configs,
    new Map([
      [
        environmentId,
        {
          ...view.config(true, true, false),
          scratchWorkspaceRoot: "/example",
        },
      ],
    ]),
  );
  calls.mockImplementation((tag, arg) => {
    const value = dispatch(tag, arg);
    if (tag !== "captain.list") return value;
    return {
      ...value,
      captains: [
        {
          ...coordinator,
          projectId,
          role: "coordinator",
          name: "Scratch",
          pinned: true,
          status: "attention",
        },
        {
          ...coordinator,
          projectId,
          threadId: "specialist",
          role: "specialist",
          pinned: true,
          name: "Specialist",
          status: "idle",
        },
      ],
    };
  });
  await view.render(view.shelf);
  expect(view.container.textContent).toContain("Specialist");
  expect(view.container.textContent).not.toContain("Scratch");
  expect(view.container.textContent).not.toContain("Projects");
  expect(view.container.textContent).not.toContain("Example");
});

it.each([true, false])(
  "keeps both .245 histories and one active coordinator across two clones (pinned %s)",
  async (pinned) => {
    using view = setup(scopedThreadKey(coordinator), true);
    const dispatch = calls.getMockImplementation()!;
    const host = { environmentId: peer, projectId };
    const saved = {
      key: JSON.stringify(["repo", "github.com/example/app", ""]),
      host,
      members: [host, { environmentId, projectId }],
      threadId: target.threadId,
      enabled: true,
    };
    calls.mockImplementation((tag, arg) => {
      const value = dispatch(tag, arg);
      if (tag === "captain.routing") return { ...value, coordinators: [saved] };
      if (tag !== "captain.list") return value;
      const local = arg.environmentId === environmentId;
      return {
        ...value,
        captains: [
          {
            ...(local ? coordinator : target),
            role: "coordinator",
            projectId,
            name: local ? "Earlier" : "Chosen",
            status: "attention",
            pinned,
          },
        ],
      };
    });
    await view.render(view.shelf);
    await act(async () =>
      view.registry.set(view.shell, {
        runtime: { status: "running" },
        blockedOnThreadWait: true,
      } as EnvironmentThreadShell),
    );
    expect(view.container.querySelector('[data-detail*="Waiting"]')?.textContent).toBe("Example");
    expect(view.registry.get(view.rows).has(scopedThreadKey(target))).toBe(true);
    await view.click("Projects");
    const titles = Array.from(view.container.querySelectorAll("button")).map((b) => b.textContent);
    expect(titles.filter((t) => t === "Projects")).toHaveLength(1);
    expect(titles.filter((t) => t === "Example")).toHaveLength(1);
    expect(titles).not.toContain("Chosen");
    expect(titles).not.toContain("Earlier");
    expect(titles).not.toContain("Open thread");
    await view.click("Example");
    expect(view.open).toHaveBeenLastCalledWith(target, "Example");
    expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.ensure");
  },
);

it("shows only the elected coordinator's private decision and clears it while visible", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    using view = setup(null, true);
    const dispatch = calls.getMockImplementation()!;
    const host = { environmentId: peer, projectId };
    let pending = false;
    calls.mockImplementation((tag, arg) => {
      const value = dispatch(tag, arg);
      if (tag === "captain.routing")
        return {
          ...value,
          coordinators: [
            {
              key: JSON.stringify(["repo", "github.com/example/app", ""]),
              host,
              members: [host, { environmentId, projectId }],
              enabled: true,
              threadId: target.threadId,
            },
          ],
        };
      if (tag !== "captain.list") return value;
      return {
        ...value,
        captains: [
          {
            ...target,
            environmentId: arg.environmentId,
            projectId,
            role: "coordinator",
            name: "Chosen",
            status: "attention",
            privateAttention: true,
            privateDecision: arg.environmentId !== peer || pending,
          },
        ],
      };
    });
    await view.render(view.shelf);
    const elected = () =>
      Array.from(view.container.querySelectorAll("button")).filter(
        (b) => b.textContent === "Example",
      );
    expect(elected()).toHaveLength(1);
    expect(elected()[0]?.getAttribute("data-danger")).toBe("false");
    pending = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(elected()[0]?.getAttribute("data-detail")).toContain("Activity  Decision");
    expect(elected()[0]?.getAttribute("data-danger")).toBe("true");
    await act(async () => (elected()[0]!.nextElementSibling as HTMLButtonElement).click());
    expect(view.panel).toHaveBeenCalledWith({ home, target, name: "Example", mode: "activity" });
    pending = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(elected()[0]?.getAttribute("data-detail")).not.toContain("Decision");
    expect(elected()[0]?.getAttribute("data-danger")).toBe("false");
    expect(
      calls.mock.calls.filter(([tag, arg]) => tag === "captain.list" && arg.environmentId === peer),
    ).toHaveLength(3);
    await view.render(null);
    calls.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(calls).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["Home", "project settings"])(
  "opens the saved host directly, then opts out and reuses its exact thread in %s",
  async (entry) => {
    using view = setup();
    const dispatch = calls.getMockImplementation()!;
    const host = { environmentId, projectId };
    let saved = {
      key: JSON.stringify(["project", environmentId, projectId]),
      host,
      members: [host],
      threadId: coordinator.threadId,
      enabled: true,
    };
    calls.mockImplementation((tag, arg) => {
      if (tag === "captain.configure")
        saved = arg.input.coordinator.enabled
          ? arg.input.coordinator
          : { ...arg.input.coordinator, revision: 1 };
      const value = dispatch(tag, arg);
      return tag === "captain.routing" ? { ...value, coordinators: [saved] } : value;
    });
    if (entry === "project settings") {
      const { phoneHome } = personal(view, [environmentId]);
      await view.render(
        <ProjectCoordinatorSettings
          {...view.ui}
          phoneHome={phoneHome}
          members={view.registry.get(view.ui.captains.projects)}
          open={view.open}
        />,
      );
      expect(view.container.textContent).toContain("Project coordinator");
    } else {
      await view.render(view.shelf);
      await view.click("Projects");
      const activity = Array.from(view.container.querySelectorAll("button")).find(
        (button) => button.textContent === "Example",
      )?.nextElementSibling;
      expect(activity?.getAttribute("aria-label")).toBe("activity");
      await act(async () => (activity as HTMLButtonElement).click());
      expect(view.panel).toHaveBeenCalledWith({
        target: coordinator,
        home,
        name: "Example",
        mode: "activity",
      });
    }
    expect(view.open).not.toHaveBeenCalled();
    await view.click("Example");
    expect(view.open).toHaveBeenCalledWith(coordinator, "Example");
    expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.ensure");
    await view.click("Disable coordinator");
    expect(saved.enabled).toBe(false);
    expect(view.open).toHaveBeenCalledTimes(1);
    if (entry === "Home") {
      expect(view.container.textContent).not.toContain("Example");
      const { phoneHome } = personal(view, [environmentId]);
      await view.render(
        <ProjectCoordinatorSettings
          {...view.ui}
          phoneHome={phoneHome}
          members={view.registry.get(view.ui.captains.projects)}
          open={view.open}
        />,
      );
    }
    await view.click("Enable coordinator");
    expect(calls).toHaveBeenCalledWith("captain.ensure", {
      environmentId,
      input: {
        role: "coordinator",
        projectId,
        optIn: true,
        expectedThreadId: coordinator.threadId,
      },
    });
    expect(saved).toMatchObject({ enabled: true, threadId: coordinator.threadId, revision: 1 });
    expect(view.open).toHaveBeenCalledTimes(2);
  },
);

it("waits for explicit confirmation before reserving a project with an offline folder", async () => {
  using view = setup();
  const { phoneHome } = personal(view, [environmentId]);
  const dispatch = calls.getMockImplementation()!;
  calls.mockImplementation((tag, arg) => {
    if (
      tag === "captain.configure" &&
      !arg.input.coordinator.threadId &&
      arg.input.offlineConfirmation !== "specific"
    )
      throw new HomeUnavailableError({
        message: "Offline folder",
        offlineConfirmation: "specific",
      });
    return dispatch(tag, arg);
  });
  await view.render(
    <ProjectCoordinatorSettings
      {...view.ui}
      phoneHome={phoneHome}
      members={view.registry.get(view.ui.captains.projects)}
      open={view.open}
    />,
  );
  await view.click("Enable coordinator");
  expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.ensure");
  expect(view.container.textContent).toContain("Offline folder");
  expect(view.container.textContent).toContain("Keep separate");
  await view.click("Keep separate");
  expect(view.open).toHaveBeenCalledWith(coordinator, "Example");
});

it("keeps unopted-in .245 coordinators out of the shelf until enabled in project settings", async () => {
  using view = setup();
  const dispatch = calls.getMockImplementation()!;
  calls.mockImplementation((tag, arg) => {
    const value = dispatch(tag, arg);
    if (tag !== "captain.list" || arg.environmentId !== environmentId) return value;
    return {
      ...value,
      captains: [
        {
          ...coordinator,
          projectId,
          role: "coordinator",
          status: "idle",
          name: "Earlier",
          pinned: false,
        },
      ],
    };
  });
  await view.render(view.shelf);
  expect(view.container.textContent).not.toContain("Projects");
  expect(view.container.textContent).not.toContain("Open thread");
  expect(view.container.textContent).not.toContain("Earlier");
  expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.ensure");
});

it("requires confirmation after deletion and only accepts the verified successor", async () => {
  using view = setup();
  const { phoneHome } = personal(view, [environmentId]);
  const dispatch = calls.getMockImplementation()!;
  const host = { environmentId, projectId };
  const saved = {
    key: JSON.stringify(["project", environmentId, projectId]),
    host,
    members: [host],
    threadId: coordinator.threadId,
    enabled: false,
  };
  const replacement = ThreadId.make("captain:replacement");
  let verified = false;
  calls.mockImplementation((tag, arg) => {
    const value = dispatch(tag, arg);
    if (tag === "captain.routing") return { ...value, coordinators: [saved] };
    if (tag !== "captain.ensure") return value;
    if (!arg.input.replaceDeleted)
      throw new HomeUnavailableError({
        message: "Deleted",
        deletedCoordinator: coordinator.threadId,
      });
    return {
      ...value,
      threadId: replacement,
      ...(verified ? { replacesThreadId: coordinator.threadId } : {}),
    };
  });
  await view.render(
    <ProjectCoordinatorSettings
      {...view.ui}
      phoneHome={phoneHome}
      members={view.registry.get(view.ui.captains.projects)}
      open={view.open}
    />,
  );
  await view.click("Enable coordinator");
  expect(view.container.textContent).toContain("Replace deleted coordinator");
  await view.click("Replace deleted coordinator");
  expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.configure");
  expect(view.open).not.toHaveBeenCalled();
  verified = true;
  await view.click("Enable coordinator");
  await view.click("Replace deleted coordinator");
  expect(calls).toHaveBeenCalledWith("captain.configure", {
    environmentId,
    input: {
      homeThreadId: home.threadId,
      replacesThreadId: coordinator.threadId,
      coordinator: { ...saved, enabled: true, threadId: replacement },
    },
  });
  expect(view.open).toHaveBeenCalledWith({ environmentId, threadId: replacement }, "Example");
});

it("opens a specialist's private decision without expanding Projects or starting work", async () => {
  using view = setup();
  const dispatch = calls.getMockImplementation()!;
  const specialist = { environmentId, threadId: ThreadId.make("specialist") };
  calls.mockImplementation((tag, request) => {
    const result = dispatch(tag, request);
    if (tag !== "captain.list" || request.environmentId !== environmentId) return result;
    return {
      ...result,
      captains: [
        {
          ...specialist,
          projectId,
          role: "specialist",
          name: "Design",
          pinned: false,
          status: "attention",
          privateDecision: true,
          privateAttention: true,
        },
      ],
    };
  });
  await view.render(view.shelf);
  expect(view.container.textContent).not.toContain("Example");
  expect(view.container.querySelector('[data-danger="true"]')?.textContent).toBe("Projects");
  const blocked = Array.from(view.container.querySelectorAll('[data-danger="true"]')).find(
    (node) => node.textContent === "Design",
  );
  expect(blocked?.getAttribute("data-detail")).toContain("Activity  Decision");
  await act(async () => {
    (blocked!.nextElementSibling as HTMLButtonElement).click();
  });
  expect(view.panel).toHaveBeenCalledWith({
    target: specialist,
    home,
    name: "Design",
    mode: "activity",
  });
  expect(view.open).not.toHaveBeenCalled();
  expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.activity");
  await view.click("Projects");
  expect(view.container.textContent).toContain("Example");
  expect(view.container.textContent?.match(/Design/g)).toHaveLength(1);
  expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.ensure");
});

it("shares a receipt batch, opens only its paired history on demand, and hides it on disconnect", async () => {
  using view = setup();
  await view.render(
    <>
      <CaptainReceipts {...view.ui} home={home} runId={runId} messageId={messageId} />
      <CaptainReceipts
        {...view.ui}
        home={home}
        runId={RunId.make("r2")}
        messageId={MessageId.make("m2")}
      />
    </>,
  );
  expect(view.container.textContent).toBe("Sent to Engineering");
  expect(calls.mock.calls.map(([tag]) => tag)).toEqual(["captain.receipts"]);
  await view.click("Sent to Engineering");
  expect(view.open).toHaveBeenCalledWith(target, "Engineering");
  expect(view.panel).not.toHaveBeenCalled();
  await act(async () =>
    view.container.querySelector<HTMLButtonElement>('[aria-label="activity"]')!.click(),
  );
  const params = { home, target, mode: "activity" as const, name: "Engineering" };
  expect(view.panel).toHaveBeenCalledWith(params);
  await view.render(<CaptainPanel {...view.ui} params={params} close={() => {}} />);
  expect(calls).toHaveBeenLastCalledWith("captain.activity", {
    environmentId: peer,
    input: { ...homeScope, threadId: target.threadId },
  });
  expect(view.container.textContent).toContain("paired");
  expect(view.container.textContent).not.toContain("wrong pair");
  await act(async () => view.registry.set(view.connected, [environmentId]));
  expect(view.container.textContent).toBe("Unavailable");
  await act(async () => view.registry.set(view.connected, [environmentId, peer]));
  expect(view.container.textContent).toContain("paired");
  await act(async () => view.registry.set(allowed, false));
  expect(view.container.textContent).toBe("Unavailable");
  expect(calls.mock.calls.filter(([tag]) => tag === "captain.activity")).toHaveLength(2);
});

it("checks the running turn again on captain completion and shows only confirmed deliveries", async () => {
  using view = setup();
  const update = (toolName: string) =>
    view.registry.set(view.detail, {
      projection: {
        runs: [{ id: runId, userMessageId: messageId, status: "running" }],
        turnItems: [{ id: toolName, toolName, runId, type: "dynamic_tool", status: "completed" }],
      },
    } as unknown as EnvironmentThreadStructure);
  const release = view.registry.mount(view.detail);
  update("other");
  calls.mockReturnValueOnce({ items: [] });
  await view.render(
    <CaptainReceipts {...view.ui} home={home} runId={runId} messageId={messageId} />,
  );
  await act(async () => update("unrelated"));
  expect(calls).toHaveBeenCalledTimes(1);
  expect(view.container.textContent).toBe("");
  await act(async () => update("mcp__t3_code__t3_captain"));
  expect(calls).toHaveBeenCalledTimes(2);
  expect(view.container.textContent).toBe("Sent to Engineering");
  release();
});

it("resolves imported messages on the promoted Home and opens only the original private pair", async () => {
  using view = setup();
  const originalHomeEnvironmentId = EnvironmentId.make("original");
  const second = MessageId.make("other");
  const release = view.registry.mount(view.detail);
  view.registry.set(view.detail, {
    projection: {
      runs: [],
      visibleTurnItems: [messageId, second].map((id) => ({
        visibility: "local",
        sourceThreadId: home.threadId,
        item: { type: "user_message", messageId: id, runId: null },
      })),
    },
  } as unknown as EnvironmentThreadStructure);
  const receipt = {
    ...target,
    name: "Engineering",
    messageId,
    homeEnvironmentId: originalHomeEnvironmentId,
    deliveryRunId: "delivered",
  };
  calls.mockReturnValueOnce({
    items: [],
    imported: [receipt, receipt, { ...receipt, messageId: "unknown", name: "Wrong" }],
  });
  await view.render(
    <>
      <CaptainReceipts {...view.ui} home={home} runId={null} messageId={messageId} />
      <CaptainReceipts {...view.ui} home={home} runId={null} messageId={second} />
    </>,
  );
  expect(calls).toHaveBeenCalledTimes(1);
  expect(calls).toHaveBeenCalledWith("captain.receipts", {
    environmentId,
    input: { homeThreadId: home.threadId, runIds: [], importedMessageIds: [messageId, second] },
  });
  expect(view.container.textContent).toBe("Sent to Engineering");
  await view.click("Sent to Engineering");
  expect(view.open).toHaveBeenCalledWith(target, "Engineering");
  await act(async () =>
    view.container.querySelector<HTMLButtonElement>('[aria-label="activity"]')!.click(),
  );
  const params = {
    home,
    originalHomeEnvironmentId,
    target,
    mode: "activity" as const,
    name: "Engineering",
  };
  expect(view.panel).toHaveBeenCalledWith(params);
  calls.mockReturnValueOnce({
    items: [
      {
        ...target,
        ...homeScope,
        id: 1,
        homeEnvironmentId: originalHomeEnvironmentId,
        text: "original pair",
      },
      { ...target, ...homeScope, id: 2, text: "new pair" },
    ],
    next: null,
  });
  await view.render(<CaptainPanel {...view.ui} params={params} close={() => {}} />);
  expect(calls).toHaveBeenLastCalledWith("captain.activity", {
    environmentId: peer,
    input: {
      threadId: target.threadId,
      homeThreadId: home.threadId,
      homeEnvironmentId: originalHomeEnvironmentId,
    },
  });
  expect(view.container.textContent).toContain("original pair");
  expect(view.container.textContent).not.toContain("new pair");
  await act(async () => view.registry.set(view.connected, [peer]));
  expect(view.container.textContent).toBe("Unavailable");
  release();
});

it("keeps Home's Technical CoS visible without settings permission", async () => {
  using view = setup();
  view.registry.set(routingAllowed, false);
  await view.render(view.shelf);
  expect(calls.mock.calls.map(([tag]) => tag)).toEqual(["captain.list", "captain.list"]);
  expect(view.container.textContent).toContain("Home");
  expect(view.container.textContent).toContain("Technical");
  expect(view.container.textContent).not.toContain("Activity");
  await act(async () =>
    view.registry.set(view.configs, new Map([[environmentId, view.config(true, false)]])),
  );
  expect(view.container.textContent).toContain("Technical");
  expect(view.container.textContent).not.toContain("Pinned");
});

it("refreshes an already visible roster after private activity closes", async () => {
  using view = setup();
  const params = { home, target, mode: "activity" as const, name: "Engineering" };
  const show = (activity: boolean) =>
    view.render(
      <>
        {view.shelf}
        {activity ? <CaptainPanel {...view.ui} params={params} close={() => {}} /> : null}
      </>,
    );
  await show(false);
  await show(true);
  const lists = () =>
    calls.mock.calls.filter(([tag, arg]) => tag === "captain.list" && arg.environmentId === peer);
  expect(lists()).toHaveLength(1);
  const original = calls.getMockImplementation()!;
  calls.mockImplementation((tag, arg) =>
    tag === "captain.list" && arg.environmentId === peer
      ? {
          captains: [
            { ...target, role: "specialist", pinned: true, name: "Pinned", status: "attention" },
          ],
        }
      : original(tag, arg),
  );
  await show(false);
  expect(lists()).toHaveLength(2);
  expect(calls.mock.calls.filter(([tag]) => tag === "captain.list")).toHaveLength(3);
  expect(view.container.querySelector('[data-danger="true"]')?.textContent).toBe("Pinned");
});

it("opens only the confirmed delivery run when the target loads without Activity permission", async () => {
  using view = setup();
  view.registry.set(activityAllowed, false);
  const key = scopedThreadKey(target);
  const prompt = MessageId.make("delivered-prompt");
  function Timeline({ loaded }: { loaded: boolean }) {
    useDeliveryJump(
      key,
      loaded
        ? [
            { id: runId, userMessageId: messageId },
            { id: RunId.make("delivery"), userMessageId: prompt },
          ]
        : [],
    );
    return null;
  }
  await view.render(
    <CaptainReceipts {...view.ui} home={home} runId={runId} messageId={messageId} />,
  );
  expect(view.container.querySelector('[aria-label="activity"]')).toBeNull();
  await act(async () => view.registry.set(view.connected, [environmentId]));
  await view.click("Sent to Engineering");
  expect(view.open).not.toHaveBeenCalled();
  await act(async () => view.registry.set(view.connected, [environmentId, peer]));
  await view.click("Sent to Engineering");
  expect(view.open).toHaveBeenCalledWith(target, "Engineering");
  await view.render(<Timeline loaded={false} />);
  expect(pendingThreadMessageJump(key)).toBeNull();
  await view.render(<Timeline loaded />);
  expect(pendingThreadMessageJump(key)).toBe(prompt);
  finishThreadMessageJump(key);
  expect(calls.mock.calls.map(([tag]) => tag)).toEqual(["captain.receipts"]);
});

it("keeps Home's Technical CoS row stable when remote workers are ineligible", async () => {
  using view = setup();
  const original = calls.getMockImplementation()!;
  calls.mockImplementation((tag, arg) =>
    tag === "captain.routing"
      ? {
          coordinationOnly: true,
          workers: [
            { environmentId, eligible: true, online: true, mode: "preferred" },
            { environmentId: peer, eligible: false, online: true, mode: "enabled" },
          ],
        }
      : original(tag, arg),
  );
  await view.render(view.shelf);
  expect(view.container.textContent).toContain("Technical");
  expect(view.container.textContent).not.toContain("Activity");
  await view.click("Technical");
  expect(calls).toHaveBeenCalledWith("captain.ensure", {
    environmentId,
    input: { role: "technical" },
  });
});

it("does not render standalone Activity rows for paused remote Technical CoS", async () => {
  using view = setup(scopedThreadKey(target));
  const dispatch = calls.getMockImplementation()!;
  const designer = { environmentId: peer, threadId: ThreadId.make("specialist:design") };
  calls.mockImplementation((tag, arg) => {
    if (tag === "captain.routing")
      return {
        coordinationOnly: true,
        workers: [
          { environmentId: peer, label: "Workshop", mode: "paused", online: true, eligible: false },
        ],
      };
    if (tag === "captain.list" && arg.environmentId === peer)
      return {
        captains: [
          {
            ...target,
            name: "Engineering",
            role: "technical",
            pinned: true,
            status: "attention",
            privateDecision: true,
          },
          { ...designer, name: "Design", role: "specialist", pinned: false, status: "attention" },
        ],
      };
    return dispatch(tag, arg);
  });
  await view.render(view.shelf);
  expect(view.container.textContent).not.toContain("Activity");
  expect(view.container.textContent).not.toContain("Design");
  expect(view.container.textContent).not.toContain("Projects");
  expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.ensure");
  expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.activity");
});

it("keeps a selected coordinator reachable before project sync without exposing unrelated hosts", async () => {
  using view = setup(scopedThreadKey(coordinator));
  const dispatch = calls.getMockImplementation()!;
  const other = { environmentId, threadId: ThreadId.make("other") };
  calls.mockImplementation((tag, arg) => {
    const value = dispatch(tag, arg);
    if (tag !== "captain.list" || arg.environmentId !== environmentId) return value;
    return {
      ...value,
      captains: [
        { ...coordinator, projectId, role: "coordinator", name: "Coordinator", status: "idle" },
        { ...other, projectId: "missing", role: "coordinator", name: "Other", status: "attention" },
        { ...other, environmentId: peer, name: "Foreign", role: "specialist", status: "attention" },
      ],
    };
  });
  await view.render(view.shelf);
  expect(view.container.textContent).not.toContain("Foreign");
  expect(view.container.textContent).not.toContain("Other");
  expect(view.container.querySelector('[data-selected="true"]')?.textContent).toBe("Example");
  await view.click("Projects");
  expect(view.container.textContent).not.toContain("Foreign");
  expect(view.container.querySelector('[data-selected="true"]')?.textContent).toBe("Example");
  expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.ensure");
});

it.each([
  { routing: false, operate: true },
  { routing: true, operate: false },
  { routing: false, operate: false },
])(
  "keeps remote Technical CoS out of Activity rows while preserving panel access (routing=$routing, operate=$operate)",
  async ({ routing, operate }) => {
    using view = setup();
    view.registry.set(routingAllowed, routing);
    view.registry.set(operateAllowed, operate);
    const dispatch = calls.getMockImplementation()!;
    calls.mockImplementation((tag, arg) =>
      tag === "captain.list" && arg.environmentId === peer
        ? {
            captains: [
              {
                ...target,
                name: "Engineering",
                role: "technical",
                status: "attention",
                privateDecision: true,
              },
            ],
          }
        : dispatch(tag, arg),
    );
    await view.render(view.shelf);
    expect(view.container.textContent).not.toContain("Activity");
    expect(view.container.textContent).not.toContain("Projects");
    expect(view.container.textContent).not.toContain("Example");
    expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.ensure");
    expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.set");
    expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.activity");
    await view.render(
      <CaptainPanel
        {...view.ui}
        params={{ target, home, name: "Engineering", mode: "activity" }}
        close={() => {}}
      />,
    );
    expect(view.container.textContent).toContain("paired");
    expect(view.container.textContent).not.toContain("wrong pair");
    expect(calls.mock.calls.filter(([tag]) => tag === "captain.routing")).toHaveLength(
      routing ? 1 : 0,
    );
    await act(async () => view.registry.set(activityAllowed, false));
    expect(view.container.textContent).toBe("Unavailable");
    await view.render(view.shelf);
    expect(view.container.textContent).not.toContain("Activity");
  },
);

it("waits for both phone connections and only enables or disables Home on explicit confirmation", async () => {
  using view = setup();
  const environments = Atom.make<readonly HomeShortcutEnvironment[]>(
    [environmentId, peer].map((id) => ({
      environmentId: id,
      environmentLabel: id,
      isEnabled: true,
      connectionState: "connected" as const,
    })),
  );
  const ready = Atom.make(false);
  const off = {
    ...view.config(true),
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: { instanceId: "codex", model: "local" },
    },
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [{ slug: "local", isCustom: false, capabilities: null }],
      },
    ],
  } as unknown as ServerConfig;
  view.registry.set(view.configs, new Map([[environmentId, off]]));
  const copy = {
    ...view.ui.copy,
    enableHome: "Enable Home",
    disableHome: "Disable Home",
    confirmDisable: "Confirm disable",
    cancel: "Cancel",
  };
  calls.mockImplementation((tag) =>
    tag === "home.enable" ? { threadId: home.threadId } : undefined,
  );
  const saved = Atom.make<ScopedThreadRef | null>(null).pipe(Atom.keepAlive);
  const clear = vi.fn((value: ScopedThreadRef | null) => view.registry.set(saved, value));
  const phoneHome = createPhoneHome(
    {
      saved,
      configs: view.configs,
      environmentsAtom: environments,
      isReadyAtom: ready,
      canRead: () => allowed,
      canOperate: () => operateAllowed,
    },
    clear,
  );
  await view.render(
    <PhoneHomeSettings {...view.ui} copy={copy} phoneHome={phoneHome} open={view.open} />,
  );
  await act(async () => view.registry.set(ready, true));
  expect(view.container.textContent).not.toContain("Enable Home");
  const connected = view.registry.get(environments);
  await act(async () =>
    view.registry.set(
      environments,
      connected.map((e) => (e.environmentId === peer ? { ...e, connectionState: "offline" } : e)),
    ),
  );
  expect(view.container.textContent).not.toContain("Enable Home");
  await act(async () => {
    view.registry.set(saved, { ...home, environmentId: peer });
    view.registry.set(
      environments,
      connected.filter((e) => e.environmentId !== peer),
    );
  });
  expect(view.container.textContent).not.toContain("Enable Home");
  await act(async () => phoneHome.forget(view.registry, environmentId));
  expect(clear).not.toHaveBeenCalled();
  expect(view.container.textContent).not.toContain("Enable Home");
  await act(async () => phoneHome.forget(view.registry, peer));
  expect(clear).toHaveBeenCalledWith(null);
  expect(view.container.textContent).toContain("Enable Home");
  await act(async () => view.registry.set(environments, connected));
  expect(view.container.textContent).not.toContain("Enable Home");
  await act(async () =>
    view.registry.set(
      view.configs,
      new Map([
        [environmentId, off],
        [peer, view.config(true)],
      ]),
    ),
  );
  expect(view.container.textContent).not.toContain("Enable Home");
  expect(view.container.textContent).not.toContain("Disable Home");
  expect(calls).not.toHaveBeenCalled();
  await act(async () =>
    view.registry.set(
      view.configs,
      new Map([
        [environmentId, off],
        [
          peer,
          {
            ...view.config(true),
            environment: {
              ...view.config(true).environment,
              capabilities: { ...view.config(true).environment.capabilities, homeOwnership: true },
            },
          },
        ],
      ]),
    ),
  );
  await view.click("Disable Home");
  expect(calls).not.toHaveBeenCalled();
  await view.click("Confirm disable");
  expect(calls).toHaveBeenLastCalledWith("home.disable", {
    environmentId: peer,
    input: { expectedThreadId: home.threadId },
  });
  await act(async () =>
    view.registry.set(
      view.configs,
      new Map([
        [environmentId, off],
        [peer, off],
      ]),
    ),
  );
  await view.click("Enable Home");
  expect(calls).toHaveBeenLastCalledWith("home.enable", {
    environmentId,
    input: { modelSelection: off.settings.defaultModelSelection },
  });
  await act(async () => view.registry.set(operateAllowed, false));
  expect(view.container.textContent).not.toContain("Enable Home");
});

it("configures routing and explicitly accepts the matching offer before enabling a phone backup", async () => {
  using view = setup();
  const homeServer = view.config(true);
  const config = {
    ...homeServer,
    environment: {
      ...homeServer.environment,
      capabilities: { ...homeServer.environment.capabilities, homeFailover: true },
    },
  };
  const peerConfig = {
    ...config,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: { instanceId: "codex", model: "local" },
    },
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [{ slug: "local", isCustom: false, capabilities: null }],
      },
    ],
  } as unknown as ServerConfig;
  view.registry.set(
    view.configs,
    new Map([
      [environmentId, config],
      [peer, peerConfig],
    ]),
  );
  const copy = {
    ...view.ui.copy,
    machines: "Machines",
    coordination: "Coordinate",
    save: "Save",
    backup: "Backup",
    invite: "Invite",
    enable: "Enable",
    accept: "Accept",
    disarm: "Disarm",
  };
  const writes: unknown[] = [];
  let offered = false,
    waiting = false,
    armed = false;
  calls.mockImplementation((tag, { environmentId: id, input }) => {
    if (tag === "captain.routing")
      return {
        coordinationOnly: false,
        workers: [
          { label: "Desk", environmentId, mode: "enabled", online: true },
          { label: "Lab", environmentId: peer, mode: "paused", online: true },
        ],
      };
    if (tag === "home.failover")
      return id === environmentId
        ? {
            role: armed ? "primary" : "off",
            state: armed ? "active" : "off",
            offers: [],
            canDisable: true,
            peerEnvironmentId: armed ? peer : undefined,
          }
        : {
            role: waiting ? "backup" : "off",
            state: waiting ? "waiting" : "off",
            peerEnvironmentId: environmentId,
            homeThreadId: home.threadId,
            offers:
              offered && !waiting
                ? [
                    {
                      primaryEnvironmentId: environmentId,
                      homeThreadId: home.threadId,
                      sessionId: "session",
                    },
                  ]
                : [],
          };
    writes.push([id, input]);
    if (input.role === "offer") offered = true;
    if (input.role === "backup") waiting = true;
    if (input.role === "primary") armed = true;
    return {};
  });
  await view.render(<CaptainMachines {...view.ui} copy={copy} home={home} canPair />);
  await view.click("Machines");
  await view.click("Lab");
  await view.click("Save");
  await view.click("Lab", 1);
  expect(writes).toHaveLength(1);
  await view.click("Invite");
  expect(view.container.textContent).not.toContain("Enable");
  await view.click("Accept");
  await view.click("Enable");
  await view.click("Disarm");
  expect(writes).toEqual([
    [
      environmentId,
      {
        coordinationOnly: false,
        workers: [
          { environmentId, mode: "enabled" },
          { environmentId: peer, mode: "enabled" },
        ],
      },
    ],
    [environmentId, { role: "offer", backupEnvironmentId: peer, homeThreadId: home.threadId }],
    [
      peer,
      {
        role: "backup",
        primaryEnvironmentId: environmentId,
        sessionId: "session",
        homeThreadId: home.threadId,
        modelSelection: { instanceId: "codex", model: "local" },
      },
    ],
    [environmentId, { role: "primary", backupEnvironmentId: peer, homeThreadId: home.threadId }],
    [environmentId, { role: "off" }],
  ]);
});

it("shows only Home and Technical CoS when no project coordinator is enabled", async () => {
  using view = setup();
  const dispatch = calls.getMockImplementation()!;
  calls.mockImplementation((tag, arg) => {
    const value = dispatch(tag, arg);
    if (tag !== "captain.list") return value;
    const local = arg.environmentId === environmentId;
    return {
      ...value,
      captains: [
        {
          ...target,
          environmentId: arg.environmentId,
          name: "Engineering",
          role: "technical",
          status: "idle",
        },
        ...(local
          ? []
          : [{ ...target, threadId: "other", name: "Design", role: "specialist", status: "idle" }]),
      ],
    };
  });
  await view.render(view.shelf);
  expect(view.container.textContent).toBe("HomeEngineering");
  const ordinary = [peer, environmentId].map((environmentId) => ({
    environmentId,
    id: target.threadId,
    title: "Engineering",
  }));
  const listed = (searching = false) =>
    withoutCaptainRows(ordinary, view.registry.get(view.rows), searching);
  expect(listed()).toEqual([ordinary[0]]);
  expect(listed(true)).toBe(ordinary);
  await view.click("Engineering");
  expect(view.open).toHaveBeenCalledWith(
    { environmentId, threadId: target.threadId },
    "Engineering",
  );
  await view.render(null);
  expect(listed()).toBe(ordinary);
});

it("keeps one Technical portrait through repeated delayed routing and roster refreshes", async () => {
  using view = setup();
  const third = EnvironmentId.make("third");
  const original = calls.getMockImplementation()!;
  let pending: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  calls.mockImplementation((tag, arg) => {
    const value = original(tag, arg);
    if (tag === "captain.routing")
      value.workers.push({ environmentId: third, eligible: true, online: true, mode: "enabled" });
    const result =
      tag === "captain.list"
        ? {
            ...value,
            captains: [
              {
                ...target,
                environmentId: arg.environmentId,
                role: "technical",
                name: "Engineering",
                status: "idle",
              },
            ],
          }
        : value;
    return pending ? pending.promise.then(() => result) : result;
  });
  await view.render(view.shelf);
  const before = view.container.textContent;
  expect(before).toBe("HomeEngineering");
  const frames = [before];
  for (let i = 0; i < 2; i++) {
    pending = Promise.withResolvers<void>();
    await act(async () => {
      view.registry.update(view.configs, (configs) =>
        new Map(configs).set(third, view.config(true)),
      );
      view.registry.set(
        view.connected,
        i === 0 ? [environmentId, peer, third] : [environmentId, peer],
      );
    });
    await act(async () =>
      view.registry.update(view.ui.captains.revision(environmentId), (n) => n + 1),
    );
    frames.push(view.container.textContent);
    await act(async () => view.registry.update(view.ui.captains.revision(peer), (n) => n + 1));
    frames.push(view.container.textContent);
    await act(async () => pending?.resolve());
    pending = null;
    frames.push(view.container.textContent);
  }
  expect(frames).toEqual(Array(7).fill(before));
});

it("ignores stale .245 private blockers on an opted-in coordinator and keeps real chat requests actionable", async () => {
  using view = setup(null, true);
  const host = { environmentId: peer, projectId };
  const saved = {
    key: JSON.stringify(["repo", "github.com/example/app", ""]),
    host,
    members: [host, { environmentId, projectId }],
    threadId: target.threadId,
    enabled: true,
  };
  const original = calls.getMockImplementation()!;
  calls.mockImplementation((tag, arg) => {
    const value = original(tag, arg);
    if (tag === "captain.routing") return { ...value, coordinators: [saved] };
    if (tag === "captain.list" && arg.environmentId === peer)
      return {
        captains: [
          {
            ...target,
            role: "coordinator",
            projectId,
            name: "Example",
            status: "attention",
            privateAttention: true,
          },
        ],
      };
    return value;
  });
  await view.render(view.shelf);
  const row = () =>
    Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "Example")!;
  const update = async (extra: object) =>
    act(async () =>
      view.registry.set(view.shell, {
        runtime: { status: "running" },
        ...extra,
      } as EnvironmentThreadShell),
    );
  for (const detail of ["Working", "Waiting", "Working"]) {
    await update({ blockedOnThreadWait: detail === "Waiting" });
    await act(async () => view.registry.update(view.ui.captains.revision(peer), (n) => n + 1));
    expect(row().getAttribute("data-detail")).toContain(detail);
    expect(row().getAttribute("data-danger")).toBe("false");
  }
  await act(async () => (row().nextElementSibling as HTMLButtonElement).click());
  expect(view.panel).toHaveBeenCalledWith({ target, home, name: "Example", mode: "activity" });
  for (const [detail, extra] of [
    ["Approval", { hasPendingApprovals: true }],
    ["Input", { hasPendingUserInput: true }],
    ["Failed", { runtime: { status: "failed" } }],
  ] as const) {
    await update(extra);
    expect(row().getAttribute("data-detail")).toContain(detail);
    expect(row().getAttribute("data-danger")).toBe("true");
    await view.click("Example");
    expect(view.open).toHaveBeenLastCalledWith(target, "Example");
  }
});

function personal(
  view: ReturnType<typeof setup>,
  ids: EnvironmentId[],
  legacy?: Parameters<typeof createPhoneHome>[0]["legacy"],
) {
  const environments = ids.map((id) => ({
    environmentId: id,
    environmentLabel: id,
    isEnabled: true,
    connectionState: "connected" as const,
  }));
  const environmentsAtom = Atom.make<readonly HomeShortcutEnvironment[]>(environments);
  const saved = Atom.make<ScopedThreadRef | null>(null).pipe(Atom.keepAlive);
  const save = vi.fn((ref: ScopedThreadRef | null) => view.registry.set(saved, ref));
  const phoneHome = createPhoneHome(
    {
      saved,
      configs: view.configs,
      environmentsAtom,
      isReadyAtom: Atom.make(true),
      canRead: () => allowed,
      canOperate: () => operateAllowed,
      legacy,
    },
    save,
  );
  return { phoneHome, save, environments, environmentsAtom };
}

it("reviews ambiguous conversations without changing Home and allows claims only on the exact upgraded chat", async () => {
  using view = setup();
  const config = view.config(true);
  view.registry.set(
    view.configs,
    new Map([
      [peer, config],
      [
        environmentId,
        {
          ...config,
          environment: {
            ...config.environment,
            capabilities: { ...config.environment.capabilities, homeOwnership: true },
          },
          settings: {
            ...config.settings,
            home: {
              ...config.settings.home,
              ownership: { threadId: home.threadId, established: false, technicalThreadId: null },
            },
          },
        },
      ],
    ]),
  );
  const legacyFailed = Atom.make(false);
  const bareLegacy = {
    home: {
      ...home,
      environmentId: peer,
      name: "Home",
      job: "Home",
      shape: "spark",
      color: "#ffd46a",
      face: "smile",
      status: "idle" as const,
    },
    captains: [],
  } satisfies CaptainListResult;
  const { phoneHome, save } = personal(view, [peer, environmentId], () =>
    Atom.make((get) =>
      get(legacyFailed) ? AsyncResult.fail(new Error("failed")) : AsyncResult.success(bareLegacy),
    ),
  );
  await view.render(<PhoneHomeSettings {...view.ui} phoneHome={phoneHome} open={view.open} />);
  expect(view.container.textContent).toBe("Review Home conversations");
  await view.click("Review Home conversations");
  await view.click("Open thread", 1);
  expect(view.open).toHaveBeenCalledWith(home, "Open thread");
  const state = view.registry.get(phoneHome.selection);
  expect(homeAction(state, environmentId, home.threadId)).toBe("claim");
  expect(homeAction(state, environmentId, "home:old")).toBeNull();
  expect(homeAction(state, peer, home.threadId)).toBeNull();
  await act(async () => view.registry.set(legacyFailed, true));
  expect(view.registry.get(phoneHome.selection)).toMatchObject({ complete: false, claims: [] });
  expect(
    homeAction(view.registry.get(phoneHome.selection), environmentId, home.threadId),
  ).toBeNull();
  await act(async () => view.registry.set(legacyFailed, false));
  await act(async () => view.registry.set(operateAllowed, false));
  expect(
    homeAction(view.registry.get(phoneHome.selection), environmentId, home.threadId),
  ).toBeNull();
  expect(save).not.toHaveBeenCalled();
  expect(calls).not.toHaveBeenCalled();
});

it("discovers the .246 original among four chats with two custom portraits and restores the same shelf on reconnect", async () => {
  using view = setup();
  const ids = [peer, EnvironmentId.make("b"), environmentId, EnvironmentId.make("c")];
  const technical = {
    environmentId,
    threadId: ThreadId.make("captain:original"),
    name: "Original",
    job: "Engineering",
    shape: "disk",
    face: "pixel",
    color: "#8cbcff",
    status: "idle",
    pinned: true,
    role: "technical",
  } as const;
  const legacy = Atom.family((id: EnvironmentId) =>
    Atom.make(
      AsyncResult.success({
        home: {
          ...home,
          environmentId: id,
          name: "Home",
          job: "Home",
          shape: id === peer || id === environmentId ? "disk" : "spark",
          color: "#ffd46a",
          face: "smile",
          status: "idle",
        },
        captains: id === environmentId ? [technical] : [],
      } as CaptainListResult),
    ),
  );
  view.registry.set(view.configs, new Map(ids.map((id) => [id, view.config(true)])));
  const { phoneHome, save, environmentsAtom, environments } = personal(view, ids, legacy);
  const dispatch = calls.getMockImplementation()!;
  calls.mockImplementation((tag, arg) =>
    tag === "captain.list" && arg.environmentId === environmentId
      ? { ...dispatch(tag, arg), captains: [technical] }
      : dispatch(tag, arg),
  );
  function Chats() {
    const row = useAtomValue(phoneHome.shortcut);
    if (row?.kind !== "home") return null;
    return row.connectionState === "connected" ? (
      <CaptainShelf
        {...view.shelf.props}
        selectedKey={scopedThreadKey({ ...home, environmentId: peer })}
        home={row.ref}
        technicalRef={row.technical}
      />
    ) : (
      row.ref.threadId
    );
  }
  const stop = phoneHome.subscribe(view.registry);
  const role = { environmentId: peer, id: target.threadId };
  const listed = createListThreadShellsAtom({
    threadsAtom: Atom.make([
      ...ids.map((environmentId) => ({ environmentId, id: home.threadId })),
      role,
    ]),
    ownerAtom: phoneHome.ownerAtom,
    historiesAtom: phoneHome.historiesAtom,
  });
  expect(view.registry.get(listed)).toEqual([role]);
  await view.render(<Chats />);
  expect(save).toHaveBeenCalledWith(home);
  await view.click("Home");
  expect(view.open).toHaveBeenLastCalledWith(home, "Home");
  await view.click("Original");
  expect(view.open).toHaveBeenLastCalledWith(
    { environmentId, threadId: technical.threadId },
    "Original",
  );
  await act(async () =>
    view.registry.set(
      environmentsAtom,
      environments.map((e) =>
        e.environmentId === environmentId ? { ...e, connectionState: "offline" } : e,
      ),
    ),
  );
  expect(view.container.textContent).toBe(home.threadId);
  await act(async () => view.registry.set(environmentsAtom, environments.toReversed()));
  await view.click("Original");
  expect(view.open).toHaveBeenLastCalledWith(
    { environmentId, threadId: technical.threadId },
    "Original",
  );
  await view.render(<PhoneHomeSettings {...view.ui} phoneHome={phoneHome} open={view.open} />);
  await view.click("Home history");
  expect(
    Array.from(view.container.querySelectorAll("button")).filter(
      (b) => b.textContent === "Open thread",
    ),
  ).toHaveLength(3);
  await view.click("Open thread");
  expect(view.open).toHaveBeenLastCalledWith(
    { environmentId: ids[3], threadId: home.threadId },
    "Open thread",
  );
  expect(save).toHaveBeenCalledTimes(1);
  expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.ensure");
  stop();
});

it("opens the exact pinned local Technical chat even when another worker is preferred", async () => {
  using view = setup();
  const technical = { environmentId, threadId: ThreadId.make("captain:original") };
  const dispatch = calls.getMockImplementation()!;
  calls.mockImplementation((tag, arg) =>
    tag === "captain.list" && arg.environmentId === environmentId
      ? {
          ...dispatch(tag, arg),
          captains: [
            { ...technical, role: "technical", name: "Original", status: "idle", pinned: true },
          ],
        }
      : dispatch(tag, arg),
  );
  await view.render(<CaptainShelf {...view.shelf.props} technicalRef={technical} />);
  expect(view.container.textContent).toContain("Original");
  expect(view.container.textContent).not.toContain("Technical");
  await view.click("Original");
  expect(view.open).toHaveBeenCalledWith(technical, "Original");
  expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.ensure");
});

it("keeps scratch out of coordinator settings", async () => {
  using view = setup();
  const { phoneHome } = personal(view, [environmentId]);
  const scratch = view.registry
    .get(view.ui.captains.projects)
    .map((p) => ({ ...p, isScratch: true as const }));
  await view.render(
    <ProjectCoordinatorSettings
      {...view.ui}
      phoneHome={phoneHome}
      members={scratch}
      open={view.open}
    />,
  );
  expect(view.container.textContent).toBe("");
  expect(calls).not.toHaveBeenCalled();
});

it("opens both desktop opt-ins in the folded shelf without enabling or configuring anything", async () => {
  using view = setup(null, "distinct");
  const dispatch = calls.getMockImplementation()!;
  calls.mockImplementation((tag, arg) => {
    const value = dispatch(tag, arg);
    if (tag !== "captain.routing") return value;
    return {
      ...value,
      coordinators: [target, coordinator].map(({ environmentId, threadId }) => {
        const host = { environmentId, projectId };
        return {
          host,
          threadId,
          enabled: true,
          members: [host],
          key: JSON.stringify(["project", environmentId, projectId]),
        };
      }),
    };
  });
  await view.render(view.shelf);
  await view.click("Remote");
  expect(view.open).toHaveBeenLastCalledWith(target, "Remote");
  await view.click("Example");
  expect(view.open).toHaveBeenLastCalledWith(coordinator, "Example");
  expect(
    calls.mock.calls.every(([tag]) => tag === "captain.routing" || tag === "captain.list"),
  ).toBe(true);
});

it("offers the existing coordinator on a different clone before creating another in project settings", async () => {
  using view = setup(null, true);
  const { phoneHome } = personal(view, [environmentId]);
  const dispatch = calls.getMockImplementation()!;
  calls.mockImplementation((tag, arg) => {
    if (tag === "captain.list" && arg.environmentId === peer)
      return {
        captains: [{ ...target, role: "coordinator", projectId, status: "idle", name: "Earlier" }],
      };
    if (tag === "captain.ensure")
      return { ...target, role: "coordinator", projectId, status: "idle", name: "Earlier" };
    return dispatch(tag, arg);
  });
  await view.render(
    <ProjectCoordinatorSettings
      {...view.ui}
      phoneHome={phoneHome}
      members={view.registry
        .get(view.ui.captains.projects)
        .filter((p) => p.environmentId === environmentId)}
      open={view.open}
    />,
  );
  await view.click("Earlier");
  expect(view.open).toHaveBeenLastCalledWith(target, "Example");
  expect(calls.mock.calls.map(([tag]) => tag)).not.toContain("captain.ensure");
  await view.click("Enable coordinator");
  expect(calls).toHaveBeenCalledWith("captain.ensure", {
    environmentId: peer,
    input: { role: "coordinator", projectId, optIn: true },
  });
  expect(view.open).toHaveBeenLastCalledWith(target, "Example");
});

it("hides unopted-in pinned legacy coordinators on the Home shelf while keeping pinned specialists", async () => {
  using view = setup(null, true);
  const dispatch = calls.getMockImplementation()!;
  calls.mockImplementation((tag, arg) => {
    const value = dispatch(tag, arg);
    if (tag !== "captain.list") return value;
    return {
      ...value,
      captains: [
        {
          ...coordinator,
          projectId,
          role: "coordinator",
          name: "Unopted",
          pinned: true,
          status: "idle",
        },
        {
          ...coordinator,
          projectId,
          threadId: "specialist",
          role: "specialist",
          pinned: true,
          name: "Specialist",
          status: "idle",
        },
      ],
    };
  });
  await view.render(view.shelf);
  expect(view.container.textContent).toContain("Specialist");
  expect(view.container.textContent).not.toContain("Unopted");
});

it("blocks claims while a peer is offline and offers disabling an extra explicit Home after full discovery", async () => {
  using view = setup();
  const base = view.config(true);
  const explicit = () => ({
    ...base,
    environment: {
      ...base.environment,
      capabilities: { ...base.environment.capabilities, homeOwnership: true },
    },
    settings: {
      ...base.settings,
      home: {
        ...base.settings.home,
        ownership: {
          threadId: home.threadId,
          established: true,
          explicit: true,
          technicalThreadId: null,
        },
      },
    },
  });
  view.registry.set(
    view.configs,
    new Map([
      [environmentId, explicit()],
      [peer, explicit()],
    ]),
  );
  const { phoneHome, environmentsAtom } = personal(view, [environmentId, peer]);
  const offline = EnvironmentId.make("offline");
  await view.render(<PhoneHomeSettings {...view.ui} phoneHome={phoneHome} open={view.open} />);
  await act(async () =>
    view.registry.set(environmentsAtom, [
      ...view.registry.get(environmentsAtom),
      {
        environmentId: offline,
        environmentLabel: "Offline",
        isEnabled: true,
        connectionState: "offline" as const,
      },
    ]),
  );
  expect(view.registry.get(phoneHome.selection)).toMatchObject({
    complete: false,
    conflict: true,
    claims: [],
    disableable: [],
  });
  await act(async () =>
    view.registry.set(
      environmentsAtom,
      view.registry.get(environmentsAtom).filter((e) => e.environmentId !== offline),
    ),
  );
  expect(homeAction(view.registry.get(phoneHome.selection), environmentId, home.threadId)).toBe(
    "disable",
  );
  await view.click("Review Home conversations");
  expect(view.container.querySelector("[data-detail]")?.getAttribute("data-detail")).toContain(
    "Multiple Homes are active",
  );
  await view.click("Disable Home");
  expect(calls).not.toHaveBeenCalled();
  await view.click("Confirm disable");
  expect(calls).toHaveBeenCalledWith("home.disable", {
    environmentId,
    input: { expectedThreadId: home.threadId },
  });
});
