import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
  type OrchestratorMcpEnvironmentLinksResult,
} from "@t3tools/contracts/orchestratorMcp";
import { Project } from "@t3tools/contracts/project";
import { coordinatorRepositoryKey } from "@t3tools/shared/repositoryProjects";
import * as ProjectService from "../project/ProjectService.ts";
import type { PeerLinkError } from "@t3tools/contracts/peerLink";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Tool from "effect/ai/Tool";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import { assertNotLinked } from "../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  assertLiveCaller,
  readCaller,
  unavailable,
  validateThreadWaitTimeoutMs,
} from "../mcp/threadAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as CaptainRouting from "../home/CaptainRouting.ts";
import { encodeActivity } from "../home/homeDelivery.ts";
import {
  type CaptainConsultInput,
  HomeUnavailableError,
  isHomeThreadId,
} from "@t3tools/contracts/home";
import * as ServerSettings from "../serverSettings.ts";

type Scope = McpInvocationContext.McpInvocationScope;

interface CaptainTarget {
  readonly coordinator?: Pick<Required<CaptainConsultInput>, "threadId" | "projectId"> | undefined;
  readonly environmentId: EnvironmentId;
  readonly accept: (result: unknown) => Effect.Effect<void, OrchestratorMcpFailure>;
}

const routingDenied = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });

/**
 * Runs T3 MCP tools in a linked environment for an agent here. The tool's own
 * declaration checks the agent here first; the linked environment then holds
 * the call to the link's access, narrowed to the agent's modes, which every
 * forwarded call carries.
 */
export class PeerForwarding extends Context.Service<
  PeerForwarding,
  {
    /**
     * Runs `tool` in the linked environment `environmentId` with `params`. A
     * `t3_thread_wait` goes in pieces short enough to survive any route.
     */
    readonly call: <T extends Tool.Any>(
      scope: Scope,
      tool: T,
      environmentId: EnvironmentId,
      params: Tool.Parameters<T>,
    ) => Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure>;
    readonly captainTarget: (
      scope: Scope,
      input: CaptainConsultInput,
    ) => Effect.Effect<CaptainTarget, OrchestratorMcpFailure>;
    /** `t3_thread_read` there. */
    readonly readThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadReadInput,
    ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
    /** `t3_thread_interrupt` there. */
    readonly interruptThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadInterruptInput,
    ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
    /** `t3_thread_wait` there, bounded like a local wait. */
    readonly waitForThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadWaitInput,
      questionCursor?: string,
    ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
    /** The environments this one links to, as an agent sees them. */
    readonly links: (
      scope: Scope,
    ) => Effect.Effect<OrchestratorMcpEnvironmentLinksResult, OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerForwarding") {}

/** What an agent hears when it names another machine while a managed policy turns links off. */
export const linkedEnvironmentsOff = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "Linked environments is turned off on this machine by its organization's policy, so no tool can act on another machine. Leave out environmentId to work here.",
});

/**
 * The next step for an agent whose machine is not in the list: without it, an
 * empty list reads as a dead end and agents go looking elsewhere, and an agent
 * looking for the machine it is on takes that one for unlinked.
 */
export const notListedHint = (hereLabel: string) =>
  `This machine, ${JSON.stringify(hereLabel)}, is left out: you are already running on it. Any other machine not listed is not linked yet: call t3_environment_link with a hint from the user's words.`;

const isRuntimeMode = Schema.is(RuntimeMode);

const linkStorageFailure = (error: PeerLinkError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

/** The linked environment a call names, or nothing when it names this one. */
export const remoteTarget = (scope: Scope, environmentId: EnvironmentId | undefined) =>
  environmentId === scope.environmentId ? undefined : environmentId;

// Older peers reject beforePosition during parameter validation.
const BEFORE_POSITION_REFUSAL =
  /^Invalid parameters for tool 't3_thread_read': (?:Unknown arguments? (?:"[^"]+", )*"beforePosition"(?:, "[^"]+")*\. Accepted arguments: |Expected no excess property\s+at \["beforePosition"\])/;
export const refusesBeforePosition = (failure: {
  readonly code: string;
  readonly message: string;
}) => failure.code === "invalid_request" && BEFORE_POSITION_REFUSAL.test(failure.message);

/** A newest-page read, retried as the peer always served it when the peer refuses the cursor. */
const readNewestOrRetry = Effect.fn("PeerForwarding.readNewestOrRetry")(function* <A>(
  read: (args: unknown) => Effect.Effect<A, OrchestratorMcpFailure>,
  newest: unknown,
  params: unknown,
) {
  return yield* read(newest).pipe(Effect.catchIf(refusesBeforePosition, () => read(params)));
});

const make = Effect.gen(function* () {
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const links = yield* PeerLinks.PeerLinks;
  const crypto = yield* Digest.Digest;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;

  /**
   * The caller's own limits and thread, which travel with every forwarded call: the peer sees only the
   * link's credential, so a caller that may not control threads here is refused here. Work a
   * link started never uses this environment's links, since the peer would see this
   * environment's session instead of that link, and its fence could not hold.
   */
  const forwardingCaller = (scope: Scope) =>
    readCaller().pipe(
      Effect.tap((caller) => assertNotLinked(caller, "use this environment's links")),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );

  /**
   * Every caller here reaches the peer as the one link session, so a retry
   * key is scoped to its caller before it leaves: two agents here reusing a
   * key never collide there, and one agent retrying gets its first result.
   */
  const scopedRequestId = (namespace: string, clientRequestId: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(`${namespace}\n${clientRequestId}`)).pipe(
      Effect.map((digest) => `fwd:${Hex.encode(digest)}`),
      Effect.orDie,
    );

  /**
   * The linked environment refuses a mode above the link's access too, but as
   * "broader than parent mode", which misleads when the parent here is broader.
   * A read-only link refuses the launch there with its own capability error,
   * and an expired one is left to say it expired.
   */
  const assertWithinLinkAccess = Effect.fn("PeerForwarding.assertWithinLinkAccess")(function* (
    environmentId: EnvironmentId,
    requested: unknown,
  ) {
    if (!isRuntimeMode(requested)) return;
    const link = yield* links.get(environmentId).pipe(Effect.mapError(linkStorageFailure));
    if (Option.isNone(link)) return;
    if (DateTime.isLessThanOrEqualTo(link.value.expiresAt, yield* DateTime.now)) return;
    const { label, access } = link.value;
    if (access === "read-only" || runtimeModeRank(requested) <= runtimeModeRank(access)) return;
    return yield* new OrchestratorMcpFailure({
      code: "runtime_mode_escalation_denied",
      message: `Linked environment "${label}" was linked with ${access} access, so work there cannot run in ${requested}. Omit runtimeMode to run it at a mode up to ${access}, or link it again with broader access.`,
    });
  });

  /** Tool and contract schemas are plain data: they encode and decode without services. */
  const forward = Effect.fn("PeerForwarding.forward")(function* <A>(
    scope: Scope,
    toolName: string,
    parameters: Schema.Top,
    success: Schema.Top,
    environmentId: EnvironmentId,
    params: unknown,
    questionCursor?: string,
  ) {
    const { caller, limits } = yield* forwardingCaller(scope);
    const homeThreadId = caller && isHomeThreadId(caller.id) ? caller.id : undefined;
    if (
      toolName === "t3_captain" &&
      (homeThreadId === undefined ||
        limits.runtimeMode !== "full-access" ||
        limits.interactionMode !== "default")
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "Only Home can address a linked captain. A captain addresses Home with homeEnvironmentId and homeThreadId.",
      });
    }
    // A linked environment answers a full-access link from a Home thread as Home, so only the
    // current Home may send as one; a thread a fresh start replaced has lost that reach.
    if (homeThreadId !== undefined) {
      const home = yield* settings.getSettings.pipe(
        Effect.map((current) => current.home.threadId),
        Effect.mapError(unavailable),
      );
      if (home !== homeThreadId) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This thread is no longer Home, so it cannot act in another environment.",
        });
      }
    }
    const encoded = (yield* Schema.encodeUnknownEffect(parameters as Schema.Encoder<unknown>)(
      params,
    ).pipe(Effect.mapError(unavailable))) as Record<string, unknown>;
    const { environmentId: _target, ...args } = encoded;
    // These tools always return full rows over a link. Older peers reject the display option.
    if (toolName === "t3_thread_list" || toolName === "orchestrator_capabilities") delete args.full;
    // Linked callers already search all projects unless they name one. Older peers reject this option.
    if (toolName === "t3_thread_search") delete args.allProjects;
    yield* assertWithinLinkAccess(environmentId, args.runtimeMode);
    // A pending upload lives here, so it cannot go with the call.
    if (Array.isArray(args.attachments) && args.attachments.length > 0) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A launch in a linked environment cannot carry attachments yet.",
      });
    }
    if (
      toolName === "t3_thread_send" &&
      caller &&
      typeof args.threadId === "string" &&
      isHomeThreadId(args.threadId) &&
      !args.homeSignal &&
      Option.isSome(sql)
    ) {
      const captain =
        yield* sql.value`SELECT 1 FROM captains WHERE thread_id=${caller.id} AND active=1`.pipe(
          Effect.mapError(unavailable),
        );
      if (captain.length)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Use t3_captain for private coordination with Home.",
        });
    }
    // Captain requests are already unique per pair and sender, even across provider restarts.
    if (typeof args.clientRequestId === "string" && toolName !== "t3_captain") {
      // Home can retry the same dispatch after its provider session rolls.
      const namespace =
        homeThreadId === undefined
          ? scope.requestNamespace
          : encodeActivity(["home", scope.environmentId, homeThreadId]);
      args.clientRequestId = yield* scopedRequestId(namespace, args.clientRequestId);
    }
    // So a message sent there names the thread that sent it, even to a client that cannot reach here.
    const sender =
      caller === undefined
        ? undefined
        : {
            environmentId: scope.environmentId,
            threadId: caller.id,
            title: caller.title,
          };
    return yield* peers.call({
      environmentId,
      tool: toolName,
      questionCursor,
      arguments: args,
      limits,
      ...(sender === undefined ? {} : { sender }),
      success: success as Schema.Decoder<A>,
    });
  });

  const readThread: PeerForwarding["Service"]["readThread"] = (scope, environmentId, input) =>
    forward<OrchestratorMcpThreadReadResult>(
      scope,
      "t3_thread_read",
      OrchestratorMcpThreadReadInput,
      OrchestratorMcpThreadReadResult,
      environmentId,
      input,
    );

  const interruptThread: PeerForwarding["Service"]["interruptThread"] = (
    scope,
    environmentId,
    input,
  ) =>
    forward<OrchestratorMcpThreadInterruptResult>(
      scope,
      "t3_thread_interrupt",
      OrchestratorMcpThreadInterruptInput,
      OrchestratorMcpThreadInterruptResult,
      environmentId,
      input,
    );

  const waitForThread: PeerForwarding["Service"]["waitForThread"] = (
    scope,
    environmentId,
    input,
    questionCursor,
  ) =>
    forward<OrchestratorMcpThreadWaitResult>(
      scope,
      "t3_thread_wait",
      OrchestratorMcpThreadWaitInput,
      OrchestratorMcpThreadWaitResult,
      environmentId,
      {
        ...input,
        timeoutMs: Math.min(
          MAX_WAIT_TIMEOUT_MS,
          Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
        ),
      },
      questionCursor,
    );

  // While a policy turns links off, agents start nothing over them. Tasks already running there
  // keep following through readThread, waitForThread and interruptThread, so they still finish.
  const requireEnabled =
    links.disabled === undefined ? Effect.void : Effect.fail(linkedEnvironmentsOff);

  // Older peers page some cursorless reads forward; ask for the newest page, as a read here gets.
  const newestPage = (toolName: string, params: unknown) => {
    if (toolName !== "t3_thread_read") return undefined;
    const input = params as OrchestratorMcpThreadReadInput;
    return input.afterPosition === undefined && input.beforePosition === undefined
      ? { ...input, beforePosition: Number.MAX_SAFE_INTEGER }
      : undefined;
  };

  // A machine with Thread groups off hides the tool, so it answers as an unknown tool.
  const hidesThreadGroups =
    (toolName: string) => (failure: { readonly code: string; readonly message: string }) =>
      toolName === "t3_thread_group" &&
      failure.code === "invalid_request" &&
      failure.message === "Tool 't3_thread_group' not found";
  const threadGroupsUnavailable = Effect.fn("PeerForwarding.threadGroupsUnavailable")(function* (
    environmentId: EnvironmentId,
  ) {
    const peer = yield* links.resolve(environmentId).pipe(Effect.mapError(linkStorageFailure));
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        peer.capabilities.threadGroups === true
          ? `Thread groups is off on "${peer.link.label}". Turn it on with t3_environment_preferences_update (threadGroupsEnabled: true) and this environmentId, or the user can in its Settings → Labs.`
          : `"${peer.link.label}" runs a T3 Code version without thread groups. It needs an update first.`,
    });
  });

  const call: PeerForwarding["Service"]["call"] = (scope, tool, environmentId, params) => {
    const forwardTool = (
      args: unknown,
    ): Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure> =>
      forward(scope, tool.name, tool.parametersSchema, tool.successSchema, environmentId, args);
    const newest = newestPage(tool.name, params);
    const forwarded: Effect.Effect<
      Tool.Success<typeof tool>,
      OrchestratorMcpFailure
    > = tool.name === "t3_thread_wait"
      ? (validateThreadWaitTimeoutMs((params as OrchestratorMcpThreadWaitInput).timeoutMs).pipe(
          Effect.flatMap((timeoutMs) => {
            const wait = (timeoutMs: number) =>
              waitForThread(scope, environmentId, {
                ...(params as OrchestratorMcpThreadWaitInput),
                timeoutMs,
              });
            if (scope.thread === undefined) return wait(timeoutMs);
            // The peer cannot see a steer sent here, so end its wait by asking where things stand.
            const steered = threads.awaitUserSteer(scope.thread.threadId);
            return wait(timeoutMs).pipe(
              Effect.asSome,
              Effect.raceFirst(Effect.as(steered, Option.none<OrchestratorMcpThreadWaitResult>())),
              Effect.flatMap(Option.match({ onNone: () => wait(1), onSome: Effect.succeed })),
            );
          }),
        ) as Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure>)
      : newest === undefined
        ? forwardTool(params)
        : readNewestOrRetry(forwardTool, newest, params);
    return Effect.andThen(
      requireEnabled,
      forwarded.pipe(
        Effect.catchIf(hidesThreadGroups(tool.name), () => threadGroupsUnavailable(environmentId)),
      ),
    );
  };

  const listLinks: PeerForwarding["Service"]["links"] = Effect.fn("PeerForwarding.listLinks")(
    function* (scope) {
      yield* forwardingCaller(scope);
      yield* requireEnabled;
      const listed = yield* links.list.pipe(Effect.mapError(linkStorageFailure));
      return {
        environmentId: scope.environmentId,
        links: listed.map((link) => ({
          environmentId: link.environmentId,
          label: link.label,
          status: link.status,
          access: link.access,
          expiresAt: DateTime.formatIso(link.expiresAt),
          lastError: link.lastError,
        })),
        notListed: notListedHint((yield* environment.getDescriptor).label),
      };
    },
  );

  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  const routing = Option.isSome(sql)
    ? yield* CaptainRouting.make.pipe(Effect.provideService(SqlClient.SqlClient, sql.value))
    : undefined;
  const captainTarget = Effect.fn("PeerForwarding.captainTarget")(function* (
    scope: Scope,
    input: CaptainConsultInput,
  ): Effect.fn.Return<CaptainTarget, OrchestratorMcpFailure> {
    const context = yield* forwardingCaller(scope);
    yield* assertLiveCaller(context);
    const { caller, limits } = context;
    if (
      !caller ||
      !isHomeThreadId(caller.id) ||
      limits.runtimeMode !== "full-access" ||
      limits.interactionMode !== "default" ||
      (yield* settings.getSettings.pipe(Effect.mapError(unavailable))).home.threadId !== caller.id
    )
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Only the current full-access Home can assign captain tasks.",
      });
    if (!routing)
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Captain routing is unavailable.",
      });
    const route = yield* routing
      .select(
        { environmentId: scope.environmentId, threadId: caller.id },
        input,
        scope.linkedEnvironments !== false,
        caller.activeRunId,
        ({ environmentId, projectId }) =>
          Effect.gen(function* () {
            let project: Project | undefined;
            if (environmentId === scope.environmentId) {
              if (Option.isNone(projects)) return;
              project = Option.getOrUndefined(
                yield* projects.value.getById(projectId, { resolveRepository: true }),
              );
            } else {
              if (links.disabled !== undefined) return;
              project = yield* peers.call({
                environmentId,
                tool: "t3_project_read",
                arguments: { projectId },
                limits,
                sender: {
                  environmentId: scope.environmentId,
                  threadId: caller.id,
                  title: caller.title,
                },
                success: Project,
              });
            }
            if (!project || project.id !== projectId || project.deletedAt || project.archivedAt)
              return;
            return coordinatorRepositoryKey(project);
          }).pipe(
            Effect.tapError((error) => Effect.logDebug("Coordinator project lookup failed", error)),
            Effect.mapError(
              () =>
                new HomeUnavailableError({ message: "Could not verify the project's repository." }),
            ),
          ),
      )
      .pipe(Effect.mapError(routingDenied));
    return {
      environmentId: route.environmentId,
      coordinator: route.coordinator,
      accept: (result: unknown) => route.accept(result).pipe(Effect.mapError(routingDenied)),
    };
  });

  return PeerForwarding.of({
    captainTarget,
    call,
    readThread,
    interruptThread,
    waitForThread,
    links: listLinks,
  });
});

export const layer = Layer.effect(PeerForwarding, make);
