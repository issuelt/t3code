import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { CaptainRouting, CaptainWorkerMode } from "@t3tools/contracts/captainRouting";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { HomeFailoverConfigureInput } from "@t3tools/contracts/homeFailover";
import type { PhoneHome } from "../../state/phoneHome.ts";
import { useContext, useState } from "react";
import { useCaptainRead, sameThread } from "./captainClient.ts";
import type { CaptainUI } from "./CaptainShelf.tsx";

type HomeHistoryProps = CaptainUI & {
  phoneHome: PhoneHome;
  open: (ref: ScopedThreadRef, title: string) => void;
};

export function PhoneHomeSettings(props: HomeHistoryProps) {
  return (
    <>
      <HomeHistory {...props} />
      <HomeLifecycle {...props} />
    </>
  );
}

function HomeLifecycle({ captains, Row, copy, phoneHome }: CaptainUI & { phoneHome: PhoneHome }) {
  const registry = useContext(RegistryContext);
  const selection = useAtomValue(phoneHome.selection);
  const configs = useAtomValue(captains.configs);
  const [confirm, setConfirm] = useState<ScopedThreadRef | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const environmentId = selection.home?.environmentId ?? selection.setup;
  const config = environmentId && configs.get(environmentId);
  const threadId = selection.home?.threadId;
  const model =
    !threadId && config?.providers?.length ? scheduledTaskDefaultModel(config, null) : null;
  const writable = useAtomValue(captains.disableHome.permissionAtom(environmentId ?? null));
  const canDisable = config ? config.environment.capabilities.homeOwnership === true : false;
  if (!environmentId || !config || (threadId ? !writable || !canDisable : !model)) return null;
  const confirmed = confirm?.environmentId === environmentId && confirm.threadId === threadId;
  async function change() {
    if (busy || !environmentId || registry.get(phoneHome.selection) !== selection) return;
    if (threadId && !canDisable) return;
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
          { environmentId, input: { expectedThreadId: threadId } },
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
  }
  return (
    <>
      <Row
        title={threadId ? (confirmed ? copy.confirmDisable : copy.disableHome) : copy.enableHome}
        detail={model?.model}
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

export function HomeHistory({ phoneHome, captains, Row, copy, open }: HomeHistoryProps) {
  const [expanded, toggle] = useState(false);
  const registry = useContext(RegistryContext);
  const { histories, claims, disableable, complete, conflict } = useAtomValue(phoneHome.selection);
  if (!histories.length) return null;
  return (
    <>
      <Row
        title={conflict ? copy.reviewHomes : copy.homeHistory}
        expanded={expanded}
        detail={
          !conflict
            ? undefined
            : !complete
              ? copy.reconnectHome
              : claims.length
                ? copy.recoverHome
                : disableable.length
                  ? copy.disableExtraHome
                  : copy.updateHome
        }
        onPress={() => toggle(!expanded)}
      />
      {expanded &&
        histories.map((ref) => (
          <HistoryRow
            key={JSON.stringify(ref)}
            captains={captains}
            Row={Row}
            copy={copy}
            target={ref}
            phoneHome={phoneHome}
            canDisable={disableable.some((item) => sameThread(item, ref))}
            open={(title) => {
              if (registry.get(phoneHome.selection).histories.some((h) => sameThread(h, ref)))
                open(ref, title);
            }}
          />
        ))}
    </>
  );
}

function HistoryRow({
  captains,
  Row,
  copy,
  target,
  phoneHome,
  canDisable,
  open,
}: CaptainUI & {
  target: ScopedThreadRef;
  phoneHome: PhoneHome;
  canDisable: boolean;
  open: (title: string) => void;
}) {
  const registry = useContext(RegistryContext);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const thread = useAtomValue(captains.shell(target));
  const hostLabel = useAtomValue(
    captains.configs,
    (configs) => configs.get(target.environmentId)?.environment.label,
  );
  const title = thread?.title || copy.openThread;
  const timestamp = thread?.updatedAt
    ? new Date(thread.updatedAt).toLocaleString()
    : target.threadId;
  async function disableExtra() {
    if (busy) return;
    if (!confirm) {
      setConfirm(true);
      return;
    }
    if (!registry.get(phoneHome.selection).disableable.some((item) => sameThread(item, target)))
      return;
    setBusy(true);
    const result = await runAtomCommand(
      registry,
      captains.disableHome,
      { environmentId: target.environmentId, input: { expectedThreadId: target.threadId } },
      { reportFailure: false },
    );
    setBusy(false);
    setConfirm(false);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(cause instanceof Error ? cause.message : copy.failure);
      return;
    }
    setError("");
  }
  return (
    <>
      <Row
        title={title}
        detail={[hostLabel, timestamp].filter(Boolean).join("  ")}
        onPress={() => open(title)}
      />
      {canDisable ? (
        <Row
          title={confirm ? copy.confirmDisable : copy.disableHome}
          detail={hostLabel}
          danger={confirm}
          disabled={busy}
          onPress={() => void disableExtra()}
        />
      ) : null}
      {canDisable && confirm ? (
        <Row title={copy.cancel} disabled={busy} onPress={() => setConfirm(false)} />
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
