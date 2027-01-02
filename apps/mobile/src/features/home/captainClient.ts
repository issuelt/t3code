import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { createHomeEnvironmentAtoms } from "@t3tools/client-runtime/state/home";
import { coordinatorCommand } from "@t3tools/client-runtime/state/coordinators";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  createEnvironmentRpcCommand,
  runAtomCommand,
  environmentSessionGenerationAtom,
  type AtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentThreadStructure,
  ThreadStructure,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, RunId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { CaptainRouting } from "@t3tools/contracts/captainRouting";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isHomeThreadId,
  type Captain,
  type CaptainActivityItem,
  type CaptainProfile,
} from "@t3tools/contracts/home";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useEffect, useEffectEvent, useState } from "react";

export type CaptainPanelTarget = {
  home: ScopedThreadRef;
  originalHomeEnvironmentId?: EnvironmentId;
  target: ScopedThreadRef;
  name: string;
  mode: "activity" | "appearance";
};

export function sameThread(a: ScopedThreadRef, b: ScopedThreadRef) {
  return a.environmentId === b.environmentId && a.threadId === b.threadId;
}

export function forPair(
  { home, target, originalHomeEnvironmentId }: CaptainPanelTarget,
  item: CaptainActivityItem,
) {
  return (
    sameThread(target, item) &&
    home.threadId === item.homeThreadId &&
    (originalHomeEnvironmentId ?? home.environmentId) === item.homeEnvironmentId
  );
}

export function appearanceInput(
  profile: Captain,
  appearance: Pick<CaptainProfile, "color" | "shape" | "face">,
  home: ScopedThreadRef,
) {
  return {
    threadId: profile.threadId,
    captain: {
      name: profile.name,
      job: profile.job,
      shape: appearance.shape,
      color: appearance.color,
      face: appearance.face,
    },
    ...(sameThread(profile, home) ? { homeAppearance: true as const } : {}),
  };
}

type Shortcut = {
  soleHome?: boolean;
  disabledHomes?: readonly EnvironmentId[];
  previousHost?: EnvironmentId | undefined;
  thread: { environmentId: EnvironmentId; id: string };
  connectionState: string;
};

export const rosterHostAtom = Atom.make<EnvironmentId | null>(null).pipe(Atom.keepAlive);

export function forgetRosterHost(
  registry: AtomRegistry.AtomRegistry,
  removed: EnvironmentId,
  saved: EnvironmentId | null | undefined,
  saveHost: (id: null) => void,
) {
  if (registry.get(rosterHostAtom) === removed) registry.set(rosterHostAtom, null);
  if (saved === removed) saveHost(null);
}

function selectedHome(selectedKey: string | null) {
  const ref = selectedKey ? parseScopedThreadKey(selectedKey) : null;
  return ref && isHomeThreadId(ref.threadId) ? ref : null;
}

export function rosterEnvironment(
  shortcuts: readonly Shortcut[],
  saved: EnvironmentId | null,
  selectedKey: string | null,
  retained: EnvironmentId | null = null,
) {
  const sole = shortcuts.length === 1 && shortcuts[0]?.soleHome !== false;
  const selected = selectedHome(selectedKey);
  const chosen = saved ?? selected?.environmentId ?? retained;
  const host = chosen && !shortcuts[0]?.disabledHomes?.includes(chosen) ? chosen : null;
  return shortcuts.find(
    ({ thread, connectionState, previousHost }) =>
      connectionState === "connected" &&
      ((host === null && sole) ||
        thread.environmentId === host ||
        (host !== null &&
          previousHost === host &&
          (saved || !selected || selected.threadId === thread.id))),
  )?.thread.environmentId;
}

export function useRosterEnvironment(
  shortcuts: readonly Shortcut[],
  saved: EnvironmentId | null,
  selectedKey: string | null,
  visible: boolean,
) {
  const registry = useContext(RegistryContext);
  const retained = useAtomValue(rosterHostAtom);
  const expanded = rosterEnvironment(shortcuts, saved, selectedKey, retained);
  const host = expanded ?? saved ?? selectedHome(selectedKey)?.environmentId ?? retained;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Phone navigation drops the selected row when Home is covered.
  useEffect(() => {
    if (visible && host && host !== retained) registry.set(rosterHostAtom, host);
  }, [registry, visible, host, retained]);
  // Cached offline Home stays readable, never substitute a peer.
  return (
    host ??
    (shortcuts.length === 1 && shortcuts[0]?.soleHome
      ? shortcuts[0].thread.environmentId
      : undefined)
  );
}

export function eligibleWorkers(
  home: EnvironmentId,
  routing: CaptainRouting,
  allowed: ReadonlySet<EnvironmentId>,
) {
  const ranked = routing.workers
    .filter(
      (worker) =>
        worker.online &&
        worker.eligible &&
        worker.mode !== "paused" &&
        (!routing.coordinationOnly || worker.environmentId !== home),
    )
    .sort(
      (a, b) =>
        Number(b.mode === "preferred") - Number(a.mode === "preferred") ||
        Number(b.environmentId === home) - Number(a.environmentId === home),
    );
  const selected = ranked[0]?.environmentId;
  return {
    eligible: ranked.filter((worker) => allowed.has(worker.environmentId)),
    technicalId: selected && allowed.has(selected) ? selected : undefined,
  };
}

// A tool completion can invalidate a batch while Home is still working. Only the
// receipt response is evidence of delivery. Stop at the previous run.
function latestConsult(projection: ThreadStructure | undefined) {
  const run = projection?.runs.at(-1);
  if (!projection || !run || run.status !== "running") return null;
  for (let i = projection.turnItems.length - 1; i >= 0; i--) {
    const item = projection.turnItems[i]!;
    if (item.runId !== run.id) break;
    if (
      item.type === "dynamic_tool" &&
      item.status === "completed" &&
      item.toolName?.endsWith("t3_captain")
    )
      return item.id;
  }
  return null;
}

export function receiptBatches(
  runs: ReadonlyArray<Pick<ThreadStructure["runs"][number], "id" | "userMessageId" | "status">>,
  consult: string | null = null,
) {
  const batches = new Map<MessageId, { ids: RunId[]; status: string }>();
  for (let start = 0; start < runs.length; start += 100) {
    const group = runs.slice(start, start + 100);
    const batch = { ids: group.map((r) => r.id), status: group.map((r) => r.status).join(",") };
    if (consult && start + group.length === runs.length) batch.status += ":" + consult;
    for (const run of group) batches.set(run.userMessageId, batch);
  }
  return batches;
}

export function importedReceiptBatches(rows: ThreadStructure["visibleTurnItems"]) {
  const batches = new Map<MessageId, MessageId[]>();
  let batch: MessageId[] = [];
  for (const { item, visibility } of rows) {
    if (
      visibility !== "local" ||
      item.type !== "user_message" ||
      item.runId !== null ||
      batches.has(item.messageId)
    )
      continue;
    if (batch.length === 100) batch = [];
    batch.push(item.messageId);
    batches.set(item.messageId, batch);
  }
  return batches;
}

export function createCaptainCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  const home = createHomeEnvironmentAtoms(runtime);
  const list = createEnvironmentRpcCommand(runtime, {
    label: "captain.list",
    tag: WS_METHODS.captainList,
  });
  const ensure = createEnvironmentRpcCommand(runtime, {
    label: "captain.ensure",
    tag: WS_METHODS.captainEnsure,
  });
  const set = createEnvironmentRpcCommand(runtime, {
    label: "captain.set",
    tag: WS_METHODS.captainSet,
  });
  const activity = createEnvironmentRpcCommand(runtime, {
    label: "captain.activity",
    tag: WS_METHODS.captainActivity,
  });
  const routing = createEnvironmentRpcCommand(runtime, {
    label: "captain.routing",
    tag: WS_METHODS.captainRouting,
  });
  const configure = createEnvironmentRpcCommand(runtime, {
    label: "captain.configure",
    tag: WS_METHODS.captainConfigure,
  });
  const failover = createEnvironmentRpcCommand(runtime, {
    label: "home.failover",
    tag: WS_METHODS.homeFailover,
  });
  const pair = createEnvironmentRpcCommand(runtime, {
    label: "home.failover.configure",
    tag: WS_METHODS.homeFailoverConfigure,
  });
  const receipts = createEnvironmentRpcCommand(runtime, {
    label: "captain.receipts",
    tag: WS_METHODS.captainReceipts,
  });

  return {
    enableHome: home.enable,
    disableHome: home.disable,
    list,
    ensure,
    set,
    activity,
    routing,
    configure,
    failover,
    pair,
    receipts,
    generation: (id: EnvironmentId) => environmentSessionGenerationAtom(runtime, id),
  };
}

export function createCaptainClient<R, E>(
  {
    enableHome,
    disableHome,
    list,
    ensure,
    set,
    activity,
    routing,
    configure,
    failover,
    pair,
    receipts,
    generation,
  }: ReturnType<typeof createCaptainCommands<R, E>>,
  configs: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>,
  connected: Atom.Atom<readonly EnvironmentId[]>,
  projects: Atom.Atom<readonly EnvironmentProject[]>,
  shell: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>,
  detail: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadStructure | null>,
) {
  const revision = Atom.family((_id: EnvironmentId) => Atom.make(0));
  const batches = Atom.family((key: string) => {
    const ref = JSON.parse(key) as ScopedThreadRef;
    const runs = Atom.make((get) => get(detail(ref))?.projection.runs);
    const consult = Atom.make((get) => latestConsult(get(detail(ref))?.projection));
    return Atom.make((get) => receiptBatches(get(runs) ?? [], get(consult)));
  });
  const importedBatches = Atom.family((key: string) => {
    const ref = JSON.parse(key) as ScopedThreadRef;
    return Atom.make((get) =>
      importedReceiptBatches(get(detail(ref))?.projection.visibleTurnItems ?? []),
    );
  });
  const deliveries = Atom.family((key: string) => {
    const { home, ids, importedMessageIds } = JSON.parse(key) as {
      home: ScopedThreadRef;
      ids: RunId[];
      importedMessageIds?: MessageId[];
    };
    return Atom.make((get) =>
      receipts.run(get.registry, {
        environmentId: home.environmentId,
        input: {
          homeThreadId: home.threadId,
          runIds: ids,
          ...(importedMessageIds ? { importedMessageIds } : {}),
        },
      }),
    ).pipe(Atom.setIdleTTL(0));
  });
  const access = Atom.family((id: EnvironmentId) =>
    Atom.make((get) => {
      const config = get(configs).get(id);
      const flags = config?.environment.capabilities;
      if (!flags?.captainHome || !get(connected).includes(id) || !get(list.permissionAtom(id)))
        return null;
      return {
        generation: get(generation(id)),
        home: config?.settings.home.threadId,
        projects: flags.captainProjects === true,
        ensure: flags.captainProjects === true && get(ensure.permissionAtom(id)),
        set: get(set.permissionAtom(id)),
        configure: flags.captainRouting === true && get(configure.permissionAtom(id)),
        backup:
          flags.homeFailover === true &&
          get(pair.permissionAtom(id)) &&
          get(failover.permissionAtom(id)),
        routing: flags.captainRouting === true ? get(routing.permissionAtom(id)) : null,
        receipts: flags.captainReceipts === true && get(receipts.permissionAtom(id)),
        activity: get(activity.permissionAtom(id)),
      };
    }),
  );
  const workers = Atom.make(
    (get) => new Set(get(connected).filter((id) => get(access(id))?.ensure)),
  );
  const historyHosts = Atom.make((get) =>
    get(connected)
      .filter((id) => get(access(id))?.activity)
      .map((environmentId) => ({
        environmentId,
        label: get(configs).get(environmentId)?.environment.label,
      })),
  );
  return {
    coordinator: coordinatorCommand(configure, ensure),
    enableHome,
    disableHome,
    list,
    ensure,
    set,
    activity,
    routing,
    configure,
    failover,
    pair,
    historyHosts,
    deliveries,
    batches,
    importedBatches,
    access,
    projects,
    configs,
    shell,
    workers,
    revision,
  };
}

export type CaptainClient = ReturnType<typeof createCaptainClient>;

// All reads are guarded commands. Keep their answers only in the visible component,
// especially private messages, which must never enter a persisted query cache.
export function useCaptainRead<I, A, E>(
  command: AtomCommand<I, A, E>,
  target: I | null,
  revision: string | number = 0,
  retainGeneration?: number,
  refreshMs?: number,
) {
  const registry = useContext(RegistryContext);
  const [retry, setRetry] = useState(0);
  const scope =
    target === null || retainGeneration === undefined
      ? null
      : JSON.stringify([target, retainGeneration]);
  const key = target === null ? null : JSON.stringify([target, revision, retry, retainGeneration]);
  const request = useEffectEvent(() => target);
  const [answer, setAnswer] = useState<{
    key: string;
    scope: string | null;
    result: AtomCommandResult<A, E>;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Interrupt the guarded RPC on blur, disconnect, permission change or a different pair.
  useEffect(() => {
    const input = request();
    if (key === null || input === null) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    void runAtomCommand(registry, command, input, {
      signal: controller.signal,
      reportFailure: false,
    }).then((result) => {
      if (controller.signal.aborted) return;
      setAnswer({ key, scope, result });
      if (refreshMs !== undefined && result._tag === "Success") {
        timer = setTimeout(() => setRetry((n) => n + 1), refreshMs);
      }
    });
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [command, key, scope, registry, refreshMs]);
  // Refreshes of the same authorized roster keep their rows. Never retain a
  // private transcript, a different pair, or a previous connection generation.
  const result = answer?.key === key || (scope && answer?.scope === scope) ? answer.result : null;
  return {
    data: result?._tag === "Success" ? result.value : null,
    failed: result?._tag === "Failure",
    refresh: () => setRetry((n) => n + 1),
  };
}

export function useCurrentHome(client: CaptainClient, home: ScopedThreadRef) {
  const access = useAtomValue(client.access(home.environmentId));
  return access?.home === home.threadId ? access : null;
}

export function pairScope(home: ScopedThreadRef) {
  return { homeEnvironmentId: home.environmentId, homeThreadId: home.threadId };
}
