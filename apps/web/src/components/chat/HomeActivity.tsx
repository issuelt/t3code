import { useAtomValue } from "@effect/atom-react";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { HomeActivityInput, HomeActivityResult } from "@t3tools/contracts/home";
import type { WorkflowRun } from "@t3tools/contracts/workflow";
import { useGT, T } from "gt-react";
import { HistoryIcon } from "lucide-react";
import { lazy, Suspense, useState, useRef } from "react";
import { homeSelectionAtom } from "../../state/homeSelection";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { homeEnvironment } from "../../state/home";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogTrigger,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";
import { MarkdownThreadLink } from "./MarkdownThreadLink";

const WorkflowQuestionCard = lazy(async () => ({
  default: (await import("../workflows/WorkflowRunFeed")).WorkflowQuestionCard,
}));

export function HomeActivity({ threadRef }: { threadRef: ScopedThreadRef }) {
  const { environmentId, threadId } = threadRef;
  const same = (ref: ScopedThreadRef) =>
    ref.environmentId === environmentId && ref.threadId === threadId;
  const selection = useAtomValue(homeSelectionAtom);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const enable = useAtomCommand(homeEnvironment.enable, { reportFailure: false });
  if (selection.home && same(selection.home)) return <OwnerActivity threadRef={threadRef} />;
  if (!selection.claims.some(same)) return null;
  const claim = async () => {
    if (busy || !appAtomRegistry.get(homeSelectionAtom).claims.some(same)) return;
    setBusy(true);
    const result = await enable({ environmentId, input: { claimThreadId: threadId } });
    setBusy(false);
    setError(result._tag === "Failure");
    if (result._tag === "Success") setConfirm(false);
  };
  return (
    <>
      <Button size="sm-touch" variant="outline" onClick={() => setConfirm(true)}>
        <T>Use this Home</T>
      </Button>
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>Use this Home?</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Use this conversation and its Technical CoS on your connected devices. Other
                conversations stay separate.
              </T>
            </DialogDescription>
          </DialogHeader>
          {error && (
            <DialogPanel>
              <p role="alert">
                <T>Could not turn on Home</T>
              </p>
            </DialogPanel>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirm(false)}>
              <T>Cancel</T>
            </Button>
            <Button disabled={busy} onClick={() => void claim()}>
              <T>Confirm</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

function OwnerActivity({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const hosts = useEnvironmentIdentities();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"catchUp" | "list">("catchUp");
  const command = useAtomCommand(homeEnvironment.activity, { reportFailure: false });
  const [page, setPage] = useState<HomeActivityResult>({ items: [], next: null });
  const [detail, setDetail] = useState<HomeActivityResult["items"][number] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const generation = useRef(0);
  async function load(action: HomeActivityInput["action"]) {
    const current = ++generation.current;
    setError(false);
    setLoading(true);
    setConfirm(false);
    setDetail(null);
    const result = await command({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, action },
    });
    if (current !== generation.current) return;
    setLoading(false);
    if (result._tag === "Failure") {
      setError(true);
      return;
    }
    const data = result.value;
    if (action.kind === "review") {
      setPage((prev) => ({ ...prev, items: prev.items.filter((item) => item.id !== action.id) }));
    } else if (action.kind === "detail") {
      setDetail(data.items[0] ?? null);
      setError(!data.items.length);
    } else if (
      (action.kind === "list" || action.kind === "catchUp") &&
      action.before !== undefined
    ) {
      setPage((prev) => ({ ...data, items: [...prev.items, ...data.items] }));
    } else setPage(data);
  }
  const labels: Record<string, string> = {
    send: gt`Agent message`,
    completed: gt`Completed`,
    failed: gt`Failed`,
    approval: gt`Approval`,
    question: gt`Question`,
    blocker: gt`Blocked`,
    decision: gt`Decision`,
    result: gt`Result`,
  };
  const statuses = { saved: gt`Saved only`, pending: gt`Pending`, sent: gt`Sent to Home` };
  return (
    <Dialog
      onOpenChange={(open) => {
        setOpen(open);
        if (open) {
          setMode("catchUp");
          void load({ kind: "catchUp" });
        } else {
          generation.current++;
          setPage({ items: [], next: null });
          setDetail(null);
          setConfirm(false);
        }
      }}
    >
      <DialogTrigger render={<Button size="compact" variant="ghost" />}>
        <HistoryIcon aria-hidden />
        <T>Activity</T>
      </DialogTrigger>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Home activity</T>
          </DialogTitle>
          <DialogDescription>
            <T>Kept for 30 days. Reading activity does not send it to Home.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="mb-3 flex flex-wrap gap-1">
            {(["catchUp", "list"] as const).map((kind) => (
              <Button
                key={kind}
                size="compact"
                variant={mode === kind ? "secondary" : "ghost"}
                aria-pressed={mode === kind}
                onClick={() => {
                  setMode(kind);
                  setPage({ items: [], next: null });
                  void load({ kind });
                }}
              >
                {kind === "catchUp" ? <T>Catch up</T> : <T>All activity</T>}
              </Button>
            ))}
          </div>
          {open && mode === "catchUp" ? (
            <WorkflowCatchUp empty={!loading && !error && !page.items.length} />
          ) : null}
          {page.items.map((item) => (
            <article key={item.id} className="space-y-1 border-b py-3 text-sm wrap-anywhere">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <strong>
                  {labels[item.kind] ?? item.kind} ·{" "}
                  {hosts.find(
                    (host) =>
                      host.environmentId === (item.environmentId ?? threadRef.environmentId),
                  )?.label ??
                    item.environmentId ??
                    threadRef.environmentId}
                </strong>
                <span className="text-xs text-muted-foreground">{statuses[item.status]}</span>
              </div>
              {item.threadId ? (
                <MarkdownThreadLink
                  environmentId={threadRef.environmentId}
                  threadRef={threadRef}
                  link={{ environmentId: item.environmentId, threadId: item.threadId }}
                  label={item.title ?? item.threadId}
                />
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <time className="text-xs text-muted-foreground" dateTime={item.time}>
                  {new Date(item.time).toLocaleString()}
                </time>
                {mode === "catchUp" && item.kind !== "approval" && item.kind !== "question" ? (
                  <Button
                    size="compact"
                    variant="ghost"
                    disabled={loading}
                    onClick={() => void load({ kind: "review", id: item.id })}
                  >
                    <T>Mark reviewed</T>
                  </Button>
                ) : null}
                <Button
                  size="compact"
                  variant="ghost"
                  disabled={loading}
                  aria-expanded={detail?.id === item.id}
                  onClick={() =>
                    detail?.id === item.id
                      ? setDetail(null)
                      : void load({ kind: "detail", id: item.id })
                  }
                >
                  <T>Details</T>
                </Button>
              </div>
              {detail?.id === item.id && item.kind === "approval" ? (
                <div className="min-w-0 rounded-md bg-muted p-3">
                  <p className="whitespace-pre-wrap wrap-anywhere select-text">
                    {detail.text && detail.text !== detail.evidence
                      ? detail.text
                      : (item.title ?? labels.approval)}
                  </p>
                  {detail.evidence ? (
                    <details className="mt-2 text-xs text-muted-foreground">
                      <summary className="cursor-pointer">
                        <T>Technical details</T>
                      </summary>
                      <code className="mt-2 block wrap-anywhere select-text">
                        {detail.evidence}
                      </code>
                    </details>
                  ) : null}
                </div>
              ) : detail?.id === item.id ? (
                <p className="whitespace-pre-wrap break-words rounded-md bg-muted p-3 select-text">
                  {detail.evidence && detail.evidence !== detail.text ? (
                    <code className="block text-xs">{detail.evidence}</code>
                  ) : null}
                  {detail.text ?? item.title ?? item.threadId}
                </p>
              ) : null}
            </article>
          ))}
          {loading ? (
            <p role="status">
              <T>Loading...</T>
            </p>
          ) : error ? (
            <p role="alert">
              <T>Could not load activity.</T>
            </p>
          ) : !page.items.length && mode === "list" ? (
            <p>
              <T>No activity yet.</T>
            </p>
          ) : null}
          {page.next !== null ? (
            <Button
              variant="outline"
              disabled={loading}
              onClick={() => void load({ kind: mode, before: page.next! })}
            >
              <T>Load more</T>
            </Button>
          ) : null}
        </DialogPanel>
        {mode === "list" && page.items.length ? (
          <DialogFooter>
            {confirm ? (
              <>
                <Button variant="outline" onClick={() => setConfirm(false)}>
                  <T>Cancel</T>
                </Button>
                <Button variant="destructive" onClick={() => void load({ kind: "clear" })}>
                  <T>Delete all activity</T>
                </Button>
              </>
            ) : (
              <Button variant="ghost" disabled={loading} onClick={() => setConfirm(true)}>
                <T>Clear activity</T>
              </Button>
            )}
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function WorkflowCatchUp({ empty }: { empty: boolean }) {
  const ids = useConnectedEnvironmentIds();
  const hosts = useEnvironmentIdentities();
  const snapshots = useAtomValue(serverEnvironment.workflowsLiveAcross(JSON.stringify(ids)));
  if (
    empty &&
    snapshots.every(
      ({ result }) =>
        result._tag === "Success" &&
        !result.value.questions.length &&
        !result.value.runs.some((run) => run.status === "paused") &&
        !result.value.unlisted?.runs &&
        !result.value.unlisted?.questions,
    )
  )
    return (
      <p role="status">
        <T>No activity yet.</T>
      </p>
    );
  return snapshots.map(({ environmentId, result }) => {
    const label =
      hosts.find((host) => host.environmentId === environmentId)?.label ?? environmentId;
    if (result._tag !== "Success")
      return (
        <p key={environmentId} role="status">
          {label} ·{" "}
          {result._tag === "Failure" ? <T>Could not load activity.</T> : <T>Loading...</T>}
        </p>
      );
    const { runs, questions, unlisted } = result.value;
    return (
      <section key={environmentId} aria-label={label} className="space-y-2 text-sm wrap-anywhere">
        {questions.map((question) => (
          <article key={JSON.stringify([question.runId, question.name, question.askedAt])}>
            <strong>
              {label} · {question.name}
            </strong>
            <Suspense fallback={<T>Loading...</T>}>
              <WorkflowQuestionCard environmentId={environmentId} question={question} />
            </Suspense>
          </article>
        ))}
        {runs
          .filter((run) => run.status === "paused")
          .map((run) => (
            <FailedRun
              key={JSON.stringify([run.runId, run.pauses, run.updatedAt])}
              run={run}
              environmentId={environmentId}
              label={label}
            />
          ))}
        {unlisted && (unlisted.questions > 0 || unlisted.runs > 0) ? (
          <p>
            {label} · <T>More items in Workflows</T>
          </p>
        ) : null}
      </section>
    );
  });
}

function FailedRun({
  environmentId,
  run,
  label,
}: {
  environmentId: EnvironmentId;
  run: WorkflowRun;
  label: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const canRetry = useAtomValue(serverEnvironment.retryWorkflowStep.permissionAtom(environmentId));
  const retry = useAtomCommand(serverEnvironment.retryWorkflowStep, { reportFailure: false });
  const detail = useEnvironmentQuery(
    expanded ? serverEnvironment.workflowRun({ environmentId, input: { runId: run.runId } }) : null,
  );
  const data = detail.data;
  const current =
    data?.run.status === "paused" &&
    data.run.updatedAt === run.updatedAt &&
    data.run.pauses === run.pauses;
  return (
    <article className="space-y-2 border-b py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>
          {run.title} · {label}
        </strong>
        <Button
          size="compact"
          variant="ghost"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <T>Details</T>
        </Button>
      </div>
      <p>{run.detail}</p>
      {expanded ? (
        <>
          <code className="select-text">
            {run.workflow} · {run.runId}
          </code>
          {current ? (
            data.steps.map((step) => (
              <div key={step.name}>
                <p>
                  {step.status === "completed" ? (
                    <T>Completed</T>
                  ) : step.status === "failed" ? (
                    <T>Failed</T>
                  ) : (
                    <T>Pending</T>
                  )}{" "}
                  · {step.name} · ×{step.attempts}
                </p>
                {step.detail ? (
                  <p className="whitespace-pre-wrap select-text">{step.detail}</p>
                ) : null}
                {step.canRetry && canRetry ? (
                  <Button
                    size="compact"
                    disabled={busy || detail.isPending}
                    onClick={async () => {
                      setBusy(true);
                      const result = await retry({
                        environmentId,
                        input: {
                          runId: run.runId,
                          name: step.name,
                          attempts: step.attempts,
                          pauses: run.pauses,
                          updatedAt: run.updatedAt,
                        },
                      });
                      setFailed(result._tag === "Failure");
                      setBusy(false);
                      detail.refresh();
                    }}
                  >
                    <T>Retry failed step</T>
                  </Button>
                ) : null}
              </div>
            ))
          ) : detail.isPending ? (
            <T>Loading...</T>
          ) : (
            <T>Could not load activity.</T>
          )}
          {failed ? (
            <p role="alert">
              <T>Could not retry this step.</T>
            </p>
          ) : null}
        </>
      ) : null}
    </article>
  );
}
