/**
 * Creates the GitHub repository lazily: only once the agent has actually produced code in the
 * session sandbox. (The project row itself is written earlier, at the agent's first code-tool
 * call; see agent/hooks/code-tool-project.ts.)
 *
 * Trigger: a `turn.settled` for a session whose repository does not exist yet (POST
 * /api/internal/workflows/sync-turn -> unbound). Pure Q&A, and turns that failed before writing
 * anything, find an empty workspace and create no repository.
 *
 * With code present, the first turn's sync task is registered and `provisionProject` starts; its
 * first commit carries that turn's work and message, so that turn needs no `syncTurn` of its own.
 */
import { errorMessage, rethrowForWorkflow } from "../lib/persistence/errors";
import { ensureProjectForSession } from "../lib/persistence/provision";
import { triggerTurnSync } from "../lib/persistence/sync-trigger";
import type { SyncOutcome } from "../lib/persistence/store";
import { probeWorkspace, type WorkspaceProbe } from "../lib/persistence/workspace";

export type BootstrapProjectInput = {
  sessionId: string;
  turnId: string;
  outcome: SyncOutcome;
  /** First line of the user's message for this turn. */
  title: string;
};

export type BootstrapProjectResult =
  | { status: "skipped"; reason: "no_code" }
  | { status: "provisioning"; projectId: string }
  | { status: "synced_by_existing_project"; projectId: string };

export async function bootstrapProject(
  input: BootstrapProjectInput,
): Promise<BootstrapProjectResult> {
  "use workflow";

  const probe = await probeWorkspaceStep(input.sessionId);
  if (!probe.hasCode) return { status: "skipped", reason: "no_code" };
  return bindProjectStep(input, probe.nameHint);
}

async function probeWorkspaceStep(sessionId: string): Promise<WorkspaceProbe> {
  "use step";
  try {
    return await probeWorkspace(sessionId);
  } catch (error) {
    rethrowForWorkflow(error);
  }
}

async function bindProjectStep(
  input: BootstrapProjectInput,
  nameHint: string | null,
): Promise<BootstrapProjectResult> {
  "use step";
  try {
    const result = await ensureProjectForSession({
      sessionId: input.sessionId,
      title: input.title.trim() || "Untitled project",
      nameHint,
      firstTurn: { runId: input.turnId, outcome: input.outcome, title: input.title },
    });
    if (result.state !== "existing") return { status: "provisioning", projectId: result.projectId };

    // Another turn bound the session while this run was probing: this turn is a normal sync.
    await triggerTurnSync({
      sessionId: input.sessionId,
      turnId: input.turnId,
      outcome: input.outcome,
      title: input.title,
    });
    return { status: "synced_by_existing_project", projectId: result.projectId };
  } catch (error) {
    console.error("[bootstrapProject] failed", errorMessage(error));
    rethrowForWorkflow(error);
  }
}
