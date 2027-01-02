import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type {
  DeleteProjectInput,
  UpdateProjectInput,
} from "@t3tools/client-runtime/state/projects";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CaptainRouting, CoordinatorRoute } from "@t3tools/contracts/captainRouting";
import {
  HomeUnavailableError,
  type Captain,
  type CaptainListResult,
} from "@t3tools/contracts/home";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { coordinatorRepositoryKey } from "@t3tools/shared/repositoryProjects";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render, type Screen } from "../../../test/render";
import type { Project } from "../../types";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
const state = vi.hoisted(() => ({
  sessions: new Map<EnvironmentId, Atom.Writable<SessionResult>>(),
  projects: [] as Project[],
  offline: false,
  routing: null as Atom.Writable<CaptainRouting> | null,
  rosters: new Map<EnvironmentId, Atom.Atom<AsyncResult.AsyncResult<CaptainListResult>>>(),
  ensure: vi.fn(),
  configure: vi.fn(),
  update:
    vi.fn<
      (request: {
        environmentId: EnvironmentId;
        input: UpdateProjectInput;
      }) => Promise<AsyncResult.Success<void> | AsyncResult.Failure<void, Error>>
    >(),
  delete:
    vi.fn<
      (request: {
        environmentId: EnvironmentId;
        input: DeleteProjectInput;
      }) => Promise<AsyncResult.Success<void> | AsyncResult.Failure<void, Error>>
    >(),
  confirm: vi.fn<() => Promise<boolean>>(),
  releaseUploads: vi.fn(),
  clearDraft: vi.fn(),
  toast: vi.fn(),
  refreshFavicon: vi.fn(),
}));

// Session grants come from the server; each test drives them through these atoms.
vi.mock(import("@t3tools/client-runtime/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createEnvironmentSessionAtoms: ((
      ...args: Parameters<typeof actual.createEnvironmentSessionAtoms>
    ) => ({
      ...actual.createEnvironmentSessionAtoms(...args),
      sessionStateAtom: (id: EnvironmentId) => state.sessions.get(id)!,
    })) as typeof actual.createEnvironmentSessionAtoms,
  };
});
vi.mock(import("../../state/assets"), async (original) => ({
  ...(await original()),
  refreshProjectFaviconUrl: state.refreshFavicon,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments })) as never,
  readEnvironment: ((id: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === id) ?? null) as never,
  usePrimaryEnvironmentId: () => primaryId,
}));
vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    environmentServerConfigsAtom: Atom.make(
      () => new Map(environments.map((e) => [e.environmentId, e.serverConfig])),
    ) as never,
  };
});
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => state.projects) as never,
  readThreadShells: () => [],
  useServerConfigs: (() =>
    new Map(
      environments.map((environment) => [environment.environmentId, environment.serverConfig]),
    )) as never,
  useProjectOrganizationEnvironmentIds: (() =>
    new Set(
      environments
        .filter(
          (environment) =>
            environment.serverConfig?.environment.capabilities.projectOrganization === true,
        )
        .map((environment) => environment.environmentId),
    )) as never,
  waitForProjectRemoval: async () => true,
}));
vi.mock(import("~/state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      update: "update",
      delete: "delete",
    } as unknown as typeof actual.projectEnvironment,
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomCommand: ((command: Parameters<typeof actual.useAtomCommand>[0] | "update" | "delete") =>
      typeof command === "string" ? state[command] : actual.useAtomCommand(command)) as never,
  };
});
vi.mock(import("../captains/HomeControls"), () => ({
  useHomeTarget: (() => ({
    home: state.routing
      ? { environmentId: primaryId, threadId: ThreadId.make("home:owner") }
      : null,
    choices: state.offline ? [environments[0]] : environments,
    routing: useAtomValue(state.routing ?? noRouting),
    canSetup: !state.routing,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("~/state/captains"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    captainList: (({ environmentId }: { environmentId: EnvironmentId }) =>
      state.rosters.get(environmentId)) as never,
    configureCaptains: { ...actual.configureCaptains, run: state.configure },
    ensureCaptain: { ...actual.ensureCaptain, run: state.ensure },
  };
});
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: ((selector?: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    selector ? selector(DEFAULT_CLIENT_SETTINGS) : DEFAULT_CLIENT_SETTINGS) as never,
}));
vi.mock(import("~/localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: (() => ({ dialogs: { confirm: state.confirm } })) as never,
}));
vi.mock(import("~/lib/composerDraftUploads"), async (original) => ({
  ...(await original()),
  releaseProjectDraftUploads: state.releaseUploads,
}));
// No toaster is mounted in these tests; the guard's error toast is read at this seam.
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: state.toast } };
});
// These sections have separate data sources and their own tests.
vi.mock(import("./ProjectDefaultsSettings"), async (original) => ({
  ...(await original()),
  ProjectDefaultsSettings: (() => null) as never,
}));
vi.mock(import("./ProjectActionsSettings"), async (original) => ({
  ...(await original()),
  ProjectActionsSettings: (() => <div data-testid="project-actions" />) as never,
}));

vi.mock(import("../files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  getProjectFileQueryAtom: () => missingProjectFile,
}));

import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { ProjectSettingsPanel } from "./ProjectSettingsPanel";
import { ProjectsSettings } from "./ProjectsSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import { validateSettingsScopeSearch, type SettingsScopeSearch } from "./settingsScope";
import { retainSettingsScope, validateSettingsRouteSearch } from "./settingsScopeNavigation";

const noRouting = Atom.make(null);
const primaryId = EnvironmentId.make("primary");
const remoteId = EnvironmentId.make("remote");
const instanceId = ProviderInstanceId.make("codex");
const environments = [primaryId, remoteId].map((environmentId) => ({
  environmentId,
  label: environmentId,
  connection: { phase: "connected" },
  serverConfig: {
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    settings: DEFAULT_SERVER_SETTINGS,
    environment: {
      platform: { machine: "server" },
      capabilities: { projectOrganization: true, sharedCoordinators: true, captainHome: true },
    },
  },
}));
const session = (scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState => ({
  authenticated: true,
  scopes,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["bearer-access-token"],
    sessionCookieName: "t3_session",
  },
});
const writable = () => AsyncResult.success(session([AuthOrchestrationOperateScope]));
const missingProjectFile = Atom.make(AsyncResult.initial<never, never>());

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function setup() {
  vi.clearAllMocks();
  state.routing = null;
  state.offline = false;
  state.rosters.clear();
  state.sessions.clear();
  for (const id of [primaryId, remoteId])
    state.sessions.set(id, Atom.make<SessionResult>(writable()).pipe(Atom.keepAlive));
  state.projects = [primaryId, remoteId].map((environmentId) => ({
    id: ProjectId.make(`project-${environmentId}`),
    environmentId,
    title: "Shared repo",
    workspaceRoot: `/work/${environmentId}`,
    repositoryIdentity: {
      canonicalKey: "github.com/example/shared-repo",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/example/shared-repo.git",
      },
    },
    defaultModelSelection: { instanceId, model: "gpt-5-codex" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  }));
  state.update.mockImplementation(async ({ environmentId, input }) => {
    const { projectId, ...updates } = input;
    const patch = Object.fromEntries(
      Object.entries(updates).filter(([, value]) => value !== undefined),
    ) as Partial<Project>;
    state.projects = state.projects.map((project) =>
      project.environmentId === environmentId && project.id === projectId
        ? { ...project, ...patch }
        : project,
    );
    return AsyncResult.success(undefined);
  });
  state.delete.mockResolvedValue(AsyncResult.success(undefined));
  state.confirm.mockResolvedValue(true);
  useComposerDraftStore.setState({ clearProjectDraftThreadId: state.clearDraft });
}

function projectKey() {
  return buildSidebarProjectSnapshots({
    projects: state.projects,
    settings: DEFAULT_CLIENT_SETTINGS,
    primaryEnvironmentId: primaryId,
    resolveEnvironmentLabel: (id) => id,
  })[0]!.projectKey;
}

async function mountPanel(search: Omit<SettingsScopeSearch, "project"> = {}) {
  const key = projectKey();
  const rootRoute = createRootRoute();
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "settings",
    validateSearch: validateSettingsRouteSearch,
    search: { middlewares: [retainSettingsScope] },
  });
  const projectsRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "projects",
    component: () => (
      <ProjectSettingsPanel
        projectKey={key}
        environmentId={search.machine ? EnvironmentId.make(search.machine) : null}
        checkoutKey={search.checkout ?? null}
      />
    ),
  });
  const query = new URLSearchParams({ project: key });
  for (const [name, value] of Object.entries(search)) {
    if (value !== undefined) query.set(name, value);
  }
  const router = createRouter({
    routeTree: rootRoute.addChildren([settingsRoute.addChildren([projectsRoute])]),
    history: createMemoryHistory({ initialEntries: [`/settings/projects?${query}`] }),
  });
  await router.load();
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    // The panel's own route tree validates settings search params, which the default router lacks.
    await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <RouterProvider router={router} />
      </RegistryContext.Provider>,
      { router: false },
    ),
  );
  await vi.waitFor(() => expect(nameInput(screen)).not.toBeNull());
  stack.move();
  return { ...screen, router };
}

async function mountSettings(search: SettingsScopeSearch) {
  const searchParams = new URLSearchParams(
    Object.entries(search).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])),
  );
  const route = createRootRoute({
    validateSearch: validateSettingsScopeSearch,
    component: () => (
      <SettingsScopeProvider
        search={route.useSearch()}
        onChange={(next) => void router.navigate({ to: "/settings/projects", search: () => next })}
      >
        <ProjectsSettings />
      </SettingsScopeProvider>
    ),
  });
  const router = createRouter({
    routeTree: route,
    history: createMemoryHistory({
      initialEntries: [`/settings/projects?${searchParams.toString()}`],
    }),
  });
  await router.load();
  // The settings route tree above validates scope search params, which the default router lacks.
  const screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
    { router: false },
  );
  return { ...screen, router };
}

const nameInput = (screen: Screen) =>
  screen.container.querySelector<HTMLInputElement>('[aria-label="Project name"]')!;
const removeCheckout = (screen: Screen, root: string) =>
  screen.container.querySelector<HTMLButtonElement>(`[aria-label="Remove checkout ${root}"]`)!;
const removeAll = (screen: Screen) =>
  [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Remove all entries"),
  )!;

async function grant(id: EnvironmentId, result: SessionResult) {
  await act(async () => appAtomRegistry.set(state.sessions.get(id)!, result));
}

async function rename(screen: Screen, title: string) {
  await userEvent.fill(nameInput(screen), title);
  await userEvent.keyboard("{Enter}");
}

// The recheck reports the denial by toast; seeing it proves the recheck ran.
async function expectProjectAccessDeniedToast(title: string) {
  await vi.waitFor(() =>
    expect(state.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title,
        description: "This connection cannot change projects in remote.",
      }),
    ),
  );
  expect(state.toast).toHaveBeenCalledOnce();
}

function setupCoordinator() {
  setup();
  state.projects = state.projects.map((p) => ({
    ...p,
    repositoryIdentity: { ...p.repositoryIdentity!, rootPath: p.workspaceRoot },
  }));
  const captain: Captain = {
    name: "Builder",
    job: "Coordinate",
    face: "smile",
    shape: "spark",
    color: "#112233",
    status: "working",
    role: "coordinator",
    environmentId: remoteId,
    threadId: ThreadId.make("captain:existing"),
    projectId: state.projects[1]!.id,
  };
  for (const { environmentId } of environments) {
    state.sessions.set(
      environmentId,
      Atom.make<SessionResult>(
        AsyncResult.success(
          session([
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
            AuthSettingsWriteScope,
          ]),
        ),
      ).pipe(Atom.keepAlive),
    );
    const other = {
      ...captain,
      environmentId,
      projectId: ProjectId.make("unrelated"),
      threadId: ThreadId.make("other"),
    };
    state.rosters.set(
      environmentId,
      Atom.make(
        AsyncResult.success({
          captains: environmentId === remoteId ? [captain] : [other],
        }),
      ),
    );
  }
  const routing = Atom.make<CaptainRouting>({
    coordinationOnly: false,
    workers: environments.map(({ environmentId, label }) => ({
      environmentId,
      label,
      online: true,
      eligible: true,
      mode: "enabled" as const,
    })),
    coordinators: [],
  }).pipe(Atom.keepAlive);
  state.routing = routing;
  state.configure.mockImplementation(
    (_, { input }: { input: { coordinator: CoordinatorRoute } }) => {
      const next = { ...appAtomRegistry.get(routing), coordinators: [input.coordinator] };
      appAtomRegistry.set(routing, next);
      return Effect.succeed(next);
    },
  );
  state.ensure.mockReturnValue(Effect.succeed(captain));
  return { routing, captain };
}

describe("project coordinator", () => {
  it("shares the existing conversation on the matching checkout and keeps it after disabling", async () => {
    const { routing, captain } = setupCoordinator();
    await using screen = await mountPanel();
    const share = page.getByRole("button", { name: "Share coordinator" });
    await expect.element(share).toBeVisible();
    expect(screen.container.textContent).toContain("Builder on remote");
    expect(screen.container.textContent).toContain("Local only");
    expect(state.configure).not.toHaveBeenCalled();
    await userEvent.click(share);
    const disable = page.getByRole("button", { name: "Disable coordinator" });
    await expect.element(disable).toBeVisible();
    expect(screen.container.textContent).toContain("Shared with authorized devices");
    expect(appAtomRegistry.get(routing).coordinators).toMatchObject([
      {
        enabled: true,
        host: { environmentId: remoteId, projectId: captain.projectId },
        threadId: captain.threadId,
      },
    ]);
    await userEvent.click(disable);
    await expect.element(share).toBeVisible();
    expect(appAtomRegistry.get(routing).coordinators).toMatchObject([
      {
        enabled: false,
        threadId: captain.threadId,
      },
    ]);
    expect(state.ensure).toHaveBeenCalledOnce();
    await userEvent.click(page.getByRole("link", { name: "Open conversation" }));
    await vi.waitFor(() =>
      expect(decodeURIComponent(screen.router.state.location.pathname)).toBe(
        "/remote/captain:existing",
      ),
    );
  });

  it("offers eligible hosts in one picker when the project has no coordinator", async () => {
    const { routing } = setupCoordinator();
    state.rosters.set(remoteId, Atom.make(AsyncResult.success({ captains: [] })));
    await using screen = await mountPanel();
    await userEvent.click(page.getByRole("combobox", { name: "Coordinator host" }));
    await userEvent.click(page.getByRole("option", { name: /remote/ }));
    expect(state.configure).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Share coordinator" }));
    await expect.element(page.getByRole("button", { name: "Disable coordinator" })).toBeVisible();
    expect(screen.container.textContent).toContain("Shared with authorized devices");
    expect(appAtomRegistry.get(routing).coordinators).toMatchObject([
      { enabled: true, host: { environmentId: remoteId, projectId: state.projects[1]!.id } },
    ]);
  });

  it("keeps the original shared host when it goes offline and allows disabling from Home", async () => {
    const { routing, captain } = setupCoordinator();
    state.offline = true;
    const host = { environmentId: remoteId, projectId: captain.projectId! };
    appAtomRegistry.update(routing, (current) => ({
      ...current,
      workers: current.workers.map((worker) =>
        worker.environmentId === remoteId ? { ...worker, online: false, eligible: false } : worker,
      ),
      coordinators: [
        {
          key: coordinatorRepositoryKey(state.projects[0]!)!,
          enabled: true,
          host,
          members: [host],
          threadId: captain.threadId,
        },
      ],
    }));
    await using screen = await mountPanel({ machine: primaryId });
    const disable = page.getByRole("button", { name: "Disable coordinator" });
    await expect.element(disable).toBeEnabled();
    expect(screen.container.textContent).toContain("Unavailable");
    await expect
      .element(page.getByRole("link", { name: "Open conversation" }))
      .not.toBeInTheDocument();
    await userEvent.click(disable);
    await expect.element(page.getByRole("button", { name: "Share coordinator" })).toBeDisabled();
    expect(state.ensure).not.toHaveBeenCalled();
    expect(appAtomRegistry.get(routing).coordinators).toMatchObject([
      { host, threadId: captain.threadId, enabled: false },
    ]);
  });

  it("waits for explicit confirmation before replacing a deleted coordinator", async () => {
    const { captain, routing } = setupCoordinator();
    state.ensure.mockReturnValueOnce(
      Effect.fail(
        new HomeUnavailableError({
          message: "The coordinator was deleted.",
          deletedCoordinator: captain.threadId,
        }),
      ),
    );
    const replacement = ThreadId.make("captain:replacement");
    state.ensure.mockReturnValueOnce(
      Effect.succeed({ ...captain, threadId: replacement, replacesThreadId: captain.threadId }),
    );
    await using _screen = await mountPanel();
    await userEvent.click(page.getByRole("button", { name: "Share coordinator" }));
    const confirm = page.getByRole("button", { name: "Replace deleted coordinator" });
    await expect.element(confirm).toBeVisible();
    expect(appAtomRegistry.get(routing).coordinators).toMatchObject([
      { enabled: false, threadId: null },
    ]);
    expect(state.ensure).toHaveBeenCalledOnce();
    await userEvent.click(confirm);
    await expect.element(page.getByRole("button", { name: "Disable coordinator" })).toBeVisible();
    expect(appAtomRegistry.get(routing).coordinators).toMatchObject([
      { enabled: true, threadId: replacement },
    ]);
  });

  it("points to Home setup without enabling anything when Home is off", async () => {
    setup();
    await using screen = await mountPanel();
    expect(screen.container.textContent).toContain("Turn on Home");
    await expect
      .element(page.getByRole("button", { name: "Share coordinator" }))
      .not.toBeInTheDocument();
    await userEvent.click(page.getByRole("link", { name: "Home settings" }));
    await vi.waitFor(() => expect(screen.router.state.location.pathname).toBe("/settings/home"));
    expect(state.configure).not.toHaveBeenCalled();
    expect(state.ensure).not.toHaveBeenCalled();
  });

  it("does not start a second chat when the existing host loses write access", async () => {
    setupCoordinator();
    await using screen = await mountPanel();
    const share = page.getByRole("button", { name: "Share coordinator" });
    await expect.element(share).toBeEnabled();
    await grant(remoteId, AsyncResult.success(session([AuthOrchestrationReadScope])));
    await expect.element(share).toBeDisabled();
    expect(screen.container.textContent).toContain("Builder on remote");
    await expect.element(page.getByRole("link", { name: "Open conversation" })).toBeVisible();
    await grant(
      primaryId,
      AsyncResult.success({
        ...session([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
        permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      }),
    );
    await expect.element(share).not.toBeInTheDocument();
    expect(state.configure).not.toHaveBeenCalled();
    expect(state.ensure).not.toHaveBeenCalled();
  });

  it("does not offer a coordinator in Scratch", async () => {
    setupCoordinator();
    state.projects = [{ ...state.projects[0]!, isScratch: true }];
    await using screen = await mountPanel();
    expect(screen.container.textContent).not.toContain("Project coordinator");
    expect(state.configure).not.toHaveBeenCalled();
  });

  it("does not offer a coordinator for an archived project", async () => {
    setupCoordinator();
    state.projects = state.projects.map((p) => ({ ...p, archivedAt: "2026-10-02T00:00:00.000Z" }));
    await using screen = await mountPanel();
    expect(screen.container.textContent).not.toContain("Project coordinator");
    expect(state.configure).not.toHaveBeenCalled();
  });
});

describe("project organization", () => {
  it("archives the checkout on every machine while one machine is picked", async () => {
    setup();
    await using _screen = await mountPanel({ machine: primaryId });
    await userEvent.click(page.getByRole("button", { name: "Archive" }));
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledTimes(2));
    expect(
      state.update.mock.calls.map(([request]) => [request.environmentId, request.input.archived]),
    ).toEqual([
      [primaryId, true],
      [remoteId, true],
    ]);
  });
});

describe("project settings permissions", () => {
  it("disables shared edits when any member lacks project access", async () => {
    setup();
    await grant(remoteId, AsyncResult.success(session([AuthSettingsWriteScope])));
    await using screen = await mountPanel();

    expect(nameInput(screen).disabled).toBe(true);
    expect(removeAll(screen).disabled).toBe(true);
    expect(screen.container.textContent).toContain(
      "Shared settings require permission to change every checkout in this group.",
    );
    expect(state.update).not.toHaveBeenCalled();
  });

  it("renames every member when all have project access without settings access", async () => {
    setup();
    await using screen = await mountPanel();
    await rename(screen, "Renamed");
    expect(state.update.mock.calls.map(([request]) => request.environmentId)).toEqual([
      primaryId,
      remoteId,
    ]);
    expect(nameInput(screen).value).toBe("Renamed");
  });

  it("stops before the next member if its grant is revoked during an earlier update", async () => {
    setup();
    const firstUpdate = deferred<AsyncResult.Success<void>>();
    state.update.mockReturnValueOnce(firstUpdate.promise);
    await using screen = await mountPanel();
    await rename(screen, "Renamed");
    expect(state.update).toHaveBeenCalledOnce();

    await grant(remoteId, AsyncResult.success(session([])));
    await act(async () => {
      firstUpdate.resolve(AsyncResult.success(undefined));
      await firstUpdate.promise;
    });
    await expectProjectAccessDeniedToast("Failed to rename project");
    expect(state.update).toHaveBeenCalledOnce();
    expect(state.update.mock.calls[0]![0].environmentId).toBe(primaryId);
  });

  it("disables removal for a checkout whose project grant is missing", async () => {
    setup();
    await grant(remoteId, AsyncResult.success(session([])));
    await using screen = await mountPanel();
    expect(removeCheckout(screen, "/work/remote").disabled).toBe(true);
    expect(removeCheckout(screen, "/work/primary").disabled).toBe(false);
  });

  it("removes a writable checkout while removal of the mixed group stays denied", async () => {
    setup();
    await grant(remoteId, AsyncResult.success(session([])));
    await using screen = await mountPanel();
    const initialHref = screen.router.state.location.href;
    expect(removeAll(screen).disabled).toBe(true);

    await userEvent.click(removeCheckout(screen, "/work/primary"));
    await vi.waitFor(() => expect(state.delete).toHaveBeenCalledOnce());
    expect(state.delete).toHaveBeenCalledWith({
      environmentId: primaryId,
      input: { projectId: state.projects[0]!.id, force: true },
    });
    await vi.waitFor(() => expect(state.releaseUploads).toHaveBeenCalledOnce());
    expect(state.clearDraft).toHaveBeenCalledOnce();
    expect(screen.router.state.location.href).toBe(initialHref);
  });

  it("does not navigate when removal finishes after leaving for another project", async () => {
    setup();
    state.projects = [state.projects[0]!];
    const deletion = deferred<AsyncResult.Success<void>>();
    state.delete.mockReturnValueOnce(deletion.promise);
    await using screen = await mountPanel();

    await userEvent.click(page.getByRole("button", { name: "Remove project" }));
    await vi.waitFor(() => expect(state.delete).toHaveBeenCalledOnce());
    await screen.router.navigate({ to: "/settings/projects", search: { project: "another" } });
    await act(async () => deletion.resolve(AsyncResult.success(undefined)));

    await vi.waitFor(() => expect(state.releaseUploads).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(screen.router.state.location.search).toEqual({ project: "another" }),
    );
  });

  it("moves a draft on the removed checkout to a remaining checkout of the group", async () => {
    setup();
    const draftId = DraftId.make("draft-handed-off");
    const [primaryProject, remoteProject] = state.projects;
    const drafts = useComposerDraftStore.getState();
    drafts.setLogicalProjectDraftThreadId(
      "github.com/example/shared-repo",
      scopeProjectRef(primaryId, primaryProject!.id),
      draftId,
    );
    // "Add to another machine" hands the open draft to the new checkout this way.
    drafts.setDraftThreadContext(draftId, {
      projectRef: scopeProjectRef(remoteId, remoteProject!.id),
      environmentSelection: "manual",
      loadBalancedEnvironmentId: null,
    });
    drafts.setPrompt(draftId, "keep this prompt");
    const groupDraftId = DraftId.make("draft-in-group");
    drafts.setLogicalProjectDraftThreadId(
      "github.com/example/shared-repo",
      scopeProjectRef(remoteId, remoteProject!.id),
      groupDraftId,
      { group: { id: "release", name: "Release work" } },
    );
    drafts.setPrompt(groupDraftId, "keep this group prompt");
    let ownerAtRelease: EnvironmentId | undefined;
    state.releaseUploads.mockImplementationOnce(() => {
      ownerAtRelease = drafts.getDraftSession(draftId)?.environmentId;
    });
    await using screen = await mountPanel();

    await userEvent.click(removeCheckout(screen, "/work/remote"));
    await vi.waitFor(() => expect(state.releaseUploads).toHaveBeenCalledOnce());

    // Released any earlier, the draft's files would go with the checkout.
    expect(ownerAtRelease).toBe(primaryId);
    for (const [id, prompt] of [
      [draftId, "keep this prompt"],
      [groupDraftId, "keep this group prompt"],
    ] as const) {
      expect(useComposerDraftStore.getState().getDraftSession(id)).toMatchObject({
        environmentId: primaryId,
        projectId: primaryProject!.id,
      });
      expect(useComposerDraftStore.getState().getComposerDraft(id)?.prompt).toBe(prompt);
    }
  });

  it("keeps a removed checkout's draft when removing the rest of the project fails", async () => {
    setup();
    const draftId = DraftId.make("draft-partial-removal");
    const [primaryProject, remoteProject] = state.projects;
    const drafts = useComposerDraftStore.getState();
    drafts.setLogicalProjectDraftThreadId(
      "github.com/example/shared-repo",
      scopeProjectRef(primaryId, primaryProject!.id),
      draftId,
    );
    drafts.setPrompt(draftId, "keep this prompt");
    state.delete.mockImplementation(async ({ environmentId }) =>
      environmentId === primaryId
        ? AsyncResult.success(undefined)
        : AsyncResult.failure(Cause.fail(new Error("Disconnected"))),
    );
    await using screen = await mountPanel();

    await userEvent.click(removeAll(screen));
    await vi.waitFor(() => expect(state.releaseUploads).toHaveBeenCalledOnce());

    expect(state.delete).toHaveBeenCalledTimes(2);
    expect(drafts.getDraftSession(draftId)).toMatchObject({
      environmentId: remoteId,
      projectId: remoteProject!.id,
    });
    expect(drafts.getComposerDraft(draftId)?.prompt).toBe("keep this prompt");
  });

  it("rechecks every removal target after confirmation before deleting or clearing drafts", async () => {
    setup();
    const confirmed = deferred<boolean>();
    state.confirm.mockReturnValueOnce(confirmed.promise);
    await using screen = await mountPanel();
    await userEvent.click(removeAll(screen));
    expect(state.confirm).toHaveBeenCalledOnce();

    await grant(remoteId, AsyncResult.success(session([])));
    await act(async () => {
      confirmed.resolve(true);
      await confirmed.promise;
    });
    await expectProjectAccessDeniedToast("Failed to remove project");
    expect(state.delete).not.toHaveBeenCalled();
    expect(state.releaseUploads).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();
  });

  it("does not save an edit whose grant was revoked mid-edit, and recovers when restored", async () => {
    setup();
    await using screen = await mountPanel();
    await userEvent.fill(nameInput(screen), "Renamed");
    await grant(remoteId, AsyncResult.success(session([])));
    // Chromium takes focus off a newly disabled input without firing blur. Send the
    // focusout so the save attempt runs and hits the same recheck as a real blur.
    await act(async () => {
      nameInput(screen).dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    await expectProjectAccessDeniedToast("Failed to rename project");
    expect(state.update).not.toHaveBeenCalled();
    expect(nameInput(screen).disabled).toBe(true);

    await grant(remoteId, writable());
    expect(nameInput(screen).disabled).toBe(false);
    await rename(screen, "Recovered");
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledTimes(2));
    expect(nameInput(screen).value).toBe("Recovered");
  });

  it.each([
    ["loading", () => AsyncResult.initial<AuthSessionState, Error>(), false],
    [
      "failed",
      () => AsyncResult.failure<AuthSessionState, Error>(Cause.fail(new Error("Disconnected"))),
      false,
    ],
    ["refreshing", () => AsyncResult.waiting(writable()), true],
  ] as const)(
    "uses the current grant while a member's session is %s",
    async (_state, result, allowed) => {
      setup();
      await grant(remoteId, result());
      await using screen = await mountPanel();
      expect(nameInput(screen).disabled).toBe(!allowed);
      if (!allowed) return;
      await rename(screen, "Renamed");
      expect(state.update).toHaveBeenCalledTimes(2);
    },
  );
});

describe("project settings scope", () => {
  it("lists only the selected environment's projects and keeps it when one is opened", async () => {
    setup();
    const [primaryProject, remoteProject] = state.projects;
    state.projects = [
      primaryProject!,
      {
        ...remoteProject!,
        title: "Remote only",
        repositoryIdentity: null,
      },
    ];
    await using screen = await mountSettings({ machine: primaryId });

    await expect.element(page.getByRole("button", { name: /^Shared repo/ })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: /^Remote only/ }))
      .not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: /^Shared repo/ }));
    await vi.waitFor(() =>
      expect(screen.router.state.location.search).toEqual({
        project: projectKey(),
        machine: primaryId,
      }),
    );
  });

  it("reaches each checkout on one environment and returns to all of them", async () => {
    setup();
    const [first] = state.projects;
    state.projects = [
      { ...first!, id: ProjectId.make("clone-a"), workspaceRoot: "/work/clone-a" },
      { ...first!, id: ProjectId.make("clone-b"), workspaceRoot: "/work/clone-b" },
    ];
    const key = projectKey();
    await using screen = await mountSettings({ project: key, machine: primaryId });

    await userEvent.click(page.getByRole("button", { name: "Checkout scope: All checkouts" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: /clone-b/ }));

    await expect
      .element(page.getByRole("button", { name: "Checkout scope: clone-b" }))
      .toBeVisible();
    expect(screen.router.state.location.search).toMatchObject({
      project: key,
      machine: primaryId,
      checkout: expect.stringContaining("clone-b"),
    });

    await userEvent.click(page.getByRole("button", { name: "Checkout scope: clone-b" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "All checkouts" }));

    await vi.waitFor(() =>
      expect(screen.router.state.location.search).toEqual({ project: key, machine: primaryId }),
    );
  });
});
