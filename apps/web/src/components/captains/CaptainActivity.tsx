import { useState } from "react";
import { T, useGT } from "gt-react";
import { RefreshCwIcon, LockKeyholeIcon } from "lucide-react";
import type { Captain, CaptainActivityItem } from "@t3tools/contracts/home";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useClientSettings } from "~/hooks/useSettings";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { captainActivity } from "~/state/captains";
import { useEnvironmentQuery } from "~/state/query";
import { privateMessages } from "./captain.logic";
import { Button } from "../ui/button";

export function CaptainActivity({
  captain,
  home,
}: {
  captain: Pick<Captain, "threadId" | "environmentId" | "name">;
  home: ScopedThreadRef;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const [earlier, setEarlier] = useState<readonly CaptainActivityItem[]>([]);
  const [before, setBefore] = useState<number>();
  const [decisions, setDecisions] = useState(false);
  const { environmentId, threadId } = captain;
  const query = useEnvironmentQuery(
    captainActivity({
      environmentId,
      input: {
        threadId,
        homeThreadId: home.threadId,
        homeEnvironmentId: home.environmentId,
        ...(before === undefined ? {} : { before }),
      },
    }),
  );
  const items = [...earlier, ...(query.data?.items ?? [])];
  const messages = privateMessages(captain, home, items);
  const visible = decisions
    ? messages.filter((i) => i.kind === "decision" || i.kind === "blocker")
    : messages;
  const kinds = {
    private: gt`Private`,
    decision: gt`Decision`,
    blocker: gt`Blocker`,
    result: gt`Result`,
  };
  const next = query.data?.next;
  return (
    <div className="grid min-w-0 grid-cols-1 gap-3">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <LockKeyholeIcon className="size-3.5" />
        <span className="min-w-16 flex-1">{gt`Private with Home`}</span>
        <Button
          size="sm-touch"
          aria-pressed={decisions}
          variant={decisions ? "secondary" : "ghost"}
          onClick={() => setDecisions(!decisions)}
        >
          <T>Decisions</T>
        </Button>
        <Button
          size="icon"
          variant="ghost"
          aria-label={gt`Refresh`}
          disabled={query.isPending}
          onClick={() => {
            if (before === undefined) query.refresh();
            setEarlier([]);
            setBefore(undefined);
          }}
        >
          <RefreshCwIcon />
        </Button>
      </div>
      {query.error && <p role="alert">{query.error}</p>}
      {visible.map((item) => {
        return (
          <article
            key={item.id}
            className="min-w-0 border-t border-border pt-3 text-sm wrap-anywhere"
          >
            <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
              <strong className="font-medium">
                {item.sender === "home" ? gt`Home` : captain.name}
              </strong>
              {item.kind !== "private" && <span className="text-warning">{kinds[item.kind]}</span>}
              <time className="ms-auto text-muted-foreground" dateTime={item.time}>
                {formatDateTimeTimestamp(item.time, timestampFormat)}
              </time>
            </div>
            <p className="mt-1 text-sm leading-relaxed whitespace-pre-wrap select-text">
              {item.text}
            </p>
          </article>
        );
      })}
      {query.isPending ? (
        <p>
          <T>Loading…</T>
        </p>
      ) : !query.error && !visible.length ? (
        <p className="text-sm text-muted-foreground">
          {decisions ? gt`No decisions in these messages.` : gt`No private messages yet.`}
        </p>
      ) : null}
      {next != null && (
        <Button
          size="sm-touch"
          variant="ghost"
          disabled={query.isPending}
          onClick={() => {
            setEarlier(items);
            setBefore(next);
          }}
        >
          <T>Load older messages</T>
        </Button>
      )}
    </div>
  );
}
