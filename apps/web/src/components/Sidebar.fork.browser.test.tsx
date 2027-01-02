import { RegistryContext } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { environmentCatalog } from "../connection/catalog";
import { environmentPresentations } from "../state/presentation";
import { environmentSession } from "../state/session";
import { rememberHome, forgetRemovedHome, homeSelectionAtom } from "../state/homeSelection";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { I18nProvider } from "../i18n/I18nProvider";
import { useProjects, useQuietThreadShells, useHomeServerConfigs } from "../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { useUiStateStore } from "../uiStateStore";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { SidebarProvider } from "./ui/sidebar";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: Atom.make(new Map()),
    },
  };
});
vi.mock("../state/assets", { spy: true });
vi.mock("@t3tools/client-runtime/state/thread-sort", { spy: true });
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

function legacyHomes(stack: DisposableStack, configs: ReturnType<typeof useHomeServerConfigs>) {
  const initialValues = [
    [environmentCatalog.catalogValueAtom, { isReady: true, entries: new Map() }],
    [
      environmentPresentations.presentationsAtom,
      new Map(
        [...configs].map(([id, serverConfig]) => [
          id,
          {
            entry: { enabled: true, target: { _tag: "PrimaryConnectionTarget", label: id } },
            connection: { phase: "connected" },
            serverConfig,
          },
        ]),
      ),
    ],
    ...[...configs.keys()].map(
      (id) =>
        [
          environmentSession.sessionStateAtom(id),
          AsyncResult.success({ authenticated: true, permissions: [AuthOrchestrationReadScope] }),
        ] as const,
    ),
  ] as const;
  const registry = AtomRegistry.make({ initialValues });
  for (const [atom] of initialValues) registry.mount<unknown>(atom);
  rememberHome(null);
  registry.mount(homeSelectionAtom);
  stack.defer(() => {
    registry.dispose();
    rememberHome(null);
  });
  expect(registry.get(homeSelectionAtom).ids.size).toBe(configs.size);
  vi.mocked(useHomeServerConfigs).mockReturnValue(configs);
  return registry;
}

// Fork: Home rows in the sidebar.
describe("sidebar home rows and empty state", () => {
  it("keeps unresolved histories separate and follows only the verified Home across project filters", async () => {
    using stack = new DisposableStack();
    const previousScopeKeys = useUiStateStore.getState().sidebarProjectScopeKeys;
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    stack.defer(() => useUiStateStore.getState().setSidebarProjectScopeKeys(previousScopeKeys));

    const rosalineId = EnvironmentId.make("rosaline");
    const beaId = EnvironmentId.make("bea");
    const flavibot: Project = {
      ...project("flavibot"),
      environmentId: rosalineId,
    };
    const rosalineHomeId = ThreadId.make("home-rosaline");
    const beaHomeId = ThreadId.make("home-bea");
    const settledThread: EnvironmentThreadShell = {
      ...makeThreadFixture({
        id: ThreadId.make("flavibot-settled"),
        projectId: flavibot.id,
        title: "Diagnose Missing Audio",
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
      environmentId: rosalineId,
      activeOrderKey: "a0",
    };
    const homeConfig = (threadId: ThreadId) =>
      ({
        environment: { capabilities: {} },
        settings: { home: { threadId } },
      }) as unknown as EnvironmentServerConfig;

    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(rosalineId);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([rosalineId, beaId]);
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: rosalineId, label: "rosaline" },
      { environmentId: beaId, label: "bea" },
    ]);
    const registry = legacyHomes(
      stack,
      new Map([
        [rosalineId, homeConfig(rosalineHomeId)],
        [beaId, homeConfig(beaHomeId)],
      ]),
    );
    vi.mocked(useProjects).mockReturnValue([flavibot]);
    vi.mocked(useQuietThreadShells).mockReturnValue([settledThread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: rosalineId, projectId: flavibot.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(usePrimaryEnvironmentId).mockReset();
      vi.mocked(useConnectedEnvironmentIds).mockReset();
      vi.mocked(useEnvironmentIdentities).mockReset();
      vi.mocked(useHomeServerConfigs).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useThreadRouteTarget).mockReset();
      vi.mocked(useHandleNewThread).mockReset();
    });

    // Discovery can return the other host after the first Home would otherwise appear.
    const presentations = environmentPresentations.presentationsAtom;
    if (!Atom.isWritable(presentations)) throw new Error("Expected a writable test atom");
    const connected = registry.get(presentations);
    registry.set(
      presentations,
      new Map(
        [...connected].map(([id, value]) => [
          id,
          id !== beaId
            ? value
            : {
                ...value,
                connection: { phase: "connecting" },
                serverConfig: null,
              },
        ]),
      ),
    );
    await using screen = await render(
      <RegistryContext value={registry}>
        <SidebarProvider>
          <div className="flex h-[600px] w-64 min-w-0 flex-col overflow-hidden">
            <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
          </div>
        </SidebarProvider>
      </RegistryContext>,
    );

    expect(registry.get(homeSelectionAtom).host).toBeNull();
    expect(screen.container.querySelector('[data-testid="sidebar-home-row"]')).toBeNull();
    await act(async () => registry.set(presentations, connected));
    await expect
      .element(screen.getByRole("link", { name: "Review Home conversations" }))
      .toHaveAttribute("href", "/settings/home");
    const rows = () => screen.container.querySelectorAll('[data-testid="sidebar-home-row"]');
    expect(rows()).toHaveLength(0);
    const verified = (id: EnvironmentId) =>
      new Map(
        [...connected].map(([key, p]) => {
          if (key !== id || !p.serverConfig) return [key, p] as const;
          const { settings } = p.serverConfig;
          return [
            key,
            {
              ...p,
              serverConfig: {
                ...p.serverConfig,
                settings: {
                  ...settings,
                  home: {
                    ...settings.home,
                    ownership: {
                      threadId: settings.home.threadId,
                      established: true,
                      explicit: true,
                      technicalThreadId: null,
                    },
                  },
                },
              },
            },
          ] as const;
        }),
      );
    await act(async () => registry.set(presentations, verified(rosalineId)));
    await expect.element(screen.getByTestId("sidebar-home-row")).toBeVisible();
    expect(rows()).toHaveLength(1);
    expect(screen.container.textContent).not.toContain("Home ·");

    await userEvent.click(
      page.elementLocator(screen.container.querySelector('[data-slot="combobox-trigger"]')!),
    );
    await userEvent.click(page.getByRole("option", { name: "flavibot" }));

    await expect.element(screen.getByText("No active threads in flavibot")).toBeVisible();
    expect(screen.container.querySelectorAll('[data-testid="sidebar-home-row"]')).toHaveLength(0);

    await userEvent.click(screen.getByRole("button", { name: "Show all projects" }));

    await expect.element(screen.getByTestId("sidebar-home-row")).toBeVisible();
    expect(rows()).toHaveLength(1);
    await act(async () => registry.set(presentations, verified(beaId)));
    await expect.element(screen.getByTestId("sidebar-home-row")).toBeVisible();
    expect(rows()).toHaveLength(1);
    await act(async () =>
      screen.router!.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: rosalineId, threadId: rosalineHomeId },
      }),
    );
    expect(registry.get(homeSelectionAtom).home).toEqual({
      environmentId: beaId,
      threadId: beaHomeId,
    });
    expect(rows()).toHaveLength(1);
    // A saved preference and a stale thread list cannot grant access to a missing host.
    const remaining = new Map(connected);
    remaining.delete(beaId);
    await act(async () => registry.set(presentations, remaining));
    expect(rows()).toHaveLength(0);
    await act(async () => forgetRemovedHome(rosalineId));
    expect(registry.get(homeSelectionAtom).owner?.environmentId).toBe(beaId);
    await act(async () => forgetRemovedHome(beaId));
    expect(registry.get(homeSelectionAtom).home?.environmentId).toBe(rosalineId);
    await act(async () => registry.set(presentations, verified(beaId)));
    await expect.element(screen.getByTestId("sidebar-home-row")).toBeVisible();
    await userEvent.click(screen.getByTestId("sidebar-home-row"));
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/bea/home-bea"));
  });

  it("widens once when navigating to Home or a Home child and preserves a subsequent project scope", async () => {
    using stack = new DisposableStack();
    const previousScopeKeys = useUiStateStore.getState().sidebarProjectScopeKeys;
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    stack.defer(() => useUiStateStore.getState().setSidebarProjectScopeKeys(previousScopeKeys));

    const rosalineId = EnvironmentId.make("rosaline");
    const homeProject: Project = {
      ...project("home"),
      environmentId: rosalineId,
      workspaceRoot: "/tmp/t3-home",
    };
    const flavibot: Project = {
      ...project("flavibot"),
      environmentId: rosalineId,
    };
    const rosalineHomeId = ThreadId.make("home-rosaline");
    const homeChildId = ThreadId.make("home-child");
    const homeThread: EnvironmentThreadShell = {
      ...makeThreadFixture({
        id: rosalineHomeId,
        projectId: homeProject.id,
        title: "Home",
      }),
      environmentId: rosalineId,
      activeOrderKey: "a0",
    };
    const homeChildThread: EnvironmentThreadShell = {
      ...makeThreadFixture({
        id: homeChildId,
        projectId: homeProject.id,
        title: "Home side chat",
        lineage: {
          parentThreadId: rosalineHomeId,
          relationshipToParent: "subagent",
          rootThreadId: rosalineHomeId,
        },
      }),
      environmentId: rosalineId,
      activeOrderKey: "a1",
    };
    const olderHomeThread: EnvironmentThreadShell = {
      ...makeThreadFixture({
        id: ThreadId.make("home-older"),
        projectId: homeProject.id,
        title: "Older Home",
      }),
      environmentId: rosalineId,
      activeOrderKey: "a2",
    };
    const settledThread: EnvironmentThreadShell = {
      ...makeThreadFixture({
        id: ThreadId.make("flavibot-settled"),
        projectId: flavibot.id,
        title: "Diagnose Missing Audio",
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
      environmentId: rosalineId,
      activeOrderKey: "b0",
    };

    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(rosalineId);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([rosalineId]);
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: rosalineId, label: "rosaline" },
    ]);
    const registry = legacyHomes(
      stack,
      new Map([
        [
          rosalineId,
          {
            environment: { capabilities: {} },
            homeWorkspaceRoot: homeProject.workspaceRoot,
            settings: { home: { threadId: rosalineHomeId } },
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(useProjects).mockReturnValue([homeProject, flavibot]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      homeThread,
      homeChildThread,
      olderHomeThread,
      settledThread,
    ]);
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: rosalineId, projectId: flavibot.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(usePrimaryEnvironmentId).mockReset();
      vi.mocked(useConnectedEnvironmentIds).mockReset();
      vi.mocked(useEnvironmentIdentities).mockReset();
      vi.mocked(useHomeServerConfigs).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useThreadRouteTarget).mockReset();
      vi.mocked(useHandleNewThread).mockReset();
    });

    const routeReveal = { observedKey: null, pendingKey: null };
    const root = createRootRoute({
      component: () => (
        <RegistryContext value={registry}>
          <SidebarProvider>
            <div className="flex h-[600px] w-64 min-w-0 flex-col overflow-hidden">
              <Sidebar routeReveal={routeReveal} />
            </div>
          </SidebarProvider>
        </RegistryContext>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: [`/${rosalineId}/${settledThread.id}`] }),
      disableGlobalCatchBoundary: true,
    });

    await using screen = await render(
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>,
      { router: false },
    );

    // Start scoped to flavibot on a flavibot thread.
    await userEvent.click(
      page.elementLocator(screen.container.querySelector('[data-slot="combobox-trigger"]')!),
    );
    await userEvent.click(page.getByRole("option", { name: "flavibot" }));
    await expect.element(screen.getByText("No active threads in flavibot")).toBeVisible();
    expect(screen.container.querySelectorAll('[data-testid="sidebar-home-row"]')).toHaveLength(0);

    // Navigating to Home widens the scope once; choosing flavibot again stays scoped.
    await act(async () => {
      await router.navigate({ to: `/${rosalineId}/${rosalineHomeId}` });
    });
    await expect.element(screen.getByTestId("sidebar-home-row")).toBeVisible();

    await userEvent.click(
      page.elementLocator(screen.container.querySelector('[data-slot="combobox-trigger"]')!),
    );
    await userEvent.click(page.getByRole("option", { name: "flavibot" }));
    await expect.element(screen.getByText("No active threads in flavibot")).toBeVisible();
    expect(screen.container.querySelectorAll('[data-testid="sidebar-home-row"]')).toHaveLength(0);

    // Navigating from a project thread to a child of Home (where routeRowThreadKey resolves to
    // Home while routeThreadKey is the child) also widens once and clears its pending reveal.
    await act(async () => {
      await router.navigate({ to: `/${rosalineId}/${settledThread.id}` });
    });
    await act(async () => {
      await router.navigate({ to: `/${rosalineId}/${homeChildId}` });
    });
    await expect.element(screen.getByTestId("sidebar-home-row")).toBeVisible();

    await userEvent.click(
      page.elementLocator(screen.container.querySelector('[data-slot="combobox-trigger"]')!),
    );
    await userEvent.click(page.getByRole("option", { name: "flavibot" }));
    await expect.element(screen.getByText("No active threads in flavibot")).toBeVisible();
    expect(screen.container.querySelectorAll('[data-testid="sidebar-home-row"]')).toHaveLength(0);

    // A thread from an earlier Home shows everything too, as the filter menu has no Home to add.
    await act(async () => {
      await router.navigate({ to: `/${rosalineId}/${olderHomeThread.id}` });
    });
    await expect.element(screen.getByTestId("sidebar-home-row")).toBeVisible();
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([]);
  });
});
