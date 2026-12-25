import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { AnyRouter } from "@tanstack/react-router";

import { hasPendingKeys } from "./components/chat/pendingKeys";
import { countPreparingComposerImages } from "./components/chat/preparingComposerImages";
import { startPageProject } from "./components/Sidebar.logic";
import { composerDraftHasUserContent, useComposerDraftStore } from "./composerDraftStore";
import { getClientSettings } from "./hooks/useSettings";
import { readNewThreadProject } from "./lib/newThreadProject";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { readProjects, readThreadShell, readVisibleThreadShells } from "./state/entities";
import { readEnvironment, readPrimaryEnvironmentId } from "./state/environments";
import { environmentSummaries } from "./state/presentation";
import { resolveThreadRouteTarget } from "./threadRoutes";
import { environmentServerConfigsAtom } from "./state/server";

/** The project whose draft the home page opens. Same choice as the `/` route's start page. */
function pickHomeProject(): EnvironmentProject | null {
  const primaryId = readPrimaryEnvironmentId();
  const primary = primaryId === null ? null : readEnvironment(primaryId);
  const phase = primary?.connection.phase ?? "available";
  const starting = phase === "available" || phase === "connecting";
  const connected = appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom);
  const startPage = startPageProject(
    readProjects(),
    readVisibleThreadShells(),
    appAtomRegistry.get(environmentServerConfigsAtom),
    true,
    (project) =>
      connected.includes(project.environmentId) ||
      (starting && project.environmentId === primary?.environmentId),
  );
  return startPage.kind === "project" ? startPage.project : null;
}

/** Whether the open page is the empty draft that the home page would open. */
export function isHomeDraftOpen(router: AnyRouter): boolean {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  if (target?.kind !== "draft") return false;
  const homeProject = pickHomeProject();
  if (homeProject === null) return false;
  const project = readNewThreadProject(homeProject);
  const { getComposerDraft, getDraftSessionByLogicalProjectKey } = useComposerDraftStore.getState();
  const draft = getDraftSessionByLogicalProjectKey(
    deriveLogicalProjectKeyFromSettings(
      project,
      selectProjectGroupingSettings(getClientSettings()),
    ),
  );
  return (
    draft?.draftId === target.draftId &&
    // Grouped checkouts share a draft, and home moves it to the project it picked.
    draft.environmentId === project.environmentId &&
    draft.projectId === project.id &&
    draft.promotedTo == null &&
    readThreadShell(scopeThreadRef(draft.environmentId, draft.threadId)) === null &&
    !hasPendingKeys(target.draftId) &&
    countPreparingComposerImages(target.draftId) === 0 &&
    !composerDraftHasUserContent(getComposerDraft(target.draftId))
  );
}
