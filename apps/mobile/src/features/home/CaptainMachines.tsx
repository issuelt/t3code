import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { CaptainRouting, CaptainWorkerMode } from "@t3tools/contracts/captainRouting";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { HomeFailoverConfigureInput } from "@t3tools/contracts/homeFailover";
import {
  createHomeSetupAtom,
  type HomeConnections,
} from "@t3tools/client-runtime/state/home-shortcuts";
import { useContext, useMemo, useState } from "react";

import { rosterHostAtom, useCaptainRead } from "./captainClient.ts";
import type { CaptainUI } from "./CaptainShelf.tsx";

export function PhoneHomeSettings({
  captains,
  Row,
  copy,
  environmentsAtom,
  isReadyAtom,
  saved = null,
  saveHost,
}: CaptainUI &
  HomeConnections & {
    saved?: EnvironmentId | null;
    saveHost?: (id: EnvironmentId | null) => void;
  }) {
  const registry = useContext(RegistryContext);
  const choice = useMemo(
    () =>
      createHomeSetupAtom(
        { environmentsAtom, isReadyAtom },
        captains.configs,
        rosterHostAtom,
        captains.list.permissionAtom,
        captains.enableHome.permissionAtom,
        saved,
      ),
    [captains, environmentsAtom, isReadyAtom, saved],
  );
  const selection = useAtomValue(choice);
  const current = selection?.current;
  const [confirm, setConfirm] = useState<ScopedThreadRef | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const alternatives = selection?.alternatives.map(({ id, label, connected }) => (
    <Row
      key={id}
      title={"Home · " + label}
      selected={id === selection.host}
      detail={connected ? "" : copy.unavailable}
      disabled={busy}
      onPress={() => {
        if (!registry.get(choice)?.alternatives.some((h) => h.id === id)) return;
        setConfirm(null);
        registry.set(rosterHostAtom, id);
        saveHost?.(id);
      }}
    />
  ));
  if (!current) return <>{alternatives}</>;
  const { id: environmentId, model, threadId, label } = current;
  const confirmed = confirm?.environmentId === environmentId && confirm.threadId === threadId;
  async function change() {
    if (busy || registry.get(choice)?.current !== current) return;
    if (threadId && !confirmed) {
      setConfirm({ environmentId, threadId });
      return;
    }
    if (!threadId && !model) return;
    setBusy(true);
    const result = threadId
      ? await runAtomCommand(
          registry,
          captains.disableHome,
          { environmentId, input: {} },
          { reportFailure: false },
        )
      : await runAtomCommand(
          registry,
          captains.enableHome,
          { environmentId, input: { modelSelection: model! } },
          { reportFailure: false },
        );
    setBusy(false);
    setConfirm(null);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(cause instanceof Error ? cause.message : copy.failure);
      return;
    }
    setError("");
    registry.set(rosterHostAtom, threadId ? null : environmentId);
    saveHost?.(threadId ? null : environmentId);
  }
  return (
    <>
      {alternatives}
      <Row
        title={threadId ? (confirmed ? copy.confirmDisable : copy.disableHome) : copy.enableHome}
        detail={[label, model?.model].filter(Boolean).join("  ")}
        danger={confirmed}
        disabled={busy}
        onPress={() => void change()}
      />
      {confirmed ? (
        <Row title={copy.cancel} disabled={busy} onPress={() => setConfirm(null)} />
      ) : null}
      {error ? <Row title={error} danger /> : null}
    </>
  );
}

type Props = CaptainUI & { home: ScopedThreadRef; canPair: boolean };

export function CaptainMachines(props: Props) {
  const { copy, Row } = props;
  const [expanded, toggle] = useState(false);
  return (
    <>
      <Row title={copy.machines} expanded={expanded} onPress={() => toggle(!expanded)} />
      {expanded ? <Machines {...props} /> : null}
    </>
  );
}

const next: Record<CaptainWorkerMode, CaptainWorkerMode> = {
  enabled: "preferred",
  preferred: "paused",
  paused: "enabled",
};

function Machines(props: Props) {
  const { captains, home, copy, Row, canPair } = props;
  const registry = useContext(RegistryContext);
  const environmentId = home.environmentId;
  const routing = useCaptainRead(captains.routing, { environmentId, input: {} });
  const [draft, edit] = useState<CaptainRouting | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const settings = draft ?? routing.data;
  if (!settings)
    return routing.failed ? (
      <Row title={copy.retry} danger onPress={routing.refresh} />
    ) : (
      <Row title={copy.loading} />
    );
  const { workers, coordinationOnly } = settings;
  async function save() {
    if (busy) return;
    setBusy(true);
    const result = await runAtomCommand(
      registry,
      captains.configure,
      {
        environmentId,
        input: {
          coordinationOnly,
          workers: workers.map(({ environmentId, mode }) => ({ environmentId, mode })),
        },
      },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(cause instanceof Error ? cause.message : copy.failure);
      return;
    }
    setError("");
    edit(null);
    routing.refresh();
    registry.update(captains.revision(environmentId), (n) => n + 1);
  }
  return (
    <>
      <Row
        title={copy.coordination}
        detail={coordinationOnly ? copy.on : copy.off}
        disabled={busy}
        onPress={() => edit({ ...settings, coordinationOnly: !coordinationOnly })}
      />
      {workers.map((w) => (
        <Row
          key={w.environmentId}
          title={w.label}
          detail={copy[w.mode]}
          caption={draft ? undefined : w.reason}
          disabled={busy || (coordinationOnly && w.environmentId === environmentId)}
          onPress={() =>
            edit({
              ...settings,
              workers: workers.map((v) => (v === w ? { ...v, mode: next[v.mode] } : v)),
            })
          }
        />
      ))}
      {error ? <Row title={error} danger /> : null}
      {draft ? (
        <Row title={busy ? copy.loading : copy.save} disabled={busy} onPress={() => void save()} />
      ) : null}
      {canPair && !draft ? <Backup {...props} routing={settings} /> : null}
    </>
  );
}

function Backup({ home, captains, Row, copy, routing }: Props & { routing: CaptainRouting }) {
  const registry = useContext(RegistryContext);
  const [selected, select] = useState<EnvironmentId | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const local = home.environmentId;
  const configs = useAtomValue(captains.configs);
  const status = useCaptainRead(captains.failover, { environmentId: local, input: {} });
  const target = selected ?? status.data?.peerEnvironmentId ?? local;
  const remoteAccess = useAtomValue(captains.access(target));
  const remote = useCaptainRead(
    captains.failover,
    selected && remoteAccess?.backup && status.data?.role === "off"
      ? { environmentId: selected, input: {} }
      : null,
    remoteAccess?.generation,
  );
  const config = configs.get(target);
  const model =
    config && selected && remote.data?.role === "off" && !remoteAccess?.home
      ? scheduledTaskDefaultModel(config, null)
      : null;
  const label = routing.workers.find((w) => w.environmentId === target)?.label ?? target;
  const offer = remote.data?.offers.find(
    (o) => o.primaryEnvironmentId === local && o.homeThreadId === home.threadId,
  );
  const waiting =
    remote.data?.state === "waiting" &&
    remote.data.peerEnvironmentId === local &&
    remote.data.homeThreadId === home.threadId;
  async function change(environmentId: EnvironmentId, input: HomeFailoverConfigureInput) {
    if (busy) return;
    setBusy(true);
    const result = await runAtomCommand(
      registry,
      captains.pair,
      { environmentId, input },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(cause instanceof Error ? cause.message : copy.failure);
    } else {
      setError("");
      select(
        input.role === "offer"
          ? input.backupEnvironmentId
          : input.role === "backup"
            ? environmentId
            : null,
      );
    }
    status.refresh();
    remote.refresh();
  }
  const current = status.data;
  if (!current)
    return status.failed ? (
      <Row title={copy.retry} danger onPress={status.refresh} />
    ) : (
      <Row title={copy.loading} />
    );
  return (
    <>
      <Row
        title={copy.backup}
        detail={copy[current.state]}
        onPress={() => {
          status.refresh();
          remote.refresh();
        }}
      />
      {error || current.reason ? (
        <Row title={error || current.reason || copy.failure} danger />
      ) : null}
      {current.role !== "off" ? (
        <Row
          title={copy.disarm}
          detail={label}
          disabled={busy || !current.canDisable}
          onPress={() => void change(local, { role: "off" })}
        />
      ) : (
        <>
          <Row title={copy.warning} />
          {routing.workers
            .filter((w) => w.environmentId !== local)
            .map((w) => (
              <Row
                key={w.environmentId}
                title={w.label}
                selected={selected === w.environmentId}
                disabled={busy || !w.online}
                onPress={() => {
                  setError("");
                  select(w.environmentId);
                  remote.refresh();
                }}
              />
            ))}
          {selected &&
          (!remoteAccess?.backup ||
            (remote.data?.role === "off" && !offer && !remoteAccess.home)) ? (
            <Row
              title={copy.invite}
              detail={label}
              disabled={busy}
              onPress={() =>
                void change(local, {
                  role: "offer",
                  backupEnvironmentId: selected,
                  homeThreadId: home.threadId,
                })
              }
            />
          ) : null}
          {selected &&
          remote.data &&
          !waiting &&
          (remote.data.role !== "off" || remoteAccess?.home) ? (
            <Row title={copy.unavailable} detail={label} danger />
          ) : null}
          {selected && remoteAccess?.backup && remote.failed ? (
            <Row title={copy.retry} danger onPress={remote.refresh} />
          ) : null}
          {selected && offer && !remoteAccess?.home ? (
            <Row
              title={copy.accept}
              caption={label}
              detail={model ? model.instanceId + " / " + model.model : copy.provider}
              disabled={busy || !model}
              onPress={() => {
                if (model)
                  void change(selected, {
                    role: "backup",
                    primaryEnvironmentId: local,
                    sessionId: offer.sessionId,
                    homeThreadId: home.threadId,
                    modelSelection: model,
                  });
              }}
            />
          ) : null}
          {selected && waiting ? (
            <Row
              title={copy.disarm}
              detail={label}
              disabled={busy}
              onPress={() => void change(selected, { role: "off" })}
            />
          ) : null}
          {selected && (waiting || !remoteAccess?.backup) ? (
            <Row
              title={copy.enable}
              detail={label}
              disabled={busy}
              onPress={() =>
                void change(local, {
                  role: "primary",
                  backupEnvironmentId: selected,
                  homeThreadId: home.threadId,
                })
              }
            />
          ) : null}
        </>
      )}
    </>
  );
}
