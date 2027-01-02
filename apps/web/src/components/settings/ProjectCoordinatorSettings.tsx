import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopedProjectKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  coordinatorCommand,
  coordinatorProjects,
  coordinatorRecovery,
  type CoordinatorProject,
  type CoordinatorRecovery,
} from "@t3tools/client-runtime/state/coordinators";
import { isHomeProject, isScratchProject } from "@t3tools/client-runtime/state/projects";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { useContext, useState } from "react";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { captainList, configureCaptains, ensureCaptain } from "../../state/captains";
import { useProjects } from "../../state/entities";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { formatEnvironmentQueryError } from "../../state/query";
import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useHomeTarget, type HomeTarget } from "../captains/HomeControls";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";

const changeCoordinator = coordinatorCommand(configureCaptains, ensureCaptain);

function matches(
  host: ScopedProjectRef,
  project: Pick<SidebarProjectSnapshot, "environmentId" | "id">,
) {
  return host.environmentId === project.environmentId && host.projectId === project.id;
}

export function ProjectCoordinatorSettings({ group }: { group: SidebarProjectSnapshot }) {
  const gt = useGT();
  const target = useHomeTarget();
  const { home, routing, choices } = target;
  const projects = useProjects();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const writable = useEnvironmentsWithScope(choices, AuthOrchestrationOperateScope);
  const canConfigure = useAtomValue(configureCaptains.permissionAtom(home?.environmentId ?? null));
  const config =
    configs.get(group.environmentId) ??
    group.memberProjects.map((member) => configs.get(member.environmentId)).find(Boolean);
  if (
    !config ||
    group.archived ||
    group.memberProjects.every((member) => member.archivedAt != null) ||
    group.memberProjects.some((member) => {
      const memberConfig = configs.get(member.environmentId);
      return (
        memberConfig &&
        (isScratchProject(member, memberConfig.scratchWorkspaceRoot) ||
          isHomeProject(member, memberConfig.homeWorkspaceRoot))
      );
    })
  )
    return null;
  const groups =
    home && canConfigure && routing?.coordinators
      ? coordinatorProjects(projects, configs, routing, writable).filter((project) =>
          project.members.some((ref) =>
            group.memberProjects.some((member) => matches(ref, member)),
          ),
        )
      : [];
  if (!home || !groups.length) {
    return (
      <SettingsRow
        title={gt`Project coordinator`}
        description={
          !home && target.canSetup
            ? gt`Turn on Home to share a coordinator with authorized devices.`
            : gt`Coordinator sharing is unavailable. Check Home and the project connection.`
        }
        control={
          <Button size="sm" variant="outline" render={<Link to="/settings/home" />}>
            <T>Home settings</T>
          </Button>
        }
      />
    );
  }
  return (
    <CoordinatorChoice
      key={scopedThreadKey(home)}
      home={home}
      groups={groups}
      group={group}
      target={target}
    />
  );
}

function CoordinatorChoice({
  home,
  groups,
  group,
  target,
}: {
  home: ScopedThreadRef;
  groups: readonly CoordinatorProject[];
  group: SidebarProjectSnapshot;
  target: HomeTarget;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const registry = useContext(RegistryContext);
  const projects = useProjects();
  const [picked, setPicked] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [recovery, setRecovery] = useState<CoordinatorRecovery | null>(null);
  const run = useAtomCommand(changeCoordinator, { reportFailure: false });
  const { environmentId: homeEnvironmentId, threadId: homeThreadId } = home;
  const [rosters] = useState(() =>
    environmentAtomList("project-coordinators", (environmentId) =>
      captainList({ environmentId, input: { homeEnvironmentId, homeThreadId } }),
    ),
  );
  const members = new Set(
    groups.flatMap((p) => (p.route ? [p.route.host] : p.members).map((m) => m.environmentId)),
  );
  const ids = target.choices.map((e) => e.environmentId).filter((id) => members.has(id));
  const results = useAtomValue(rosters(environmentIdsKey(ids)));
  const byEnvironment = new Map(ids.map((id, index) => [id, results[index]!]));
  const options = groups.flatMap((project) => {
    const { route } = project;
    const hosts = route ? [route.host] : project.members;
    const candidates = hosts.map((host) => {
      const { environmentId, projectId } = host;
      const result = byEnvironment.get(environmentId);
      const captain =
        result?._tag === "Success"
          ? result.value.captains.find(
              (c) =>
                c.environmentId === environmentId &&
                c.projectId === projectId &&
                c.role === "coordinator" &&
                (!route?.threadId || route.threadId === c.threadId),
            )
          : undefined;
      const environment = target.choices.find((e) => e.environmentId === environmentId);
      const label = environment
        ? settingsScopeEnvironmentLabel(environment, target.choices)
        : (target.routing?.workers.find((w) => w.environmentId === environmentId)?.label ??
          environmentId);
      const path = projects.find((p) => matches(host, p))?.workspaceRoot;
      const name = captain ? gt`${{ name: captain.name }} on ${{ host: label }}` : label;
      return {
        project,
        host,
        captain,
        key: scopedProjectKey(host),
        eligible: project.hosts.some((h) => scopedProjectKey(h) === scopedProjectKey(host)),
        destination: path ? `${name} (${path})` : name,
      };
    });
    // A known conversation takes precedence over starting another on a different clone.
    if (route) return candidates;
    const existing = candidates.filter((candidate) => candidate.captain);
    if (existing.length) return existing;
    const scoped = candidates.filter(({ host }) =>
      group.memberProjects.some((member) => matches(host, member)),
    );
    const eligible = scoped.filter((candidate) => candidate.eligible);
    return eligible.length ? eligible : scoped;
  });
  const selected =
    options.find((option) => option.key === picked) ??
    options.find((option) => matches(option.host, group)) ??
    options[0]!;
  const { project, host, captain, destination } = selected;
  const { route } = project;
  const canEnsure = useAtomValue(ensureCaptain.permissionAtom(host.environmentId));
  const shared = !!route?.enabled && !!route.threadId;
  const available =
    (!route || project.hostPresent) &&
    byEnvironment.has(host.environmentId) &&
    captain?.status !== "unavailable";
  const canShare =
    available &&
    canEnsure &&
    selected.eligible &&
    (!!route?.threadId ||
      project.members.every(({ environmentId }) => {
        const result = byEnvironment.get(environmentId);
        return !result || result._tag === "Success";
      }));
  const threadId = route?.threadId ?? captain?.threadId;
  const confirmation =
    recovery?.project.key === project.key && scopedProjectKey(recovery.host) === selected.key
      ? recovery
      : null;

  const change = async () => {
    if (busy || (!shared && !canShare)) return;
    setBusy(true);
    setError("");
    setRecovery(null);
    const result = await run({ ...confirmation, home, project, host, enabled: !shared });
    setBusy(false);
    target.refresh();
    if (!shared)
      registry.refresh(
        captainList({
          environmentId: host.environmentId,
          input: { homeEnvironmentId, homeThreadId },
        }),
      );
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, resolve));
      if (!shared)
        setRecovery(coordinatorRecovery(project, host, squashAtomCommandFailure(result)));
    }
  };

  return (
    <SettingsRow
      title={gt`Project coordinator`}
      description={
        shared
          ? gt`Shared with authorized devices. Disabling keeps the conversation and its history.`
          : threadId
            ? gt`Local only. Share this conversation with authorized devices.`
            : gt`Use one conversation for this project on authorized devices.`
      }
      status={
        <>
          {options.length > 1 ? (
            <Select
              value={selected.key}
              disabled={busy}
              onValueChange={(key) => {
                if (key) setPicked(key);
                setError("");
                setRecovery(null);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Coordinator host`}>
                <SelectValue>{destination}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {options.map((option) => (
                  <SelectItem key={option.key} value={option.key}>
                    {option.destination}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : (
            <span className="wrap-anywhere">{destination}</span>
          )}
          {(!available || (!shared && !canShare)) && (
            <div>
              <T>Unavailable</T>
            </div>
          )}
          {error && (
            <div role="alert" className="text-destructive">
              {error}
            </div>
          )}
        </>
      }
      control={
        <div className="flex flex-wrap items-center gap-2">
          {threadId && available && (
            <Button
              size="sm"
              variant="ghost"
              render={
                <Link
                  to="/$environmentId/$threadId"
                  params={{ environmentId: host.environmentId, threadId }}
                />
              }
            >
              <T>Open conversation</T>
            </Button>
          )}
          <Button
            size="sm"
            variant={shared ? "outline" : "default"}
            disabled={busy || (!shared && !canShare)}
            onClick={() => void change()}
          >
            {shared ? (
              <T>Disable coordinator</T>
            ) : confirmation?.offlineConfirmation ? (
              resolve(msg({ context: "sidebar project grouping mode" })`Keep separate`)
            ) : confirmation?.deleted ? (
              <T>Replace deleted coordinator</T>
            ) : (
              <T>Share coordinator</T>
            )}
          </Button>
        </div>
      }
    />
  );
}
