import { createContext, use, useEffect, useState, type ReactNode } from "react";
import { useAtomValue } from "@effect/atom-react";
import { homeSelectionAtom } from "~/state/homeSelection";
import { useNavigate } from "@tanstack/react-router";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { buildThreadRouteParams } from "~/threadRoutes";
import { rememberTimelinePosition } from "../chat/timelineScrollAnchoring";
import { Button } from "../ui/button";
import { ArrowUpRightIcon, SendIcon } from "lucide-react";
import { T, Var, useGT } from "gt-react";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { CaptainReceipt, ImportedCaptainReceipt } from "@t3tools/contracts/captainRouting";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { useEnvironmentQuery } from "~/state/query";
import { captainReceipts } from "~/state/captains";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { Dialog, DialogHeader, DialogTitle, DialogPopup, DialogPanel } from "../ui/dialog";
import { CaptainActivity } from "./CaptainActivity";

type ReceiptBatch = { runIds: RunId[]; importedMessageIds: MessageId[] };
const Context = createContext<{
  home: ScopedThreadRef;
  batches: Map<MessageId, ReceiptBatch>;
  latest: RunId | null;
  running: boolean;
} | null>(null);

export function Handoffs({
  home,
  rows,
  latest,
  running,
  children,
}: {
  home: ScopedThreadRef | null;
  rows: readonly OrchestrationV2ProjectedTurnItem[] | undefined;
  latest: RunId | null;
  running: boolean;
  children: ReactNode;
}) {
  const selected = useAtomValue(
    homeSelectionAtom,
    (s) => !!home && !!s.home && scopedThreadKey(s.home) === scopedThreadKey(home),
  );
  const id = selected && home && rows ? home.environmentId : null;
  const server = useEnvironment(id);
  const read = useEnvironmentScope(id, AuthOrchestrationReadScope);
  if (
    !selected ||
    !home ||
    !rows ||
    !read ||
    !server?.serverConfig?.environment.capabilities.captainReceipts ||
    server.serverConfig.settings.home?.threadId !== home.threadId ||
    server.connection.phase !== "connected"
  )
    return <Context value={null}>{children}</Context>;
  const batches = receiptBatches(home.threadId, rows);
  return <Context value={{ home, batches, latest, running }}>{children}</Context>;
}

function receiptBatches(
  homeThreadId: ScopedThreadRef["threadId"],
  rows: readonly OrchestrationV2ProjectedTurnItem[],
) {
  const batches = new Map<MessageId, ReceiptBatch>();
  const seen = new Set<RunId>();
  let batch: ReceiptBatch = { runIds: [], importedMessageIds: [] };
  for (const { item } of rows) {
    if (
      item.type !== "user_message" ||
      item.threadId !== homeThreadId ||
      item.createdBy !== "user" ||
      item.status !== "completed" ||
      item.inputIntent === "steer" ||
      item.inputIntent === "promoted_queued_to_steer"
    )
      continue;
    const { runId, messageId } = item;
    if (runId && seen.has(runId)) continue;
    if (batch.runIds.length + batch.importedMessageIds.length === 100)
      batch = { runIds: [], importedMessageIds: [] };
    if (runId) {
      seen.add(runId);
      batch.runIds.push(runId);
    } else batch.importedMessageIds.push(messageId);
    batches.set(messageId, batch);
  }
  return batches;
}

function Receipt({
  home,
  item,
}: {
  home: ScopedThreadRef;
  item: CaptainReceipt | ImportedCaptainReceipt;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const remote = useEnvironment(item.environmentId);
  const read = useEnvironmentScope(item.environmentId, AuthOrchestrationReadScope);
  const available =
    read &&
    remote?.connection.phase === "connected" &&
    remote.serverConfig?.environment.capabilities.captainHome;
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        disabled={!available}
        aria-haspopup="dialog"
        className="mt-1 flex min-h-11 w-fit max-w-full items-center gap-2 rounded-sm text-start text-xs text-muted-foreground enabled:hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:mt-3 sm:min-h-6 pointer-coarse:min-h-11"
        onClick={() => setOpen(true)}
      >
        <SendIcon className="size-3.5 shrink-0" />
        <span className="min-w-0 wrap-anywhere">
          <T>
            Sent a message to <Var>{item.name}</Var>
          </T>
        </span>
        {!available && <span className="wrap-anywhere">{gt`Unavailable`}</span>}
      </button>
      {available && open && (
        <Dialog open onOpenChange={setOpen}>
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>
                <span className="block pe-8" dir="auto">
                  {item.name}
                </span>
              </DialogTitle>
              <Button
                size="sm-touch"
                variant="ghost"
                onClick={() => {
                  const target = { environmentId: item.environmentId, threadId: item.threadId };
                  rememberTimelinePosition(
                    scopedThreadKey(target),
                    {
                      rowId: "",
                      runId: item.deliveryRunId,
                      scrollOffset: 0,
                      offsetWithinRow: 0,
                      atEnd: false,
                    },
                    false,
                  );
                  setOpen(false);
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(target),
                  });
                }}
              >
                <T>Open thread</T>
                <ArrowUpRightIcon />
              </Button>
            </DialogHeader>
            <DialogPanel>
              <CaptainActivity
                captain={item}
                home={
                  "homeEnvironmentId" in item
                    ? { environmentId: item.homeEnvironmentId, threadId: home.threadId }
                    : home
                }
              />
            </DialogPanel>
          </DialogPopup>
        </Dialog>
      )}
    </>
  );
}

export function HandoffRow({ runId, messageId }: { runId: RunId | null; messageId: MessageId }) {
  const view = useOwnerWindow();
  const context = use(Context);
  const batch = context?.batches.get(messageId);
  const query = useEnvironmentQuery(
    batch && context
      ? captainReceipts({
          environmentId: context.home.environmentId,
          input: { homeThreadId: context.home.threadId, ...batch },
        })
      : null,
  );
  const live = !!batch && !!runId && context?.latest === runId && context.running;
  const refresh = query.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Receipts deliberately have no public thread events. Refresh only the visible running Home turn and once when it ends.
  useEffect(() => {
    if (!live) return;
    const check = () => {
      if (!view.document.hidden) refresh();
    };
    const timer = view.setInterval(check, 3000);
    view.document.addEventListener("visibilitychange", check);
    return () => {
      view.clearInterval(timer);
      view.document.removeEventListener("visibilitychange", check);
      refresh();
    };
  }, [live, refresh, view]);
  if (!context || !batch || !query.isSuccess) return null;
  const items = runId
    ? query.data?.items.filter((i) => i.runId === runId)
    : query.data?.imported?.filter((i) => i.messageId === messageId);
  const deliveries = new Map(
    items?.map((i) => [JSON.stringify([i.environmentId, i.threadId, i.deliveryRunId]), i]),
  );
  return Array.from(deliveries, ([key, item]) => (
    <Receipt key={key} item={item} home={context.home} />
  ));
}
