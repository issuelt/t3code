import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useEffect } from "react";

// A receipt names a run. Only the destination timeline has its prompt's message id.
export const deliveryRunAtom = Atom.family((_key: string) =>
  Atom.make<RunId | null>(null).pipe(Atom.setIdleTTL(30_000)),
);

export function useDeliveryJump(
  threadKey: string,
  runs: readonly { id: RunId; userMessageId: MessageId }[] | undefined,
) {
  const registry = useContext(RegistryContext);
  const pending = deliveryRunAtom(threadKey);
  const runId = useAtomValue(pending);
  const prompt = runId
    ? runs?.find((candidate) => candidate.id === runId)?.userMessageId
    : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Wait for the target thread's projection before handing off to the message navigator.
  useEffect(() => {
    if (!prompt) return;
    registry.set(pending, null);
    requestThreadMessageJump(threadKey, prompt);
  }, [registry, pending, prompt, threadKey]);
}
