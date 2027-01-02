import { useOwnerWindow } from "~/lib/ownerWindow";
import { useEffect, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { Settings2Icon, RefreshCwIcon } from "lucide-react";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { ThreadId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type HomeFailoverConfigureInput,
  type HomeFailoverStatus,
} from "@t3tools/contracts/homeFailover";
import { type CaptainRouting, type CaptainWorkerMode } from "@t3tools/contracts/captainRouting";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createModelSelection } from "@t3tools/shared/model";
import { useEnvironmentScope } from "~/state/session";
import { homeEnvironment } from "~/state/home";
import { chooseHome, homeSelectionAtom } from "~/state/homeSelection";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironments } from "~/state/environments";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "~/state/query";
import {
  configureFailover,
  homeFailover,
  captainRouting,
  configureCaptains,
} from "~/state/captains";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import { useManagedPolicy } from "~/state/managedPolicy";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Dialog, DialogHeader, DialogTitle, DialogPopup, DialogPanel } from "../ui/dialog";
import { Button } from "../ui/button";
import { technicalHost } from "./captain.logic";

const BackupPreference = Schema.NullOr(
  Schema.Struct({ primary: EnvironmentId, backup: EnvironmentId, thread: ThreadId }),
);
export function useHomeTarget() {
  const owner = useOwnerWindow();
  const selection = useAtomValue(homeSelectionAtom);
  const { preference, primary, successors } = selection;
  const choose = chooseHome;
  const { environments } = useEnvironments();
  const choices = environments.filter(
    (e) =>
      selection.ids.has(e.environmentId) && e.serverConfig?.environment.capabilities.captainHome,
  );
  const [trusted, remember] = useLocalStorage("captains.backup", null, BackupPreference);
  const backup =
    trusted && trusted.primary === primary
      ? choices.find(
          (e) =>
            e.environmentId === trusted.backup &&
            e.serverConfig?.environment.capabilities.homeFailover,
        )
      : undefined;
  const mayCheck = useAtomValue(configureFailover.permissionAtom(backup?.environmentId ?? null));
  const standby = useEnvironmentQuery(
    backup && mayCheck ? homeFailover({ environmentId: backup.environmentId, input: {} }) : null,
  );
  const check = standby.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Only watch a previously authorized backup. Never follow an unrelated Home.
  useEffect(() => {
    if (!backup || !mayCheck) return;
    const update = () => {
      if (!owner.document.hidden) check();
    };
    const timer = owner.setInterval(update, 10000);
    owner.document.addEventListener("visibilitychange", update);
    return () => {
      owner.clearInterval(timer);
      owner.document.removeEventListener("visibilitychange", update);
    };
  }, [owner, backup, mayCheck, check]);
  const promoted =
    trusted &&
    backup &&
    standby.isSuccess &&
    standby.data?.state === "promoted" &&
    standby.data.peerEnvironmentId === primary &&
    standby.data.homeThreadId === trusted.thread &&
    backup.serverConfig?.settings.home?.threadId === trusted.thread;
  const host = promoted ? backup.environmentId : selection.host;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Remember a confirmed owner through disconnects. Never persist a setup default.
  useEffect(() => {
    if ((promoted || selection.home) && preference !== host) choose(host);
  }, [host, promoted, preference, selection.home]);
  const current = choices.find((e) => e.environmentId === host);
  const id = current?.serverConfig?.settings.home?.threadId;
  const home = host && id?.startsWith("home:") ? scopeThreadRef(host, id) : null;
  const caps = current?.serverConfig?.environment.capabilities;
  const modern = !!home && caps?.captainProjects === true;
  const canRoute = useEnvironmentScope(host, AuthSettingsWriteScope);
  const routed = !!(home && caps?.captainRouting && canRoute);
  const routing = useEnvironmentQuery(
    host && routed ? captainRouting({ environmentId: host, input: {} }) : null,
  );
  const connected = choices.map((e) => e.environmentId);
  const fingerprint = JSON.stringify(connected);
  const refresh = routing.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A worker reconnect changes the Home server's routing choice without changing its connection.
  useEffect(() => {
    if (fingerprint === "[]" || !routed) return;
    const update = () => {
      if (!owner.document.hidden) refresh();
    };
    update();
    owner.addEventListener("focus", update);
    owner.document.addEventListener("visibilitychange", update);
    return () => {
      owner.removeEventListener("focus", update);
      owner.document.removeEventListener("visibilitychange", update);
    };
  }, [owner, fingerprint, refresh, routed]);
  const technical =
    caps?.captainRouting && (!canRoute || !routing.isSuccess)
      ? null
      : technicalHost(routing.data, host, connected);
  return {
    home,
    host,
    readableThreadId: selection.readableThreadId,
    current,
    technical,
    routing: routed && routing.isSuccess ? routing.data : null,
    modern,
    choices,
    choose,
    refresh,
    remember,
    trusted,
    successors,
    canSetup: selection.canSetup,
    conflict: selection.conflict,
  };
}
export type HomeTarget = ReturnType<typeof useHomeTarget>;

function HomeModel({
  environmentId,
  onChoose,
  selection,
}: {
  environmentId: EnvironmentId;
  onChoose: (m: ModelSelection) => void;
  selection: ModelSelection | null;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const managedPolicy = useManagedPolicy(environmentId);
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const suggested = scheduledTaskDefaultModel({ settings, providers, managedPolicy }, null);
  const current = selection ?? suggested;
  const first = current?.instanceId ?? entries[0]?.instanceId;
  if (!first)
    return (
      <p>
        <T>Connect a provider first.</T>
      </p>
    );
  return (
    <div className="flex flex-wrap items-center gap-2">
      <T>Model</T>
      <ProviderModelPicker
        environmentId={environmentId}
        disabled={false}
        activeInstanceId={first}
        model={current?.model ?? ""}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={getCustomModelOptionsByInstance(
          settings,
          providers,
          first,
          current?.model ?? "",
        )}
        isComposerOwned={false}
        onInstanceModelChange={(instanceId, model) =>
          onChoose(createModelSelection(instanceId, model))
        }
      />
      {!selection && suggested && (
        <Button size="xs" variant="secondary" onClick={() => onChoose(suggested)}>
          <T>Use this model</T>
        </Button>
      )}
    </div>
  );
}

function WorkerSettings({
  environmentId,
  config,
  onSaved,
}: {
  environmentId: EnvironmentId;
  config: CaptainRouting;
  onSaved: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [draft, setDraft] = useState<CaptainRouting | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const settings = draft ?? config;
  const configure = useAtomCommand(configureCaptains, { reportFailure: false });
  const save = async () => {
    setBusy(true);
    const result = await configure({
      environmentId,
      input: {
        coordinationOnly: settings.coordinationOnly,
        workers: settings.workers.map(({ environmentId, mode }) => ({ environmentId, mode })),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, resolve));
      return;
    }
    setDraft(null);
    setError("");
    onSaved();
  };
  return (
    <>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={settings.coordinationOnly}
          onChange={(e) => setDraft({ ...settings, coordinationOnly: e.target.checked })}
        />
        <T>Coordination only on this machine</T>
      </label>
      {settings.workers.map((w) => (
        <label className="grid grid-cols-[1fr_auto] items-center gap-x-2" key={w.environmentId}>
          <span className="truncate">{w.label}</span>
          <select
            className="rounded-md bg-background px-2 py-1 text-sm"
            value={w.mode}
            disabled={settings.coordinationOnly && w.environmentId === environmentId}
            onChange={(e) =>
              setDraft({
                ...settings,
                workers: settings.workers.map((v) =>
                  v.environmentId === w.environmentId
                    ? { ...v, mode: e.target.value as CaptainWorkerMode }
                    : v,
                ),
              })
            }
          >
            <option value="preferred">{gt`Preferred`}</option>
            <option value="enabled">{gt`Enabled`}</option>
            <option value="paused">{gt`Paused`}</option>
          </select>
          {!draft && w.reason && (
            <span className="col-span-2 text-xs text-muted-foreground">{w.reason}</span>
          )}
        </label>
      ))}
      {error && <p role="alert">{error}</p>}
      <div className="flex items-center justify-end gap-2">
        <Button
          size="icon"
          variant="ghost"
          aria-label={gt`Refresh`}
          disabled={busy}
          onClick={() => {
            setDraft(null);
            onSaved();
          }}
        >
          <RefreshCwIcon />
        </Button>
        <Button size="sm-touch" disabled={!draft || busy} onClick={() => void save()}>
          <T>Save</T>
        </Button>
      </div>
    </>
  );
}

function HomeSettings({
  target,
  environmentId,
}: {
  target: HomeTarget;
  environmentId: EnvironmentId;
}) {
  const resolve = useMessages();
  const [selection, setSelection] = useState<ModelSelection | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const enable = useAtomCommand(homeEnvironment.enable, { reportFailure: false });
  const disable = useAtomCommand(homeEnvironment.disable, { reportFailure: false });
  const canOperate = useAtomValue(homeEnvironment.enable.permissionAtom(environmentId));
  const canBackup = useAtomValue(configureFailover.permissionAtom(environmentId));
  const canConfigure = useAtomValue(configureCaptains.permissionAtom(environmentId));
  const caps = target.current?.serverConfig?.environment.capabilities;
  const query = useEnvironmentQuery(
    caps?.captainRouting && canConfigure ? captainRouting({ environmentId, input: {} }) : null,
  );
  const status = useEnvironmentQuery(
    caps?.homeFailover && canBackup ? homeFailover({ environmentId, input: {} }) : null,
  );
  const submit = async () => {
    const latest = appAtomRegistry.get(homeSelectionAtom);
    if (latest.host !== environmentId || latest.home?.threadId !== target.home?.threadId) return;
    if (!target.home && (!selection || !latest.canSetup)) return;
    setBusy(true);
    const result = target.home
      ? await disable({ environmentId, input: {} })
      : await enable({ environmentId, input: { modelSelection: selection! } });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, resolve));
      return;
    }
    setError("");
    setConfirm(false);
    target.choose(target.home ? null : environmentId);
  };
  return (
    <>
      {canOperate &&
        (target.home || target.canSetup) &&
        (!status.data || status.data.role === "off") &&
        (!target.home ? (
          <>
            <HomeModel
              environmentId={environmentId}
              selection={selection}
              onChoose={setSelection}
            />
            <Button disabled={busy || !selection} onClick={() => void submit()}>
              <T>Enable Home</T>
            </Button>
          </>
        ) : (
          <div className="flex justify-end gap-1">
            {confirm && (
              <Button size="sm-touch" variant="ghost" onClick={() => setConfirm(false)}>
                <T>Cancel</T>
              </Button>
            )}
            <Button
              size="sm-touch"
              variant="ghost-destructive"
              disabled={busy}
              onClick={() => (confirm ? void submit() : setConfirm(true))}
            >
              {confirm ? <T>Confirm disable</T> : <T>Disable Home</T>}
            </Button>
          </div>
        ))}
      {error && <p role="alert">{error}</p>}
      {query.error && <p role="alert">{query.error}</p>}
      {query.data && (
        <WorkerSettings
          config={query.data}
          environmentId={environmentId}
          onSaved={() => {
            query.refresh();
            target.refresh();
          }}
        />
      )}
      {status.data &&
        (status.data.role !== "off" ||
          status.data.offers.length > 0 ||
          (target.home && (query.data?.workers.length ?? 0) > 1)) && (
          <BackupSettings
            target={target}
            environmentId={environmentId}
            status={status.data}
            routing={query.data}
            refresh={status.refresh}
          />
        )}
      {status.error && <p role="alert">{status.error}</p>}
    </>
  );
}

export function HomeControls({ target }: { target: HomeTarget }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { host, choices, home } = target;
  const current = target.current;
  const alternatives = choices.filter(
    (e) =>
      e.serverConfig?.settings.home.threadId &&
      !Array.from(target.successors.values()).includes(e.environmentId),
  );
  const canOperate = useEnvironmentScope(host, "orchestration:operate");
  const canManage = useEnvironmentScope(host, AuthSettingsWriteScope);
  if (
    choices.length === 0 ||
    (!home && !target.canSetup && !target.conflict) ||
    (!target.conflict && !canManage && !canOperate)
  )
    return null;
  return (
    <>
      {home ? (
        <Button
          size="icon"
          variant="ghost-muted"
          aria-label={gt`Home settings`}
          onClick={() => setOpen(true)}
        >
          <Settings2Icon />
        </Button>
      ) : (
        <Button size="sm-touch" variant="ghost" onClick={() => setOpen(true)}>
          <Settings2Icon />
          {target.conflict ? <T>Home host</T> : <T>Set up Home</T>}
        </Button>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>Home settings</T>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            {target.conflict && alternatives.length === 1 && !current && (
              <Button onClick={() => target.choose(alternatives[0]!.environmentId)}>
                <T>Home host</T> {alternatives[0]!.label}
              </Button>
            )}
            {target.conflict && alternatives.length > 1 && (
              <label className="flex items-center justify-between gap-3">
                <T>Home host</T>
                <select
                  value={current?.environmentId ?? ""}
                  className="min-w-0 rounded-lg bg-background px-2 py-1"
                  onChange={(e) => target.choose(EnvironmentId.make(e.target.value))}
                >
                  {!current && <option disabled value="">{gt`Select a machine`}</option>}
                  {alternatives.map((e) => (
                    <option key={e.environmentId} value={e.environmentId}>
                      {e.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {current && (
              <HomeSettings
                key={current.environmentId}
                environmentId={current.environmentId}
                target={target}
              />
            )}
            {open &&
              current &&
              choices
                .filter(
                  (e) =>
                    e.environmentId !== current.environmentId &&
                    !e.serverConfig?.settings.home.threadId &&
                    e.serverConfig?.environment.capabilities.homeFailover,
                )
                .map((peer) => <BackupPeer key={peer.environmentId} target={target} peer={peer} />)}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}

function BackupPeer({ target, peer }: { target: HomeTarget; peer: HomeTarget["choices"][number] }) {
  const environmentId = peer.environmentId;
  const canBackup = useAtomValue(configureFailover.permissionAtom(environmentId));
  const query = useEnvironmentQuery(canBackup ? homeFailover({ environmentId, input: {} }) : null);
  if (!query.data || (query.data.role === "off" && !query.data.offers.length)) return null;
  return (
    <div>
      {peer.label}
      <BackupSettings
        environmentId={environmentId}
        target={{ ...target, current: peer, host: environmentId, home: null }}
        status={query.data}
        routing={null}
        refresh={query.refresh}
      />
    </div>
  );
}

function BackupSettings({
  environmentId,
  status,
  target,
  routing,
  refresh,
}: {
  environmentId: EnvironmentId;
  status: HomeFailoverStatus;
  target: HomeTarget;
  routing: CaptainRouting | null;
  refresh: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [offerSent, setOfferSent] = useState<EnvironmentId>();
  const [selection, setSelection] = useState<ModelSelection | null>(null);
  const configure = useAtomCommand(configureFailover, { reportFailure: false });
  const save = async (input: HomeFailoverConfigureInput) => {
    if (busy) return;
    setBusy(true);
    const result = await configure({ environmentId, input });
    setBusy(false);
    refresh();
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, resolve));
      return;
    }
    setError("");
    if (input.role === "offer") setOfferSent(input.backupEnvironmentId);
    if (input.role === "primary") {
      target.choose(environmentId);
      target.remember({
        primary: environmentId,
        backup: input.backupEnvironmentId,
        thread: input.homeThreadId,
      });
    }
    if (input.role === "off") {
      if (status.state === "promoted") target.choose(environmentId);
      if (target.trusted?.primary === environmentId || target.trusted?.backup === environmentId)
        target.remember(null);
    }
  };
  const states = {
    off: gt`Off`,
    waiting: gt`Waiting`,
    active: gt`Active`,
    standby: gt`Standby`,
    paused: gt`Paused`,
    promoted: gt`Promoted`,
    retired: gt`Retired`,
  };
  const thread = target.home?.threadId;
  return (
    <details className="border-t border-border pt-3">
      <summary className="cursor-pointer text-sm font-medium">
        <T>Home backup</T> ({states[status.state]})
      </summary>
      <div className="mt-3 grid gap-3 text-sm">
        {status.reason && <p role="status">{status.reason}</p>}
        {status.role !== "off" ? (
          <>
            <p className="text-xs text-muted-foreground">
              {routing?.workers.find((w) => w.environmentId === status.peerEnvironmentId)?.label ??
                status.peerEnvironmentId}
            </p>
            <Button
              size="sm-touch"
              disabled={busy || !status.canDisable}
              onClick={() => void save({ role: "off" })}
            >
              <T>Disarm backup</T>
            </Button>
          </>
        ) : (
          <>
            <p>
              <T>
                Only trust a machine that may read this Home's conversation and decisions. Each
                machine keeps its own credentials. If the backup goes offline, Home pauses dispatch.
              </T>
            </p>
            {thread ? (
              <>
                <p className="text-xs text-muted-foreground">
                  <T>
                    Invite a linked machine with Home off. Accept there, then enable the backup
                    here.
                  </T>
                </p>
                {routing?.workers
                  .filter((w) => w.environmentId !== environmentId)
                  .map((w) => (
                    <div key={w.environmentId} className="flex flex-wrap items-center gap-1">
                      <span className="min-w-0 flex-1 truncate">{w.label}</span>
                      <Button
                        size="xs"
                        variant="secondary"
                        disabled={busy || !w.online}
                        onClick={() =>
                          void save({
                            role: "offer",
                            backupEnvironmentId: w.environmentId,
                            homeThreadId: thread,
                          })
                        }
                      >
                        {offerSent === w.environmentId ? gt`Invited` : gt`Invite`}
                      </Button>
                      <Button
                        size="xs"
                        disabled={busy || !w.online}
                        onClick={() =>
                          void save({
                            role: "primary",
                            backupEnvironmentId: w.environmentId,
                            homeThreadId: thread,
                          })
                        }
                      >
                        <T>Enable backup</T>
                      </Button>
                    </div>
                  ))}
              </>
            ) : (
              <>
                <HomeModel
                  environmentId={environmentId}
                  selection={selection}
                  onChoose={setSelection}
                />
                {status.offers.map((offer) => (
                  <div className="grid gap-1" key={offer.sessionId}>
                    <strong>{offer.label}</strong>
                    <span className="text-xs break-all text-muted-foreground">
                      {offer.primaryEnvironmentId} / {offer.homeThreadId}
                    </span>
                    <Button
                      size="sm-touch"
                      disabled={busy || !selection}
                      onClick={() => {
                        if (selection)
                          void save({
                            role: "backup",
                            sessionId: offer.sessionId,
                            primaryEnvironmentId: offer.primaryEnvironmentId,
                            homeThreadId: offer.homeThreadId,
                            modelSelection: selection,
                          });
                      }}
                    >
                      <T>Accept backup role</T>
                    </Button>
                  </div>
                ))}
              </>
            )}
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <Button size="xs" variant="ghost" onClick={refresh}>
          <T>Refresh</T>
        </Button>
      </div>
    </details>
  );
}
