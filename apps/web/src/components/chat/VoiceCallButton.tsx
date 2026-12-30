import { callModel } from "@t3tools/client-runtime/voice-input";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { PhoneIcon, PhoneOffIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useClientSettings } from "~/hooks/useSettings";
import { useVoiceTranscriptionDestination } from "~/speech/useEnvironmentSpeechInput";
import { grantFirstLocalCall } from "~/speech/voiceConsent";
import { createVoiceCall, type CallPhase } from "~/speech/voiceCall";
import { useThreadProjection } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { Button } from "../ui/button";
import { Popover, PopoverTrigger, PopoverPopup, PopoverTitle } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { toastManager } from "../ui/toast";
import type { SendVoiceDraft } from "./useComposerSend";

type CallProps = {
  sendVoiceDraft: SendVoiceDraft | undefined;
  onActiveChange: ((active: boolean) => void) | undefined;
  threadRef: ScopedThreadRef;
  selection: ModelSelection;
  models: readonly ServerProviderModel[];
  runtimeMode: RuntimeMode;
  disabled: boolean;
  busy: boolean;
};

export function VoiceCallButton(props: CallProps) {
  const destination = useVoiceTranscriptionDestination("call");
  const voice = useClientSettings((settings) => settings.readAloud);
  return (
    <CallControls
      {...props}
      key={JSON.stringify([
        destination.environmentId,
        voice,
        props.runtimeMode,
        props.selection.instanceId,
      ])}
      destination={destination}
    />
  );
}

function CallControls(
  props: CallProps & { destination: ReturnType<typeof useVoiceTranscriptionDestination> },
) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { environmentId, threadId } = props.threadRef;
  const [model, setModel] = useLocalStorage(
    `t3code:voice-call-model:${environmentId}:${props.selection.instanceId}`,
    "",
    Schema.String,
  );
  const [open, setOpen] = useState(false);
  const [call, setCall] = useState<ReturnType<typeof createVoiceCall> | null>(null);
  const [phase, setPhase] = useState<CallPhase>("starting");
  const { destination, onActiveChange } = props;
  const voice = useClientSettings((settings) => settings.readAloud);
  const projection = useThreadProjection(
    call && !props.sendVoiceDraft ? props.threadRef : null,
  )?.projection;
  const start = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const override = props.models.find((entry) => entry.slug === model);
  const ready = Boolean(
    (destination.grantId || destination.localDefaultEnvironmentId) &&
    (destination.prepared || destination.onDevice) &&
    voice.provider !== "off",
  );
  if (call && call.grantId !== destination.grantId) setCall(null);
  const end = () => {
    call?.stop();
    setCall(null);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release the microphone and audio queue when the thread or its recording grant goes away
  useLayoutEffect(() => {
    if (!call) return;
    call.start();
    onActiveChange?.(true);
    return () => {
      call.stop();
      onActiveChange?.(false);
    };
  }, [call, onActiveChange]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- feed the active audio player the provider's streamed messages
  useEffect(() => {
    if (call && projection) call.replies.update(projection);
  }, [call, projection]);
  const send = useStableCallback(
    async (messageId: MessageId, text: string, signal: AbortSignal) => {
      if (props.disabled) throw new Error(gt`Failed to send message.`);
      const workModel = props.selection;
      const front = callModel(
        workModel,
        override ?? props.models.find((entry) => entry.slug === workModel.model),
      );
      if (props.sendVoiceDraft) {
        if (!(await props.sendVoiceDraft({ threadId, messageId, text, front, workModel, signal })))
          throw new Error(gt`Could not start thread`);
        return;
      }
      const result = await start({
        environmentId,
        input: {
          threadId,
          modelSelection: front,
          runtimeMode: props.runtimeMode,
          interactionMode: "default",
          message: {
            messageId,
            role: "user",
            text,
            attachments: [],
            context: { version: 1, records: [], voiceCall: { workModel } },
          },
          // Separate roots let playback discard a slow answer even before its first token.
          dispatchMode: "queue",
          resendAfterSocketLoss: false,
        },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    },
  );
  const begin = () => {
    const grantId =
      destination.grantId ??
      (destination.localDefaultEnvironmentId &&
        grantFirstLocalCall(destination.localDefaultEnvironmentId));
    if (!grantId) {
      void navigate({ to: "/settings/voice" });
      return;
    }
    setOpen(false);
    setPhase("starting");
    setCall(
      createVoiceCall({ ...destination, grantId }, send, setPhase, (description) => {
        setCall(null);
        toastManager.add({ type: "error", title: gt`Voice call ended`, description });
      }),
    );
  };
  if (call) {
    const labels = {
      starting: gt`Starting…`,
      listening: gt`Listening`,
      recording: gt`Recording`,
      transcribing: gt`Transcribing…`,
      thinking: gt`Thinking…`,
      speaking: gt`Speaking`,
    };
    const jobs = projection?.subagents.filter((job) => call.replies.owns(job.runId)) ?? [];
    return (
      <>
        <span role="status" className="text-xs text-muted-foreground">
          {labels[phase]}
        </span>
        {jobs.length > 0 && (
          <Popover>
            <PopoverTrigger
              render={<Button variant="ghost" size="xs" />}
            >{gt`Tasks (${{ count: jobs.length }})`}</PopoverTrigger>
            <PopoverPopup width="md" side="top" align="end">
              <PopoverTitle>
                <T>Background tasks</T>
              </PopoverTitle>
              {jobs.map((job) => (
                <div key={job.id} className="mt-2 flex gap-2 text-xs">
                  <span dir="auto" className="flex-1 truncate">
                    {job.title || job.prompt}
                  </span>
                  <span className="text-muted-foreground">
                    {threadRelationshipStatusLabel(job.status, m)}
                  </span>
                </div>
              ))}
            </PopoverPopup>
          </Popover>
        )}
        <Button
          type="button"
          size="icon-sm"
          variant="destructive"
          aria-label={gt`End call`}
          onClick={end}
        >
          <PhoneOffIcon />
        </Button>
      </>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            disabled={props.disabled || props.busy}
            aria-label={gt`Voice call`}
          />
        }
      >
        <PhoneIcon />
      </PopoverTrigger>
      <PopoverPopup width="md" side="top" align="end">
        <div className="flex flex-col gap-3">
          <PopoverTitle>
            <T>Voice call</T>
          </PopoverTitle>
          {ready ? (
            <>
              <p className="text-xs text-muted-foreground">{gt`When you pause, ${{ destination: destination.label ?? "" }} transcribes your speech and T3 sends the text. Speak to interrupt.`}</p>
              <Select value={override?.slug ?? ""} onValueChange={(value) => setModel(value ?? "")}>
                <SelectTrigger size="sm" aria-label={gt`Call model`}>
                  <SelectValue>{override?.name ?? gt`Use chat model`}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="">
                    <T>Use chat model</T>
                  </SelectItem>
                  {props.models.map((entry) => (
                    <SelectItem key={entry.slug} value={entry.slug}>
                      {entry.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Button size="sm" disabled={props.disabled || props.busy} onClick={begin}>
                <PhoneIcon />
                <T>Start call</T>
              </Button>
            </>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                <T>Choose a transcription destination and a read aloud voice before calling.</T>
              </p>
              <Button size="sm" onClick={() => void navigate({ to: "/settings/voice" })}>
                <T>Voice settings</T>
              </Button>
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
