import { start } from "workflow/api";
import { HookConflictError } from "workflow/errors";

import { syncTurn } from "../../workflows/sync-turn";
import { enqueueSyncTask, getSyncContext, setSyncTaskWorkflowRun, type SyncOutcome } from "./store";

export type TurnSyncTrigger = {
  sessionId: string;
  turnId: string;
  outcome: SyncOutcome;
  title: string;
};

export type TurnSyncResult =
  /** No project, or a project whose repository has not been created yet: bootstrap decides. */
  | { kind: "unbound" }
  | { kind: "started"; runId: string }
  | { kind: "duplicate"; runId?: string };

/**
 * Registers the turn's checkpoint (git_sync_tasks row, run_id = Eve turn id) and starts `syncTurn`
 * for a session that is bound to a project. `unbound` means no project exists for the session yet.
 */
export async function triggerTurnSync(input: TurnSyncTrigger): Promise<TurnSyncResult> {
  const context = await getSyncContext(input.sessionId);
  if (!context) return { kind: "unbound" };
  if (context.provisionStatus === "pending" && !context.provisionStarted) {
    return { kind: "unbound" };
  }

  await enqueueSyncTask({
    sessionId: input.sessionId,
    runId: input.turnId,
    userId: context.userId,
    projectId: context.projectId,
    outcome: input.outcome,
    title: input.title,
  });

  try {
    const run = await start(syncTurn, [{ sessionId: input.sessionId, turnId: input.turnId }], {
      experimental_hook: { token: `sync-turn:${input.sessionId}:${input.turnId}` },
    });
    await setSyncTaskWorkflowRun(input.sessionId, input.turnId, run.runId);
    return { kind: "started", runId: run.runId };
  } catch (error) {
    // Same turn delivered twice while its run is alive: attach to the existing run.
    if (HookConflictError.is(error)) return { kind: "duplicate", runId: error.conflictingRunId };
    throw error;
  }
}
