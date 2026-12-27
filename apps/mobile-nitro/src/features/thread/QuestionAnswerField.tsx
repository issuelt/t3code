import { useAtomValue } from "@effect/atom-react";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";
import { useLayoutEffect, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import {
  addPastedImages,
  addPastedTextAttachment,
  pickDraftAttachments,
  previewDraftAttachments,
  removeDraftAttachment,
  trackDraftImport,
  useDraftAttachments,
} from "../../state/composerAttachments.ts";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { serverEnvironment } from "../../state/server.ts";
import {
  otherQuestionAttachments,
  questionDraftKey,
  setUserInputCustomAnswer,
  submitUserInput,
} from "../../state/threadRequests.ts";
import { ComposerEditor, type ComposerEditorHandle } from "../../ui/ComposerEditor.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { AttachButton, AttachmentStrip } from "./AttachmentStrip.tsx";

const FONT_SIZE = 16;
const LINE_HEIGHT = 23;
const TEXT_INSET = 12;
const MIN_HEIGHT = 48;
const MAX_HEIGHT = 140;

/** apps/mobile's QuestionAttachments: a written answer to one question, with its files above it. */
export function QuestionAnswerField(props: {
  readonly threadRef: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
  readonly question: ThreadPendingUserInput["questions"][number];
  readonly answer: string;
  readonly disabled: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { uiFonts } = useAppearanceTypography();
  const { threadRef, request, question, answer, disabled } = props;
  const { environmentId } = threadRef;
  const key = questionDraftKey(threadRef, request, question);
  const attachments = useDraftAttachments(key);
  const canAttach = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config !== null,
  );
  const supportsFiles = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.fileAttachments !== undefined,
  );
  const editor = useRef<ComposerEditorHandle | null>(null);
  const [contentHeight, setContentHeight] = useState(LINE_HEIGHT);
  // The native editor owns its text; the only outside write is an option that clears the answer.
  // Its own text can already hold a letter this answer lacks, so compare what it last reported.
  const reportedText = useRef(answer);
  useLayoutEffect(() => {
    if (answer !== "" || reportedText.current === "") return;
    reportedText.current = "";
    editor.current?.setDocument({ text: "", selectionStart: 0, selectionEnd: 0 }, []);
  }, [answer]);
  // iOS reports a pasted document before it is readable; Submit waits like it does for a pick.
  const pasteLoaded = useRef<(() => void) | null>(null);
  const setPasteLoading = (loading: boolean) => {
    if (!loading) {
      pasteLoaded.current?.();
      pasteLoaded.current = null;
    } else if (pasteLoaded.current === null) {
      void trackDraftImport(
        key,
        () =>
          new Promise<void>((resolve) => {
            pasteLoaded.current = resolve;
          }),
      );
    }
  };
  // Only a paste over the input limit arrives here; like the composer's, it becomes a file.
  const attachLongPaste = async (text: string) => {
    const existingAttachmentNames = otherQuestionAttachments(threadRef, request, question).map(
      ({ name }) => name,
    );
    if (await addPastedTextAttachment({ key, environmentId, text, existingAttachmentNames }))
      return;
    void showAlert(
      m(msg("Pasted text is too large for this message")),
      m(msg("Remove some text or an attachment, then paste again.")),
    );
  };
  const height = contentHeight + 2 * TEXT_INSET;
  const submitTitle =
    request.questions.length === 1 ? m(msg("Submit answer")) : m(msg("Submit answers"));
  return (
    <View layout={{ gap: 8 }}>
      <AttachmentStrip
        environmentId={environmentId}
        attachments={attachments}
        queued={[]}
        enabled={!disabled}
        onRemove={(id) => removeDraftAttachment(key, environmentId, id)}
        onRemoveQueued={() => {}}
        onPreview={(id) => void previewDraftAttachments(attachments, id)}
        onPreviewQueued={() => {}}
      />
      <View layout={{ flexDirection: "row", alignItems: "flex-end", gap: 4 }}>
        {canAttach ? (
          <AttachButton
            size={MIN_HEIGHT}
            enabled={!disabled}
            supportsFiles={supportsFiles}
            onPick={(source) =>
              void pickDraftAttachments({
                key,
                environmentId,
                source,
                readExistingCount: () =>
                  otherQuestionAttachments(threadRef, request, question).length,
              })
            }
          />
        ) : null}
        <View
          layout={{
            flex: 1,
            height: Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, height)),
            paddingLeft: 14,
            paddingRight: 14,
            borderWidth: 1,
          }}
          style={{
            background: theme.inputBackground,
            cornerRadius: 16,
            borderColor: theme.inputBorder,
          }}
        >
          <ComposerEditor
            placeholder={
              question.options.length === 0
                ? m(msg("Type your answer"))
                : m(msg("Or type a custom answer"))
            }
            textColor={theme.foreground}
            placeholderColor={theme.secondary}
            fontSize={FONT_SIZE}
            font={uiFonts.regular}
            lineHeight={LINE_HEIGHT}
            contentInsetVertical={TEXT_INSET}
            editable={!disabled}
            scrollEnabled={height > MAX_HEIGHT}
            enterBehavior="newline"
            submitTitle={submitTitle}
            alternateSubmitTitle={submitTitle}
            textPasteThresholdBytes={0}
            maxInputChars={PROVIDER_SEND_TURN_MAX_INPUT_CHARS}
            onAttach={(handle) => {
              editor.current = handle;
              reportedText.current = answer;
              handle.setDocument(
                { text: answer, selectionStart: answer.length, selectionEnd: answer.length },
                [],
              );
              return () => {
                if (editor.current === handle) editor.current = null;
                setPasteLoading(false);
              };
            }}
            onChange={({ text }) => {
              reportedText.current = text;
              setUserInputCustomAnswer(threadRef, request, question, text);
            }}
            onSelectionChange={() => {}}
            onSubmit={() => void submitUserInput(threadRef, request)}
            onPasteImages={(fileURLs, loading, providerFailed) => {
              if (!disabled && (fileURLs.length > 0 || providerFailed)) {
                void addPastedImages({
                  key,
                  environmentId,
                  existingCount: otherQuestionAttachments(threadRef, request, question).length,
                  fileURLs,
                  providerFailed,
                  onFailure: () => {},
                });
              }
              setPasteLoading(loading);
            }}
            onPasteText={(text) => void attachLongPaste(text)}
            onContentSizeChange={(_width, next) => setContentHeight(next)}
            layout={{ flex: 1 }}
          />
        </View>
      </View>
    </View>
  );
}
