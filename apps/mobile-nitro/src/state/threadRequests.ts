import {
  buildPendingUserInputAnswers,
  type PendingUserInputDraftAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  appendUnsentAnswers,
  declinePendingApprovals,
  displacedCustomAnswer,
  onThreadRequestsResolved,
  pruneResolvedUserInputDrafts,
  questionAnswerModel,
  questionAttachmentDraftKey,
  questionAttachmentDraftPrefix,
  resolvedQuestionDraftKeys,
  sendApprovalFeedback,
  seedUserInputDraftAnswers,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
  type ThreadUserInputQuestion,
  unsentCustomAnswers,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import type {
  ProviderApprovalDecision,
  UserInputAttachments,
} from "@t3tools/contracts/providerPolicy";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { queueComposerDraft } from "../features/thread/Composer.tsx";
import { m } from "../i18n/messages.ts";
import { showAlert } from "../ui/uikit.ts";
import {
  attachmentSendBlockReason,
  clearDraftAttachments,
  draftAttachmentKeys,
  draftAttachmentsAtom,
  draftImportsPending,
  draftImportsPendingAtom,
  moveDraftAttachments,
  readDraftAttachments,
  uploadAttachmentsForSend,
  uploadStatusesAtom,
} from "./composerAttachments.ts";
import { readComposerDraft, waitForComposerDraftsLoaded } from "./composerDrafts.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  composerSettingsAtom,
  environmentThreadDetails,
  reconcileAnswerModel,
  threadEnvironment,
} from "./threads.ts";

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/** Edited answers per request; suggested answers show until the user changes them. */
export const userInputDraftsAtom = Atom.make<
  Record<string, Record<string, PendingUserInputDraftAnswer>>
>({}).pipe(Atom.keepAlive);

/** The request a response is in flight for, so its buttons disable until the server answers. */
export const respondingRequestsAtom = Atom.make<Readonly<Record<string, true>>>({}).pipe(
  Atom.keepAlive,
);

const composerKey = (ref: ThreadRef) => `${ref.environmentId}:${ref.threadId}`;

/** The draft that holds the files attached to one question's answer. */
export const questionDraftKey = (
  ref: ThreadRef,
  request: ThreadPendingUserInput,
  question: ThreadUserInputQuestion,
) => questionAttachmentDraftKey(ref.environmentId, ref.threadId, request.requestId, question.id);

// Another device, an interrupt or the turn ending can resolve a request; its drafts go with it.
// Stop, expiry or dismissal sent nothing, so typed answers and files move to the thread's
// composer first.
onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds, unansweredRequestIds }) => {
  const drafts = appAtomRegistry.get(userInputDraftsAtom);
  const unsentAnswers = unsentCustomAnswers(drafts, environmentId, threadId, unansweredRequestIds);
  if (unsentAnswers.length > 0) {
    void waitForComposerDraftsLoaded().then(() => {
      const text = readComposerDraft(composerKey({ environmentId, threadId })).text;
      queueComposerDraft(
        { environmentId, threadId },
        appendUnsentAnswers(text, unsentAnswers),
        "append",
      );
    });
  }
  const pruned = pruneResolvedUserInputDrafts(drafts, environmentId, threadId, pendingRequestIds);
  if (pruned !== drafts) appAtomRegistry.set(userInputDraftsAtom, pruned);

  const prefix = questionAttachmentDraftPrefix(environmentId, threadId);
  const resolved = resolvedQuestionDraftKeys(draftAttachmentKeys(), prefix, pendingRequestIds);
  const answered = new Set(resolvedQuestionDraftKeys(resolved, prefix, unansweredRequestIds));
  for (const key of resolved) {
    if (answered.has(key)) clearDraftAttachments(key, environmentId);
    else moveDraftAttachments(key, composerKey({ environmentId, threadId }), environmentId);
  }
});

/** The question drafts the card shows: edits over the provider's suggested answers. */
export function userInputDrafts(
  drafts: Record<string, Record<string, PendingUserInputDraftAnswer>>,
  ref: ThreadRef,
  request: ThreadPendingUserInput,
): Record<string, PendingUserInputDraftAnswer> {
  return seedUserInputDraftAnswers(
    request.questions,
    drafts[userInputDraftKey(ref.environmentId, ref.threadId, request.requestId)] ?? {},
  );
}

/** The answers Submit sends, or null while one is missing or its files are not ready. */
export const userInputAnswersAtom = (ref: ThreadRef, request: ThreadPendingUserInput) =>
  Atom.make((get) => {
    const drafts = userInputDrafts(get(userInputDraftsAtom), ref, request);
    return buildPendingUserInputAnswers(
      request.questions,
      Object.fromEntries(
        request.questions.map((question) => {
          const key = questionDraftKey(ref, request, question);
          const attachments = get(draftAttachmentsAtom(key));
          return [
            question.id,
            {
              ...drafts[question.id],
              attachmentCount: attachments.length,
              attachmentsBlocked:
                get(draftImportsPendingAtom(key)) ||
                attachmentSendBlockReason(
                  ref.environmentId,
                  attachments,
                  get(uploadStatusesAtom),
                ) !== null,
            },
          ];
        }),
      ),
    );
  });

/** The files on the request's other questions, which share one message's attachment limit. */
export function otherQuestionAttachments(
  ref: ThreadRef,
  request: ThreadPendingUserInput,
  question: ThreadUserInputQuestion,
) {
  return request.questions.flatMap((other) =>
    other.id === question.id ? [] : readDraftAttachments(questionDraftKey(ref, request, other)),
  );
}

/**
 * An option replaces the custom answer, which can be files alone. Sent with the option they would
 * be a second answer, so they move to the thread's composer. False while they cannot.
 */
function releaseQuestionAttachments(
  ref: ThreadRef,
  request: ThreadPendingUserInput,
  question: ThreadUserInputQuestion,
): boolean {
  if (question.allowCustomAnswer === false) return true;
  const key = questionDraftKey(ref, request, question);
  if (draftImportsPending(key)) {
    void showAlert(m(msg("Attachments are not ready")), "");
    return false;
  }
  const { length } = readDraftAttachments(key);
  if (length === 0) return true;
  const target = composerKey(ref);
  if (readDraftAttachments(target).length + length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
    void showAlert(m(msg("Too many attachments")), "");
    return false;
  }
  moveDraftAttachments(key, target, ref.environmentId);
  return true;
}

function updateDraft(
  ref: ThreadRef,
  request: ThreadPendingUserInput,
  question: ThreadUserInputQuestion,
  change: (draft: PendingUserInputDraftAnswer | undefined) => PendingUserInputDraftAnswer,
) {
  const all = appAtomRegistry.get(userInputDraftsAtom);
  const key = userInputDraftKey(ref.environmentId, ref.threadId, request.requestId);
  const seeded = userInputDrafts(all, ref, request)[question.id];
  appAtomRegistry.set(userInputDraftsAtom, {
    ...all,
    [key]: { ...all[key], [question.id]: change(seeded) },
  });
}

export function selectUserInputOption(
  ref: ThreadRef,
  request: ThreadPendingUserInput,
  question: ThreadUserInputQuestion,
  value: string,
) {
  if (!releaseQuestionAttachments(ref, request, question)) return;
  let displaced = "";
  updateDraft(ref, request, question, (draft) => {
    const next = togglePendingUserInputOptionSelection(question, draft, value);
    displaced = displacedCustomAnswer(draft, next);
    return next;
  });
  // The typed text is the user's own words: keep it in the thread's composer, not nowhere.
  if (displaced) {
    void waitForComposerDraftsLoaded().then(() => {
      const text = readComposerDraft(composerKey(ref)).text;
      queueComposerDraft(ref, appendUnsentAnswers(text, [displaced]), "append");
    });
  }
}

export function setUserInputCustomAnswer(
  ref: ThreadRef,
  request: ThreadPendingUserInput,
  question: ThreadUserInputQuestion,
  text: string,
) {
  updateDraft(ref, request, question, (draft) =>
    setPendingUserInputCustomAnswer(question, draft, text),
  );
}

async function whileResponding<A>(requestId: RuntimeRequestId, run: () => Promise<A>) {
  const current = appAtomRegistry.get(respondingRequestsAtom);
  if (current[requestId]) return undefined;
  appAtomRegistry.set(respondingRequestsAtom, { ...current, [requestId]: true });
  try {
    return await run();
  } finally {
    const { [requestId]: _done, ...rest } = appAtomRegistry.get(respondingRequestsAtom);
    appAtomRegistry.set(respondingRequestsAtom, rest);
  }
}

export function respondToApproval(
  ref: ThreadRef,
  requestId: RuntimeRequestId,
  decision: ProviderApprovalDecision,
  feedback?: string,
) {
  const approval = appAtomRegistry
    .get(environmentThreadDetails.pendingRequestsAtom(ref))
    ?.approvals.find((entry) => entry.requestId === requestId);
  if (approval?.responseCapability !== "live") return Promise.resolve(undefined);
  return whileResponding(requestId, () =>
    runAtomCommand(appAtomRegistry, threadEnvironment.respondToApproval, {
      environmentId: ref.environmentId,
      input: {
        threadId: ref.threadId,
        requestId,
        decision,
        ...(feedback === undefined ? {} : { feedback }),
      },
    }),
  );
}

/**
 * apps/mobile's send while approvals wait: the text is the first approval's decline feedback
 * when it takes feedback (resolves "responded"), else every approval is declined first and the
 * message steers the agent (resolves whether it may send).
 */
export async function declineForSend(
  ref: ThreadRef,
  approvals: ReadonlyArray<ThreadPendingApproval>,
  text: string,
): Promise<"responded" | boolean> {
  const respond = (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    feedback?: string,
  ) => respondToApproval(ref, requestId, decision, feedback);
  const first = approvals[0];
  if (first?.supportsFeedback) {
    return (await sendApprovalFeedback(first, text, respond)) ? "responded" : false;
  }
  return declinePendingApprovals(approvals, respond);
}

export function submitUserInput(ref: ThreadRef, request: ThreadPendingUserInput) {
  const answers = appAtomRegistry.get(userInputAnswersAtom(ref, request));
  if (answers === null || request.responseCapability === "not_resumable") {
    return Promise.resolve(undefined);
  }
  const thread = appAtomRegistry.get(environmentThreadDetails.threadAtom(ref));
  const pick = appAtomRegistry.get(composerSettingsAtom(ref)).modelSelection;
  const selection = questionAnswerModel(request, thread?.projection.thread.modelSelection, pick);
  return whileResponding(request.requestId, async () => {
    const attached = request.questions.flatMap((question) => {
      const key = questionDraftKey(ref, request, question);
      return readDraftAttachments(key).map((attachment) => ({ key, question, attachment }));
    });
    const uploaded = await uploadAttachmentsForSend(
      ref.environmentId,
      attached.map(({ attachment }) => attachment),
    );
    if (uploaded._tag === "Failed") {
      void showAlert(m(msg("Attachments are not ready")), uploaded.message);
      return undefined;
    }
    // The question can close during the upload; its files have then left for the composer.
    const pending = appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(ref));
    if (pending?.userInputs.some(({ requestId }) => requestId === request.requestId) === false) {
      return undefined;
    }
    const attachmentsByQuestionId: Record<string, UserInputAttachments[string]> = {};
    for (const [index, { question }] of attached.entries()) {
      attachmentsByQuestionId[question.id] = [
        ...(attachmentsByQuestionId[question.id] ?? []),
        uploaded.references[index]!,
      ];
    }
    const result = await runAtomCommand(appAtomRegistry, threadEnvironment.respondToUserInput, {
      environmentId: ref.environmentId,
      input: {
        threadId: ref.threadId,
        requestId: request.requestId,
        answers,
        ...selection,
        ...(attached.length > 0 ? { attachmentsByQuestionId } : {}),
      },
    });
    if (result._tag === "Success") {
      for (const { key } of attached) clearDraftAttachments(key, ref.environmentId);
    }
    if (result._tag === "Success" && selection.modelSelection) {
      reconcileAnswerModel(ref, selection.modelSelection, result.value.sequence);
    }
    return result;
  });
}

export function dismissUserInput(ref: ThreadRef, request: ThreadPendingUserInput) {
  return whileResponding(request.requestId, () =>
    runAtomCommand(appAtomRegistry, threadEnvironment.dismissUserInput, {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, requestId: request.requestId },
    }),
  );
}
