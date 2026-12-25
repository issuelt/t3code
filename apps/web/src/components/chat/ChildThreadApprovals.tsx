import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import { T, useGT, Var } from "gt-react";
import { childThreadApprovalsAtom } from "../../state/threads";
import { InlineButton } from "../ui/button";
import { PendingApprovalCard } from "./PendingApprovalCard";

export function ChildThreadApprovals({
  threadRef,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef | null;
  onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const approvals = useAtomValue(childThreadApprovalsAtom(threadRef));
  const gt = useGT();
  if (approvals.length === 0) return null;
  return (
    <div className="mb-2 flex max-h-80 flex-col gap-2 overflow-auto">
      {approvals.map((entry) => {
        const childLink = (
          <InlineButton
            onClick={() => onOpenThread(entry.thread.threadId, entry.thread.environmentId)}
          >
            {entry.title}
          </InlineButton>
        );
        return (
          <PendingApprovalCard
            key={JSON.stringify([
              entry.thread.environmentId,
              entry.thread.threadId,
              entry.approval.requestId,
            ])}
            thread={entry.thread}
            label={gt`Approval from ${{ title: entry.title }}`}
            heading={
              <T>
                Approval needed from <Var>{childLink}</Var>
              </T>
            }
            approval={entry.approval}
          />
        );
      })}
    </div>
  );
}
