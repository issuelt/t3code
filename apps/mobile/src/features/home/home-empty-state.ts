import * as Workspace from "@t3tools/client-runtime/state/workspace";

import { mSource } from "gt-react-native";
import type { WorkspaceState } from "../../state/workspaceModel";

export type { HomeEmptyState } from "@t3tools/client-runtime/state/workspace";

export function deriveHomeEmptyState(
  catalogState: WorkspaceState,
  projectCount: number,
  resolve = mSource,
) {
  return Workspace.deriveHomeEmptyState(catalogState, projectCount, resolve);
}

export function homeListState(input: {
  hasThreads: boolean;
  hasShortcut: boolean;
  rowCount: number;
  android: boolean;
}) {
  if (input.hasShortcut) return "list";
  if (!input.hasThreads) return "empty";
  return input.android && input.rowCount === 0 ? "no-results" : "list";
}
