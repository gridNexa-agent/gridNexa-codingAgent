import { start } from "workflow/api";
import { HookConflictError } from "workflow/errors";

import { provisionProject } from "../../workflows/provision-project";
import { githubOrg } from "./github";
import {
  createProjectWithSession,
  enqueueSyncTask,
  getSyncContext,
  renameRepositoryBeforeProvision,
  setProvisionRunId,
  type SyncContext,
  type SyncOutcome,
} from "./store";
import { sessionSandboxName } from "./workspace";

export type EnsureProjectResult = {
  projectId: string;
  /**
   * "created": new rows (and provisioning, when requested). "provisioning_started": the session
   * was already bound but had no repository yet. "existing": nothing new was started.
   */
  state: "created" | "provisioning_started" | "existing";
  runId?: string;
  /** True when a workflow run was already alive for this project. */
  duplicate?: boolean;
};

async function startProvisioning(projectId: string, sessionId: string) {
  try {
    const run = await start(provisionProject, [{ projectId, sessionId }], {
      experimental_hook: { token: `provision:${projectId}` },
    });
    await setProvisionRunId(projectId, run.runId);
    return { runId: run.runId, duplicate: false };
  } catch (error) {
    if (HookConflictError.is(error)) return { runId: error.conflictingRunId, duplicate: true };
    throw error;
  }
}

/**
 * Two separate moments, deliberately:
 *
 * 1. `provision: false`  - the agent's first code-tool call: write user/project/repository/session
 *    rows only. Nothing is created on GitHub and no workflow starts.
 * 2. `provision: true`   - a turn ended and the workspace really contains code: create the GitHub
 *    repository and push (`provisionProject`). `firstTurn`'s sync task is registered first, so the
 *    first commit carries that turn's message and closes the task.
 *
 * Idempotent per session. A bound session whose provisioning failed gets it started again.
 */
export async function ensureProjectForSession(input: {
  sessionId: string;
  title: string;
  externalKey?: string;
  /** Repository owner for the new rows; defaults to the platform org (GITHUB_ORG). GitHub BYO passes the user's login. */
  owner?: string;
  nameHint?: string | null;
  /** Default true. */
  provision?: boolean;
  firstTurn?: { runId: string; outcome: SyncOutcome; title: string };
}): Promise<EnsureProjectResult> {
  const provision = input.provision ?? true;

  const existing = await getSyncContext(input.sessionId);
  if (existing) return advanceExisting(existing, input, provision);

  let created;
  try {
    created = await createProjectWithSession({
      externalKey: input.externalKey?.trim() || "local-dev",
      title: input.title,
      owner: input.owner ?? githubOrg(),
      sessionId: input.sessionId,
      sandboxName: sessionSandboxName(input.sessionId),
      nameHint: input.nameHint,
    });
  } catch (error) {
    // Two requests for the same new session raced: the loser finds the winner's rows.
    const raced = await getSyncContext(input.sessionId);
    if (raced) return advanceExisting(raced, input, provision);
    throw error;
  }

  if (!provision) return { projectId: created.projectId, state: "created" };

  await registerFirstTurn(created.projectId, created.userId, input);
  const run = await startProvisioning(created.projectId, input.sessionId);
  return { projectId: created.projectId, state: "created", ...run };
}

async function registerFirstTurn(
  projectId: string,
  userId: string,
  input: { sessionId: string; firstTurn?: { runId: string; outcome: SyncOutcome; title: string } },
) {
  if (!input.firstTurn) return;
  await enqueueSyncTask({
    sessionId: input.sessionId,
    runId: input.firstTurn.runId,
    userId,
    projectId,
    outcome: input.firstTurn.outcome,
    title: input.firstTurn.title,
  });
}

async function advanceExisting(
  context: SyncContext,
  input: {
    sessionId: string;
    nameHint?: string | null;
    firstTurn?: { runId: string; outcome: SyncOutcome; title: string };
  },
  provision: boolean,
): Promise<EnsureProjectResult> {
  const { projectId } = context;

  // Project row exists (first code-tool call) but no repository yet: this is the moment to build it.
  if (provision && context.provisionStatus === "pending" && !context.provisionStarted) {
    await renameRepositoryBeforeProvision(projectId, input.nameHint ?? null);
    await registerFirstTurn(projectId, context.userId, input);
    const run = await startProvisioning(projectId, input.sessionId);
    return { projectId, state: "provisioning_started", ...run };
  }

  if (provision && context.provisionStatus === "error") {
    const run = await startProvisioning(projectId, input.sessionId);
    return { projectId, state: "existing", ...run };
  }
  return { projectId, state: "existing" };
}
