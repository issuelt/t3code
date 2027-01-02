import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { createModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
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
import { useEnvironment, useEnvironments } from "../../state/environments";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { homeSelectionAtom, chooseHome } from "../../state/homeSelection";
import { HomeControls, useHomeTarget } from "../captains/HomeControls";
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

function ResolveHome() {
  const target = useHomeTarget();
  return <HomeControls target={target} />;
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
    successors,
  } = useAtomValue(homeSelectionAtom);
  const { environments } = useEnvironments();
  const retired = new Set(successors.values());
  const alternatives = environments.filter(
    (e) =>
      ids.has(e.environmentId) &&
      e.serverConfig?.settings.home.threadId &&
      !retired.has(e.environmentId),
  );
  const homeWorkspaceRoot = useEnvironment(environmentId)?.serverConfig?.homeWorkspaceRoot ?? null;
  const homeThreadId = home?.threadId ?? null;
  return (
    <SettingsPageContainer>
      <SettingsSection title={gt({ context: "Home settings section" })`Home`}>
        {conflict && alternatives.some((e) => !e.serverConfig?.environment.capabilities.captainHome)
          ? alternatives.map((e) => (
              <SettingsRow
                key={e.environmentId}
                title={gt`Home host`}
                control={
                  <Button
                    variant="ghost"
                    disabled={environmentId === e.environmentId}
                    onClick={() => chooseHome(e.environmentId)}
                  >
                    {e.label}
                  </Button>
                }
              />
            ))
          : conflict && <SettingsRow title={gt`Home host`} control={<ResolveHome />} />}
        {environmentId === null ||
        !ids.has(environmentId) ||
        homeWorkspaceRoot === null ||
        (!homeThreadId && !canSetup) ? (
          conflict ? null : (
            <SettingsRow {...searchableSetting("home")} description={gt`Unavailable`} />
          )
        ) : homeThreadId === null ? (
          <HomeOffRows key={environmentId} environmentId={environmentId} />
        ) : (
          <HomeOnRows
            key={environmentId}
            environmentId={environmentId}
            threadId={homeThreadId}
            homeWorkspaceRoot={homeWorkspaceRoot}
          />
        )}
      </SettingsSection>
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
    chooseHome(environmentId);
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
    setPending(true);
    const result = await disable({ environmentId, input: {} });
    setPending(false);
    if (result._tag === "Success") chooseHome(null);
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
            disabled={pending || !canOperate}
            onClick={() => void turnOff()}
          >
            <T>Turn off</T>
          </Button>
        }
      />
    </>
  );
}
