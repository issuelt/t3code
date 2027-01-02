import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { createModelSelection } from "@t3tools/shared/model";
import { Link, useNavigate } from "@tanstack/react-router";
import { mSource, msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useOpenInPreferredEditor } from "../../editorPreferences";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import {
  getCustomModelOptionsByInstance,
  resolveAppModelSelectionForInstance,
} from "../../modelSelection";
import {
  deriveProviderInstanceEntries,
  providerInstanceEntriesFor,
  providerModelLabel,
} from "../../providerInstances";
import { useThreadShell } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { homeSelectionAtom, isPersonalHome } from "../../state/homeSelection";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { homeEnvironment } from "../../state/home";
import { serverEnvironment, EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const HOME_DESCRIPTION = msg(
  "An agent that can act across all your projects and linked machines. It can answer questions and approve requests for you.",
);

function HomeHistory({
  threadRef,
  canDisable,
}: {
  threadRef: ScopedThreadRef;
  canDisable: boolean;
}) {
  const gt = useGT();
  const thread = useThreadShell(threadRef);
  const environment = useEnvironment(threadRef.environmentId);
  const navigate = useNavigateToThread();
  const disable = useAtomCommand(homeEnvironment.disable, { reportFailure: false });
  const [confirm, setConfirm] = useState(false);
  const [pending, setPending] = useState(false);
  const turnOff = async () => {
    const allowed = appAtomRegistry
      .get(homeSelectionAtom)
      .disableable.some(
        (ref) =>
          ref.environmentId === threadRef.environmentId && ref.threadId === threadRef.threadId,
      );
    if (!allowed || pending) return;
    setPending(true);
    const result = await disable({
      environmentId: threadRef.environmentId,
      input: { expectedThreadId: threadRef.threadId },
    });
    setPending(false);
    setConfirm(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportHomeFailure(gt`Could not turn off Home`, squashAtomCommandFailure(result));
    }
  };
  return (
    <SettingsRow
      title={thread?.title ?? "Home"}
      description={environment?.label}
      control={
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            onClick={() => void navigate(threadRef.environmentId, threadRef.threadId)}
          >
            <T>Open thread</T>
          </Button>
          {canDisable ? (
            confirm ? (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={pending}
                  onClick={() => setConfirm(false)}
                >
                  <T>Cancel</T>
                </Button>
                <Button
                  size="sm"
                  variant="destructive-outline"
                  disabled={pending}
                  onClick={() => void turnOff()}
                >
                  <T>Confirm</T>
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="destructive-outline"
                disabled={pending}
                onClick={() => setConfirm(true)}
              >
                <T>Turn off</T>
              </Button>
            )
          ) : null}
        </div>
      }
    />
  );
}

export function HomeSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const {
    host: environmentId,
    home,
    canSetup,
    conflict,
    ids,
    histories,
    claims,
    disableable,
    complete,
    ready,
  } = useAtomValue(homeSelectionAtom);
  const homeWorkspaceRoot = useEnvironment(environmentId)?.serverConfig?.homeWorkspaceRoot ?? null;
  const homeThreadId = home?.threadId ?? null;
  return (
    <SettingsPageContainer>
      <SettingsSection title={gt({ context: "Home settings section" })`Home`}>
        {ready && conflict && (
          <SettingsRow
            {...searchableSetting("home")}
            control={
              !complete && (
                <Button size="xs" variant="outline" render={<Link to="/settings/connections" />}>
                  <T>Open Environments</T>
                </Button>
              )
            }
            description={
              !complete
                ? gt`Reconnect your machines to check Home ownership.`
                : claims.length
                  ? gt`Open the conversation you want and confirm Use this Home. Other conversations stay separate.`
                  : disableable.length
                    ? gt`Multiple Homes are active. Turn off an extra Home below to keep one Home across devices. Its threads stay.`
                    : gt`Open a conversation to review it. To claim a legacy Home, update its server and check your permissions.`
            }
          />
        )}
        {environmentId === null ||
        !ids.has(environmentId) ||
        homeWorkspaceRoot === null ||
        (!homeThreadId && !canSetup) ? (
          ready && conflict ? null : (
            <SettingsRow
              {...searchableSetting("home")}
              control={
                !ready && (
                  <Button size="xs" variant="outline" render={<Link to="/settings/connections" />}>
                    <T>Open Environments</T>
                  </Button>
                )
              }
              description={
                ready ? gt`Unavailable` : gt`Reconnect your machines to check Home ownership.`
              }
            />
          )
        ) : homeThreadId === null ? (
          <HomeOffRows key={environmentId} environmentId={environmentId} />
        ) : (
          <HomeOnRows
            key={scopedThreadKey(scopeThreadRef(environmentId, homeThreadId))}
            environmentId={environmentId}
            threadId={homeThreadId}
            homeWorkspaceRoot={homeWorkspaceRoot}
          />
        )}
      </SettingsSection>
      {histories.length > 0 && (
        <SettingsSection title={gt`Home conversations`}>
          {histories.map((ref) => (
            <HomeHistory
              key={scopedThreadKey(ref)}
              threadRef={ref}
              canDisable={disableable.some(
                (item) =>
                  item.environmentId === ref.environmentId && item.threadId === ref.threadId,
              )}
            />
          ))}
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function reportHomeFailure(title: string, error: unknown) {
  toastManager.add({
    type: "error",
    title,
    description: error instanceof Error ? error.message : mSource(msg("An error occurred.")),
  });
}

function useNavigateToThread() {
  const navigate = useNavigate();
  return (environmentId: EnvironmentId, threadId: ThreadId) =>
    navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
}

function HomeOffRows({ environmentId }: { environmentId: EnvironmentId }) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const messages = useMessages();
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const enable = useAtomCommand(homeEnvironment.enable, { reportFailure: false });
  const navigateToThread = useNavigateToThread();
  const [picked, setPicked] = useState<ModelSelection | null>(null);
  const [pending, setPending] = useState(false);

  const entries = providerInstanceEntriesFor(providers, settings, null);
  const usable = (instanceId: string) =>
    entries.some((entry) => entry.instanceId === instanceId && entry.enabled && entry.isAvailable);
  // Start from the default model for new threads, else the first usable provider.
  const fallbackEntry = entries.find((entry) => entry.enabled && entry.isAvailable);
  const fallbackModel = fallbackEntry
    ? resolveAppModelSelectionForInstance(fallbackEntry.instanceId, settings, providers, null)
    : null;
  const selection =
    picked ??
    (settings.defaultModelSelection && usable(settings.defaultModelSelection.instanceId)
      ? settings.defaultModelSelection
      : fallbackEntry && fallbackModel
        ? createModelSelection(fallbackEntry.instanceId, fallbackModel)
        : null);

  const turnOn = async () => {
    const current = appAtomRegistry.get(homeSelectionAtom);
    if (selection === null || !current.canSetup || current.host !== environmentId) return;
    setPending(true);
    const result = await enable({ environmentId, input: { modelSelection: selection } });
    setPending(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportHomeFailure(gt`Could not turn on Home`, squashAtomCommandFailure(result));
      }
      return;
    }
    await navigateToThread(environmentId, result.value.threadId);
  };

  return (
    <SettingsRow
      {...searchableSetting("home")}
      description={messages(HOME_DESCRIPTION)}
      control={
        selection === null ? (
          <span className="text-sm text-muted-foreground">
            <T>No providers available.</T>
          </span>
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={environmentId}
              activeInstanceId={selection.instanceId}
              model={selection.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={getCustomModelOptionsByInstance(
                settings,
                providers,
                selection.instanceId,
                selection.model,
              )}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              onInstanceModelChange={(instanceId, model) =>
                setPicked(createModelSelection(instanceId, model))
              }
            />
            <Button size="sm" disabled={pending} onClick={() => void turnOn()}>
              <T>Turn on Home</T>
            </Button>
          </div>
        )
      }
    />
  );
}

function HomeOnRows(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  homeWorkspaceRoot: string;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, threadId, homeWorkspaceRoot } = props;
  const thread = useThreadShell(scopeThreadRef(environmentId, threadId));
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const availableEditors = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.availableEditors ?? [],
  );
  const startFresh = useAtomCommand(homeEnvironment.startFresh, { reportFailure: false });
  const canOperate = useAtomValue(homeEnvironment.disable.permissionAtom(environmentId));
  const canDisable = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.homeOwnership === true,
  );
  const disable = useAtomCommand(homeEnvironment.disable, { reportFailure: false });
  const openInEditor = useOpenInPreferredEditor(environmentId, availableEditors);
  const navigateToThread = useNavigateToThread();
  const [pending, setPending] = useState(false);

  const modelSelection = thread?.modelSelection ?? null;
  const modelEntry = modelSelection
    ? deriveProviderInstanceEntries(providers).find(
        (entry) => entry.instanceId === modelSelection.instanceId,
      )
    : undefined;
  const modelLabel =
    modelSelection === null ? null : providerModelLabel(modelEntry, modelSelection.model);

  const runStartFresh = async () => {
    if (!isPersonalHome({ environmentId, threadId })) return;
    setPending(true);
    const result = await startFresh({ environmentId, input: { expectedThreadId: threadId } });
    setPending(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportHomeFailure(gt`Could not start a fresh Home`, squashAtomCommandFailure(result));
      }
      return;
    }
    await navigateToThread(environmentId, result.value.threadId);
  };

  const turnOff = async () => {
    if (!canDisable || !isPersonalHome({ environmentId, threadId })) return;
    setPending(true);
    const result = await disable({ environmentId, input: { expectedThreadId: threadId } });
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportHomeFailure(gt`Could not turn off Home`, squashAtomCommandFailure(result));
    }
  };

  const editInstructions = async () => {
    const separator =
      homeWorkspaceRoot.includes("\\") && !homeWorkspaceRoot.includes("/") ? "\\" : "/";
    const result = await openInEditor(
      `${homeWorkspaceRoot.replace(/[\\/]+$/, "")}${separator}AGENTS.md`,
    );
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportHomeFailure(gt`Could not open instructions`, squashAtomCommandFailure(result));
    }
  };

  return (
    <>
      <SettingsRow
        {...searchableSetting("home")}
        description={messages(HOME_DESCRIPTION)}
        control={
          <Button
            size="sm"
            variant="outline"
            onClick={() => void navigateToThread(environmentId, threadId)}
          >
            <T>Open Home</T>
          </Button>
        }
      />
      {modelLabel === null ? null : (
        <SettingsRow
          title={gt`Model`}
          control={<span className="text-sm text-muted-foreground">{modelLabel}</span>}
        />
      )}
      <SettingsRow
        title={gt`Start fresh`}
        description={gt`New Home thread. The current one stays as a normal thread.`}
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={pending || !canOperate}
            onClick={() => void runStartFresh()}
          >
            <T>Start fresh</T>
          </Button>
        }
      />
      <SettingsRow
        title={gt`Instructions`}
        description={gt`AGENTS.md in the Home folder.`}
        control={
          <Button size="sm" variant="outline" onClick={() => void editInstructions()}>
            <T>Edit</T>
          </Button>
        }
      />
      <SettingsRow
        title={gt`Turn off`}
        description={gt`Home stops. Its threads stay.`}
        control={
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={pending || !canOperate || !canDisable}
            onClick={() => void turnOff()}
          >
            <T>Turn off</T>
          </Button>
        }
      />
    </>
  );
}
