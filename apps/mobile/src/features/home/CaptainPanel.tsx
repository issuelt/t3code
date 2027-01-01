import { RegistryContext, useAtomValue, useAtomRefresh } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { RunId, MessageId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { Captain } from "@t3tools/contracts/home";
import { Fragment, useContext, useEffect, useState } from "react";

import {
  appearanceInput,
  forPair,
  pairScope,
  sameThread,
  useCaptainRead,
  useCurrentHome,
  type CaptainPanelTarget,
} from "./captainClient.ts";
import { CaptainMachines } from "./CaptainMachines.tsx";
import { deliveryRunAtom } from "./deliveryJump.ts";
import { choices, type Portrait } from "./captainPortrait.ts";
import type { CaptainUI } from "./CaptainShelf.tsx";

interface PanelProps extends CaptainUI {
  params: CaptainPanelTarget;
  close: () => void;
}

export function CaptainPanel(props: PanelProps) {
  const { captains, params, Row, copy } = props;
  const current = useCurrentHome(captains, params.home);
  const access = useAtomValue(captains.access(params.target.environmentId));
  const edit = params.mode === "appearance";
  if (
    !current ||
    (params.originalHomeEnvironmentId && !current.receipts) ||
    !(edit ? access?.set : access?.activity)
  )
    return <Row title={copy.unavailable} danger />;
  const key = JSON.stringify([params, current.generation, access?.generation]);
  if (!edit) return <Activity key={key} {...props} />;
  return (
    <Fragment key={key}>
      <Appearance {...props} />
      {sameThread(params.home, params.target) && current.configure && current.routing ? (
        <CaptainMachines {...props} home={params.home} canPair={current.backup} />
      ) : null}
    </Fragment>
  );
}

function Appearance(props: PanelProps) {
  const { captains, params, Row, copy } = props;
  const { home, target } = params;
  const roster = useCaptainRead(captains.list, {
    environmentId: target.environmentId,
    input: pairScope(home),
  });
  const profile = sameThread(target, home)
    ? roster.data?.home
    : roster.data?.captains.find((c) => c.role === "technical" && sameThread(target, c));
  if (roster.failed)
    return <Row title={copy.retry} detail={copy.failure} onPress={roster.refresh} danger />;
  if (!profile || !sameThread(profile, target))
    return <Row title={roster.data ? copy.unavailable : copy.loading} />;
  return <Editor {...props} profile={profile} />;
}

function Editor({
  profile,
  captains,
  params,
  copy,
  Row,
  close,
}: PanelProps & { profile: Captain }) {
  const [draft, setDraft] = useState<Portrait>(profile);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const registry = useContext(RegistryContext);
  const save = async () => {
    setBusy(true);
    const result = await runAtomCommand(
      registry,
      captains.set,
      { environmentId: profile.environmentId, input: appearanceInput(profile, draft, params.home) },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag === "Failure") {
      setFailed(true);
      return;
    }
    registry.update(captains.revision(profile.environmentId), (n) => n + 1);
    close();
  };
  return (
    <>
      <Row portrait={draft} title={params.name} size={72} />
      {(["shape", "color", "face"] as const).map((key) => {
        const options = choices[key].includes(profile[key])
          ? choices[key]
          : [profile[key], ...choices[key]];
        const next = options[(options.indexOf(draft[key]) + 1) % options.length]!;
        return (
          <Row
            key={key}
            title={copy[key]}
            detail={String(options.indexOf(draft[key]) + 1) + " / " + options.length}
            portrait={{ ...draft, [key]: next }}
            size={32}
            disabled={busy}
            onPress={() => setDraft({ ...draft, [key]: next })}
          />
        );
      })}
      {failed ? <Row title={copy.failure} danger /> : null}
      <Row title={busy ? copy.loading : copy.save} disabled={busy} onPress={() => void save()} />
    </>
  );
}

function Activity({ captains, params, Row, copy }: PanelProps) {
  const { home, target, originalHomeEnvironmentId } = params;
  const registry = useContext(RegistryContext);
  const revision = captains.revision(target.environmentId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Split views keep the roster mounted while private decisions change in Activity.
  useEffect(() => () => registry.update(revision, (n) => n + 1), [registry, revision]);
  const [pages, setPages] = useState<number[]>([]);
  const page = useCaptainRead(captains.activity, {
    environmentId: target.environmentId,
    input: {
      homeEnvironmentId: originalHomeEnvironmentId ?? home.environmentId,
      homeThreadId: home.threadId,
      threadId: target.threadId,
      before: pages.at(-1),
    },
  });
  const items = page.data?.items.filter((item) => forPair(params, item));
  const next = page.data?.next;
  return (
    <>
      <Row
        title={params.name}
        detail={page.failed ? copy.failure : undefined}
        danger={page.failed}
      />
      <Row title={page.failed ? copy.retry : copy.refresh} onPress={page.refresh} />
      {pages.length > 0 ? (
        <Row title={copy.newer} onPress={() => setPages(pages.slice(0, -1))} />
      ) : null}
      {!items && !page.failed ? <Row title={copy.loading} /> : null}
      {items?.length === 0 ? <Row title={copy.empty} /> : null}
      {items?.map((item) => (
        <Row
          key={item.id}
          title={item.text}
          caption={[
            copy[item.kind],
            item.sender === "home" ? "Home" : params.name,
            new Date(item.time).toLocaleString(),
          ].join("  ")}
          danger={item.kind === "blocker"}
        />
      ))}
      {next != null ? <Row title={copy.older} onPress={() => setPages([...pages, next])} /> : null}
    </>
  );
}

type ReceiptProps = CaptainUI & {
  home: ScopedThreadRef;
  runId: RunId | null;
  messageId: MessageId;
  panel: (params: CaptainPanelTarget) => void;
  openThread: (target: ScopedThreadRef, title: string) => void;
};

export function CaptainReceipts(props: ReceiptProps) {
  const current = useCurrentHome(props.captains, props.home);
  if (!current?.receipts) return null;
  return props.runId === null ? (
    <ImportedReceipts {...props} generation={current.generation} />
  ) : (
    <MessageReceipts {...props} runId={props.runId} generation={current.generation} />
  );
}

function ImportedReceipts(props: ReceiptProps & { generation: number }) {
  const { captains, home, messageId, generation } = props;
  const importedMessageIds = useAtomValue(captains.importedBatches(JSON.stringify(home)), (index) =>
    index.get(messageId),
  );
  if (!importedMessageIds) return null;
  return (
    <ReceiptBatch
      {...props}
      queryKey={JSON.stringify({ home, ids: [], importedMessageIds, generation })}
      last={messageId === importedMessageIds.at(-1)}
    />
  );
}

function MessageReceipts(props: ReceiptProps & { generation: number; runId: RunId }) {
  const { captains, home, messageId, runId, generation } = props;
  const batch = useAtomValue(captains.batches(JSON.stringify(home)), (index) =>
    index.get(messageId),
  );
  if (!batch || !batch.ids.includes(runId)) return null;
  return (
    <ReceiptBatch
      {...props}
      queryKey={JSON.stringify({ home, ...batch, generation })}
      last={runId === batch.ids.at(-1)}
    />
  );
}

function ReceiptBatch(props: ReceiptProps & { queryKey: string; last: boolean }) {
  const { captains, Row, copy, runId } = props;
  const query = captains.deliveries(props.queryKey);
  const result = useAtomValue(query);
  const refresh = useAtomRefresh(query);
  if (result._tag === "Failure" && props.last)
    return <Row title={copy.retry} detail={copy.failure} danger onPress={refresh} />;
  if (result._tag !== "Success") return null;
  const delivered =
    runId === null
      ? (result.value.imported ?? []).filter((item) => item.messageId === props.messageId)
      : result.value.items.filter((item) => item.runId === runId);
  const items = new Map(
    delivered.map((item) => [
      JSON.stringify([
        "homeEnvironmentId" in item ? item.homeEnvironmentId : props.home.environmentId,
        item.environmentId,
        item.threadId,
        item.deliveryRunId,
      ]),
      item,
    ]),
  );
  return Array.from(items, ([key, item]) => (
    <Receipt
      key={key}
      {...props}
      target={{ environmentId: item.environmentId, threadId: item.threadId }}
      deliveryRunId={item.deliveryRunId}
      name={item.name}
      originalHomeEnvironmentId={"homeEnvironmentId" in item ? item.homeEnvironmentId : undefined}
    />
  ));
}

function Receipt({
  home,
  originalHomeEnvironmentId,
  target,
  name,
  deliveryRunId,
  captains,
  Row,
  copy,
  panel,
  openThread,
}: ReceiptProps & {
  originalHomeEnvironmentId?: EnvironmentId;
  target: ScopedThreadRef;
  name: string;
  deliveryRunId: RunId;
}) {
  const registry = useContext(RegistryContext);
  const access = useAtomValue(captains.access(target.environmentId));
  return (
    <Row
      title={copy.handed(name)}
      handoff={name}
      detail={access ? undefined : copy.unavailable}
      disabled={!access}
      onPress={() => {
        const current = registry.get(captains.access(home.environmentId));
        if (
          !current?.receipts ||
          current.home !== home.threadId ||
          !registry.get(captains.access(target.environmentId))
        )
          return;
        registry.set(deliveryRunAtom(scopedThreadKey(target)), deliveryRunId);
        openThread(target, name);
      }}
      activity={
        access?.activity
          ? () =>
              panel({
                home,
                ...(originalHomeEnvironmentId ? { originalHomeEnvironmentId } : {}),
                name,
                target,
                mode: "activity",
              })
          : undefined
      }
    />
  );
}
