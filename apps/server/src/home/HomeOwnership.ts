import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isHomeThreadId } from "@t3tools/contracts/home";
import type { HomeSettings } from "@t3tools/contracts/homeSettings";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

const explicitlyClaimed = (home: HomeSettings) =>
  home.threadId !== null &&
  home.ownership?.threadId === home.threadId &&
  home.ownership.explicit === true;

export const hasLocalTechnical = Effect.fn("HomeOwnership.hasLocalTechnical")(function* (
  sql: SqlClient.SqlClient,
  here: EnvironmentId,
  home: HomeSettings,
) {
  if (explicitlyClaimed(home)) return true;
  // Retain the destination even during a lost activation or while the original is unavailable.
  const rows = yield* sql`SELECT 1 FROM captains WHERE role='technical'
    UNION ALL SELECT 1 FROM home_appearance WHERE environment_id=${here} AND thread_id=${home.threadId}
    LIMIT 1`;
  return rows.length > 0;
});

export const forClient = Effect.fn("HomeOwnership.forClient")(function* (
  sql: SqlClient.SqlClient,
  here: EnvironmentId,
  home: HomeSettings,
  canRead: boolean,
): Effect.fn.Return<HomeSettings> {
  const { ownership: _, ...unverified } = home;
  const { threadId } = home;
  if (!canRead || !threadId || !isHomeThreadId(threadId)) return unverified;

  // Private consultations and worker settings prove neither a delivery nor a shared identity.
  const [row] = yield* sql<{
    appearance: number;
    technical: ThreadId | null;
    delivered: number;
    hasCoordinator: number;
  }>`SELECT
    EXISTS(SELECT 1 FROM home_appearance WHERE environment_id=${here} AND thread_id=h.thread_id) AS appearance,
    c.thread_id AS technical,
    EXISTS(SELECT 1 FROM captain_routes r
      JOIN orchestration_v2_projection_threads t ON t.thread_id=r.delivery_thread_id
      WHERE r.home_id=${here} AND r.thread_id=h.thread_id AND r.role='technical'
        AND r.worker_id=${here} AND r.origin_home_id IS NULL AND r.home_run_id IS NOT NULL
        AND r.delivery_thread_id=c.thread_id AND r.delivery_run_id IS NOT NULL
        AND t.project_id=c.project_id AND t.deleted_at IS NULL AND t.archived_at IS NULL) AS delivered,
    EXISTS(SELECT 1 FROM project_coordinators
      WHERE home_id=${here} AND json_extract(route_json, '$.enabled') = 1) AS hasCoordinator
    FROM orchestration_v2_projection_threads h
    LEFT JOIN captains c ON c.role='technical' AND c.active=1
      AND EXISTS(SELECT 1 FROM orchestration_v2_projection_threads ct
        WHERE ct.thread_id=c.thread_id AND ct.deleted_at IS NULL AND ct.archived_at IS NULL)
    WHERE h.thread_id=${threadId} AND h.deleted_at IS NULL AND h.archived_at IS NULL`.pipe(
    Effect.orElseSucceed(() => []),
  );
  if (!row) return unverified;
  const explicit = explicitlyClaimed(home);
  return {
    ...home,
    ownership: {
      threadId,
      explicit,
      established: explicit || !!row.appearance || !!row.delivered || !!row.hasCoordinator,
      technicalThreadId: row.technical,
      technicalDelivery: !!row.delivered,
    },
  };
});
