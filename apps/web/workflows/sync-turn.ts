/**
 * Per-turn checkpoint: commit the session sandbox workspace and push it to GitHub `main`.
 *
 * Trigger: Eve hook `turn.settled` (agent/hooks/turn-sync.ts) -> POST /api/internal/workflows/sync-turn,
 * which upserts the git_sync_tasks row (run_id = Eve turn id) and starts this workflow with the
 * idempotency token `sync-turn:{sessionId}:{turnId}`. Every turn outcome is committed
 * (completed / failed / cancelled): the sandbox changes are facts regardless of how the turn ended.
 *
 * Two retry layers:
 * - step level (Workflow): transient errors inside one step retry automatically.
 * - attempt level (this loop): when a step finally fails, the attempt is recorded
 *   (git_sync_tasks.attempt_count / last_error), the workflow sleeps durably and claims again.
 *   After MAX_ATTEMPTS the task and repository go to `error` and the repository is frozen
 *   (`unrecoverable`).
 *
 * The attempt resumes from the idempotency credential `local_commit_sha`: a retry only re-pushes,
 * it never commits twice.
 */
import { FatalError, getStepMetadata, getWorkflowMetadata, sleep } from "workflow";

import {
  PROVISION_BLOCKED_PREFIX,
  PersistenceError,
  errorMessage,
  isProvisionBlockedMessage,
  rethrowForWorkflow,
} from "../lib/persistence/errors";
import { getProjectGithubToken } from "../lib/persistence/github";
import {
  claimSyncTask,
  finalizeExhausted,
  finalizeNoChanges,
  finalizeSuccess,
  getSyncContext,
  getSyncTask,
  recordAttemptFailure,
  releaseTurnLock,
  setTaskLocalCommit,
  type RevisionSource,
  type SyncContext,
} from "../lib/persistence/store";
import {
  attachSandbox,
  hasLocalCommit,
  hydrateWorkspace,
  pushCommit,
  reconcileSandbox,
  snapshotWorkspace,
} from "../lib/persistence/workspace";

export type SyncTurnInput = {
  sessionId: string;
  turnId: string;
  /** Defaults to `turn_end`. */
  source?: RevisionSource;
};

export type SyncTurnResult =
  | { status: "synced"; commitSha: string; attempts: number }
  | { status: "no_changes" }
  | { status: "error"; error: string; unrecoverable: boolean }
  | { status: "skipped"; reason: "not_claimable" | "unbound_session" };

/** Lease must outlive attach + commit + push; the same owner can always re-enter. */
const LEASE_SECONDS = 600;
const MAX_ATTEMPTS = 5;
const BACKOFF_SECONDS = 15;

type ReadyContext = SyncContext & { cloneUrl: string };

export async function syncTurn(input: SyncTurnInput): Promise<SyncTurnResult> {
  "use workflow";

  const { workflowRunId } = getWorkflowMetadata();
  const source = input.source ?? "turn_end";

  for (;;) {
    // Step 1: claim (atomic CAS lease)
    const claim = await claimStep(input, workflowRunId);
    if (claim.kind === "skipped") return { status: "skipped", reason: claim.reason };
    const { attempt, projectId } = claim;

    try {
      // Step 2: attachSandbox
      await attachSandboxStep(input);

      // Step 3: commit (writes the idempotency credential)
      const commit = await commitStep(input);
      // The workspace is captured in a commit (or unchanged): the next turn may start editing.
      await releaseTurnLockStep(input);
      if (commit.kind === "no_changes") {
        await finalizeNoChangesStep(input);
        return { status: "no_changes" };
      }

      // Step 4: push (credential lease + non-fast-forward replay)
      const pushed = await pushStep(input, commit.sha);

      // Step 5: finalize (success face)
      await finalizeSuccessStep(input, pushed, source);
      return { status: "synced", commitSha: pushed, attempts: attempt };
    } catch (error) {
      const message = errorMessage(error);
      // Deterministic failures (config, permission, protected branch) will not heal by retrying.
      if (FatalError.is(error) || attempt >= MAX_ATTEMPTS) {
        // Step 5: finalize (failure face, budget spent)
        // A repository that never got provisioned is not "lost work": do not freeze it.
        const { unrecoverable } = await finalizeExhaustedStep(
          input,
          projectId,
          message,
          !isProvisionBlockedMessage(message),
        );
        await releaseTurnLockStep(input);
        return { status: "error", error: message, unrecoverable };
      }
      // Step 5: finalize (failure face, retry): record why, give the lease back, back off, re-claim.
      await recordAttemptFailureStep(input, message);
      await releaseTurnLockStep(input);
      await sleep(`${BACKOFF_SECONDS * attempt}s`);
    }
  }
}

// ---------------------------------------------------------------------------
// Step 1
// ---------------------------------------------------------------------------

async function claimStep(
  input: SyncTurnInput,
  owner: string,
): Promise<
  | { kind: "claimed"; attempt: number; projectId: string }
  | { kind: "skipped"; reason: "not_claimable" | "unbound_session" }
> {
  "use step";
  const context = await getSyncContext(input.sessionId);
  if (!context) return { kind: "skipped", reason: "unbound_session" };
  const task = await claimSyncTask({
    sessionId: input.sessionId,
    runId: input.turnId,
    owner,
    projectId: context.projectId,
    leaseSeconds: LEASE_SECONDS,
    maxAttempts: MAX_ATTEMPTS,
  });
  if (!task) return { kind: "skipped", reason: "not_claimable" };
  return { kind: "claimed", attempt: task.attemptCount, projectId: context.projectId };
}

async function requireReadyContext(sessionId: string): Promise<ReadyContext> {
  const context = await getSyncContext(sessionId);
  if (!context) throw new PersistenceError(`Session ${sessionId} is not bound to a project.`, "fatal");
  if (context.provisionStatus === "pending") {
    // Provisioning is still running; the attempt loop will come back.
    throw new PersistenceError("Repository is still being provisioned.", "retryable", 10_000);
  }
  if (context.provisionStatus === "error" || !context.cloneUrl) {
    throw new PersistenceError(`${PROVISION_BLOCKED_PREFIX}; nothing to push to.`, "fatal");
  }
  return { ...context, cloneUrl: context.cloneUrl };
}

/** Platform-org repositories use the app token; BYO repositories the owner's installation token. */
const tokenGetter = (context: Pick<SyncContext, "projectId" | "owner">) => () =>
  getProjectGithubToken(
    { projectId: context.projectId, owner: context.owner },
    { forceRefresh: getStepMetadata().attempt > 1 },
  );

// ---------------------------------------------------------------------------
// Step 2
// ---------------------------------------------------------------------------

/** Reconcile to "sandbox-ready": alive -> attach, gone -> rebuild and hydrate from the remote head. */
async function attachSandboxStep(input: SyncTurnInput): Promise<"attached" | "rebuilt"> {
  "use step";
  try {
    const context = await requireReadyContext(input.sessionId);
    const { sandbox, state } = await reconcileSandbox(input.sessionId);
    if (state === "rebuilt" && context.headSha) {
      await hydrateWorkspace(sandbox, {
        cloneUrl: context.cloneUrl,
        branch: context.branch,
        getToken: tokenGetter(context),
      });
    }
    return state;
  } catch (error) {
    rethrowForWorkflow(error);
  }
}

// ---------------------------------------------------------------------------
// Step 3
// ---------------------------------------------------------------------------

async function commitStep(
  input: SyncTurnInput,
): Promise<{ kind: "no_changes" } | { kind: "commit"; sha: string }> {
  "use step";
  try {
    const context = await requireReadyContext(input.sessionId);
    const task = await getSyncTask(input.sessionId, input.turnId);
    if (!task) throw new PersistenceError("Sync task row is missing.", "fatal");

    const sandbox = await attachSandbox(input.sessionId);

    // Idempotency credential: a commit already recorded for this task is only re-pushed.
    if (task.localCommitSha && (await hasLocalCommit(sandbox, task.localCommitSha))) {
      return { kind: "commit", sha: task.localCommitSha };
    }

    const message = task.commitMessage?.trim() || `agent: ${input.turnId} (${task.outcome})`;
    const result = await snapshotWorkspace(sandbox, {
      cloneUrl: context.cloneUrl,
      branch: context.branch,
      message,
      remoteHeadSha: context.headSha,
      getToken: tokenGetter(context),
    });
    if (result.kind === "commit") {
      // Also covers the half-success case: HEAD != remote head but no recorded credential.
      await setTaskLocalCommit(input.sessionId, input.turnId, result.sha);
    }
    return result;
  } catch (error) {
    rethrowForWorkflow(error);
  }
}

async function releaseTurnLockStep(input: SyncTurnInput): Promise<void> {
  "use step";
  await releaseTurnLock(input.sessionId, input.turnId);
}

async function finalizeNoChangesStep(input: SyncTurnInput): Promise<void> {
  "use step";
  const context = await getSyncContext(input.sessionId);
  if (!context) throw new FatalError(`Session ${input.sessionId} is not bound to a project.`);
  await finalizeNoChanges({
    sessionId: input.sessionId,
    runId: input.turnId,
    projectId: context.projectId,
  });
}

// ---------------------------------------------------------------------------
// Step 4
// ---------------------------------------------------------------------------

/** Returns the SHA that is on the remote afterwards (differs from `sha` after a replay). */
async function pushStep(input: SyncTurnInput, sha: string): Promise<string> {
  "use step";
  try {
    const context = await requireReadyContext(input.sessionId);
    const task = await getSyncTask(input.sessionId, input.turnId);
    const sandbox = await attachSandbox(input.sessionId);
    const token = await tokenGetter(context)();
    return await pushCommit(sandbox, {
      sha,
      branch: context.branch,
      message: task?.commitMessage?.trim() || `agent: ${input.turnId}`,
      token,
    });
  } catch (error) {
    rethrowForWorkflow(error);
  }
}

// ---------------------------------------------------------------------------
// Step 5
// ---------------------------------------------------------------------------

async function finalizeSuccessStep(
  input: SyncTurnInput,
  remoteSha: string,
  source: RevisionSource,
): Promise<void> {
  "use step";
  const context = await getSyncContext(input.sessionId);
  if (!context) throw new FatalError(`Session ${input.sessionId} is not bound to a project.`);
  const task = await getSyncTask(input.sessionId, input.turnId);
  await finalizeSuccess({
    sessionId: input.sessionId,
    runId: input.turnId,
    projectId: context.projectId,
    remoteSha,
    branch: context.branch,
    message: task?.commitMessage?.trim() || `agent: ${input.turnId}`,
    source,
  });
}

async function recordAttemptFailureStep(input: SyncTurnInput, message: string): Promise<void> {
  "use step";
  await recordAttemptFailure({ sessionId: input.sessionId, runId: input.turnId, message });
}

async function finalizeExhaustedStep(
  input: SyncTurnInput,
  projectId: string,
  message: string,
  freeze: boolean,
): Promise<{ unrecoverable: boolean }> {
  "use step";
  return finalizeExhausted({
    sessionId: input.sessionId,
    runId: input.turnId,
    projectId,
    message,
    freeze,
  });
}
