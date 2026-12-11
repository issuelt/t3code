import type { HomeActivityInput, HomeActivityResult, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, T } from "gt-react";
import { HistoryIcon } from "lucide-react";
import { useState, useRef } from "react";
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

export function HomeActivity({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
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
    if (action.kind === "detail") {
      setDetail(data.items[0] ?? null);
      setError(!data.items.length);
    } else if (action.kind === "list" && action.before !== undefined) {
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
        if (open) void load({ kind: "list" });
        else {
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
          {page.items.map((item) => (
            <article key={item.id} className="space-y-1 border-b pb-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <strong>{labels[item.kind] ?? item.kind}</strong>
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
              {detail?.id === item.id ? (
                <p className="whitespace-pre-wrap break-words rounded-md bg-muted p-3 select-text">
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
          ) : !page.items.length ? (
            <p>
              <T>No activity yet.</T>
            </p>
          ) : null}
          {page.next !== null ? (
            <Button
              variant="outline"
              disabled={loading}
              onClick={() => void load({ kind: "list", before: page.next! })}
            >
              <T>Load more</T>
            </Button>
          ) : null}
        </DialogPanel>
        {page.items.length ? (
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
