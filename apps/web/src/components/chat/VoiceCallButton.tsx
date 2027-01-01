import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  callModel,
  MICROPHONE_PERMISSION_ERROR,
  downloadEnvironmentSpeechModel,
  downloadSpeechSynthesisModel,
} from "@t3tools/client-runtime/voice-input";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { MicIcon, PhoneIcon, PhoneOffIcon, Volume2Icon } from "lucide-react";
import { useEffect, useLayoutEffect, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useClientSettings } from "~/hooks/useSettings";
import { useVoiceTranscriptionDestination } from "~/speech/useEnvironmentSpeechInput";
import { grantFirstLocalCall } from "~/speech/voiceConsent";
import { runEnvironmentSpeech } from "~/speech/runEnvironmentSpeech";
import { useEnvironmentScope } from "~/state/session";
import { createVoiceCall, type CallDownload, type CallPhase } from "~/speech/voiceCall";
import { environmentPresentations } from "~/state/presentation";
import { useQuietThreadShellSelector, useThreadProjection } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { useSpeechModelSizeFormatter } from "../settings/SpeechModelComparison";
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
        destination.cloudProvider,
        // The playback bar changes speed during a call without changing its destination.
        { ...voice, speed: undefined },
        props.runtimeMode,
        props.selection.instanceId,
      ])}
      destination={destination}
    />
  );
}

function CallSession({ threadRef, selection }: Pick<CallProps, "threadRef" | "selection">) {
  useAtomMount(
    threadEnvironment.voiceCall({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, modelSelection: selection },
    }),
  );
  return null;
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
  const formatSize = useSpeechModelSizeFormatter();
  const [missing, setMissing] = useState<CallDownload>();
  const [downloading, setDownloading] = useState(false);
  const created = useQuietThreadShellSelector(
    call ? props.threadRef : null,
    (shell) => shell !== null,
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const supportsCallSession = useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) => configs.get(environmentId)?.environment.capabilities.voiceCallSession === true,
  );
  const canDownload = useEnvironmentScope(
    missing?.prepared.environmentId ?? null,
    AuthSettingsWriteScope,
  );
  const download = async () => {
    if (!missing || !canDownload) return;
    setDownloading(true);
    try {
      const { prepared, modelId, kind } = missing;
      if (kind === "transcription")
        await runEnvironmentSpeech(downloadEnvironmentSpeechModel(prepared, modelId));
      else await runEnvironmentSpeech(downloadSpeechSynthesisModel(prepared, modelId));
      setMissing(undefined);
    } catch {
      toastManager.add({ type: "error", title: gt`Could not download the model` });
    }
    setDownloading(false);
  };
  const [phase, setPhase] = useState<CallPhase>("starting");
  const { destination, onActiveChange } = props;
  const voice = useClientSettings((settings) => settings.readAloud);
  const projection = useThreadProjection(
    call && !props.sendVoiceDraft ? props.threadRef : null,
  )?.projection;
  const start = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const override = props.models.find((entry) => entry.slug === model);
  const ready = Boolean(destination.prepared || destination.onDevice);
  const openTranscriptionSettings = () =>
    void navigate({ to: "/settings/voice", hash: "voice-transcription-destination" });
  if (call && (!ready || call.grantId !== destination.grantId)) setCall(null);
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
  const chatModel = props.models.find((entry) => entry.slug === props.selection.model);
  const front = callModel(props.selection, override ?? chatModel);
  const send = useStableCallback(
    async (messageId: MessageId, text: string, signal: AbortSignal) => {
      if (props.disabled) throw new Error(gt`Failed to send message.`);
      const workModel = props.selection;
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
          dispatchMode: "whenReady",
          resendAfterSocketLoss: false,
        },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    },
  );
  const begin = () => {
    const grantId =
      destination.grantId ?? grantFirstLocalCall(destination.localDefaultEnvironmentId ?? null);
    if (!grantId) {
      openTranscriptionSettings();
      return;
    }
    setOpen(false);
    setPhase("starting");
    setCall(
      createVoiceCall(
        { ...destination, grantId },
        send,
        setPhase,
        (error, model) => {
          setCall(null);
          if (model) {
            setMissing(model);
            setOpen(true);
            return;
          }
          const description =
            error instanceof DOMException && error.name === "NotAllowedError"
              ? m(MICROPHONE_PERMISSION_ERROR)
              : error instanceof DOMException && error.name === "NotFoundError"
                ? gt`No microphone found.`
                : (errorDisplayMessage(error, m) ?? String(error));
          toastManager.add({ type: "error", title: gt`Voice call ended`, description });
        },
        async (signal) => {
          if (
            props.sendVoiceDraft &&
            !(await props.sendVoiceDraft({ threadId, workModel: props.selection, signal }))
          )
            throw new Error(gt`Could not start thread`);
        },
        () =>
          toastManager.add({
            type: "info",
            title: gt`Replies appear as text`,
            description: gt`No system voice works on this device. To hear replies, choose a “Speech provider” in Voice settings.`,
          }),
      ),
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
      <div className="flex min-w-0 items-center gap-2 rounded-full bg-muted ps-3 pe-1 py-1 max-sm:order-first max-sm:basis-full">
        {supportsCallSession && canOperate && phase !== "starting" && created && (
          <CallSession threadRef={props.threadRef} selection={front} />
        )}
        <span
          role="status"
          className="flex min-w-0 flex-auto items-center gap-1.5 text-sm font-medium sm:text-xs"
        >
          {phase === "speaking" ? (
            <Volume2Icon aria-hidden="true" className="size-4" />
          ) : (
            <MicIcon aria-hidden="true" className="size-4" />
          )}
          <span className="truncate">{labels[phase]}</span>
        </span>
        {jobs.length > 0 && (
          <Popover>
            <PopoverTrigger
              render={<Button type="button" variant="ghost" size="sm-touch" />}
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
          size="icon-pill"
          className="max-sm:size-11"
          variant="destructive"
          aria-label={gt`End call`}
          onClick={end}
        >
          <PhoneOffIcon />
        </Button>
      </div>
    );
  }
  return (
    <Popover
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        if (!value && !downloading) setMissing(undefined);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="icon-pill"
            variant="ghost"
            disabled={props.disabled || props.busy}
            aria-label={gt`Voice call`}
          />
        }
      >
        <PhoneIcon />
      </PopoverTrigger>
      <PopoverPopup width="md" side="top" align="end">
        <div className="flex min-w-0 flex-col gap-3 wrap-anywhere">
          <PopoverTitle>
            <T>Voice call</T>
          </PopoverTitle>
          {missing ? (
            <>
              <div role="alert" className="text-xs text-muted-foreground">
                <div dir="auto" className="font-medium text-foreground">
                  {missing.name}
                </div>
                <div>{gt`Not downloaded`}</div>
                <div dir="auto">
                  {missing.kind === "transcription" ? destination.label : gt`Read aloud`}
                </div>
              </div>
              {canDownload ? (
                <Button
                  type="button"
                  size="sm-touch"
                  disabled={downloading}
                  onClick={() => void download()}
                >
                  {downloading
                    ? gt`Downloading…`
                    : gt`Download ${{ size: formatSize(missing.size) }}`}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm-touch"
                  onClick={() => void navigate({ to: "/settings/voice" })}
                >
                  <T>Voice settings</T>
                </Button>
              )}
            </>
          ) : ready ? (
            <>
              <p className="text-xs text-muted-foreground">{gt`When you pause, ${{ destination: destination.label ?? "" }} transcribes your speech and T3 sends the text. Speak to interrupt.`}</p>
              {voice.provider === "off" && (
                <p className="text-xs text-muted-foreground">
                  <T>“Speech provider” is Off, so this call uses your device’s system voice.</T>
                </p>
              )}
              <Select value={override?.slug ?? ""} onValueChange={(value) => setModel(value ?? "")}>
                <SelectTrigger size="sm" className="max-sm:h-11" aria-label={gt`Call model`}>
                  <SelectValue>
                    {override?.name ?? (
                      <>
                        {gt`Use chat model`} ({chatModel?.name ?? props.selection.model})
                      </>
                    )}
                  </SelectValue>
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
              <Button
                type="button"
                size="sm-touch"
                disabled={props.disabled || props.busy}
                onClick={begin}
              >
                <PhoneIcon />
                <T>Start call</T>
              </Button>
            </>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                {destination.off
                  ? gt`“Transcribe with” is Off. Choose what turns your speech into text.`
                  : destination.grantId
                    ? gt`${{ destination: destination.label ?? gt`The chosen environment` }} can’t transcribe right now. Check that it is connected, or change “Transcribe with”.`
                    : gt`Nothing on this device can transcribe speech. Choose another machine under “Transcribe with”.`}
              </p>
              <Button type="button" size="sm-touch" onClick={openTranscriptionSettings}>
                <T>Voice settings</T>
              </Button>
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
