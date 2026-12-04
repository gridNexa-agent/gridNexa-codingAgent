/**
 * Project initialization: create the GitHub repository, push the first commit from the session
 * sandbox, and verify the project <-> session binding.
 *
 * Trigger: POST /api/internal/projects. That request already wrote (one transaction) the user,
 * project, project_repositories (provision_status = 'pending') and the primary `sessions` row with
 * its sandbox name. Every step is idempotent, so Workflow retries and re-starts are safe.
 * Outcome is visible in project_repositories.provision_status ('ready' | 'error' + provision_error).
 *
 * Step 1 ensureRepository   - private repo `<org>/<slug>-<hash>` through the GitHub App token.
 * Step 2 seedInitialCommit  - first commit from the sandbox workspace (or the template), push main;
 *                             turns that already ended are linked to it.
 * Step 3 bindSession        - verify sessions.sandbox_name / project binding.
 */
import { FatalError, getStepMetadata } from "workflow";

import { errorMessage, rethrowForWorkflow } from "../lib/persistence/errors";
import {
  ensureOrgRepo,
  getExistingRepo,
  getProjectGithubToken,
  isByoOwner,
} from "../lib/persistence/github";
import {
  getPendingSyncTasks,
  getProvisionState,
  linkPendingTasksToSeed,
  markProvisionError,
  markProvisionReady,
  saveRepositoryFacts,
  verifySessionBinding,
} from "../lib/persistence/store";
import {
  reconcileSandbox,
  seedInitialCommit,
  sessionSandboxName,
} from "../lib/persistence/workspace";

export type ProvisionProjectInput = { projectId: string; sessionId: string };

export type ProvisionProjectResult = {
  status: "ready";
  htmlUrl: string;
  headSha: string;
};

export async function provisionProject(
  input: ProvisionProjectInput,
): Promise<ProvisionProjectResult> {
  "use workflow";

  try {
    const repository = await ensureRepositoryStep(input);
    const headSha = await seedInitialCommitStep(input, repository);
    await bindSessionStep(input);
    return { status: "ready", htmlUrl: repository.htmlUrl, headSha };
  } catch (error) {
    // Surfaced on the row; a re-run of the workflow re-enters every step safely.
    await markErrorStep(input.projectId, errorMessage(error));
    throw error;
  }
}

type RepositoryFacts = { htmlUrl: string; cloneUrl: string; branch: string };

// ---------------------------------------------------------------------------
// Step 1
// ---------------------------------------------------------------------------

async function ensureRepositoryStep(input: ProvisionProjectInput): Promise<RepositoryFacts> {
  "use step";
  try {
    const state = await getProvisionState(input.projectId);
    if (!state) throw new FatalError(`Project ${input.projectId} has no repository row.`);

    // Re-entry safe: already provisioned -> nothing to do.
    if (state.provisionStatus === "ready" && state.cloneUrl && state.htmlUrl) {
      return { htmlUrl: state.htmlUrl, cloneUrl: state.cloneUrl, branch: state.branch };
    }

    const token = await getProjectGithubToken(
      { projectId: input.projectId, owner: state.owner },
      { forceRefresh: getStepMetadata().attempt > 1 },
    );
    // BYO: the user's own, already existing repository (linked beforehand). Platform org:
    // ensureOrgRepo looks the name up first and only creates when absent; the UNIQUE
    // (github_owner, github_repo) constraint is the DB-side backstop.
    const repo = isByoOwner(state.owner)
      ? await getExistingRepo(token, { owner: state.owner, repo: state.repo })
      : await ensureOrgRepo(token, {
          owner: state.owner,
          repo: state.repo,
          visibility: state.visibility,
          description: `GridNexa project: ${state.title}`.slice(0, 300),
        });
    await saveRepositoryFacts({
      projectId: input.projectId,
      htmlUrl: repo.htmlUrl,
      cloneUrl: repo.cloneUrl,
    });
    return { htmlUrl: repo.htmlUrl, cloneUrl: repo.cloneUrl, branch: repo.defaultBranch };
  } catch (error) {
    rethrowForWorkflow(error);
  }
}

// ---------------------------------------------------------------------------
// Step 2
// ---------------------------------------------------------------------------

async function seedInitialCommitStep(
  input: ProvisionProjectInput,
  repository: RepositoryFacts,
): Promise<string> {
  "use step";
  try {
    const state = await getProvisionState(input.projectId);
    if (!state) throw new FatalError(`Project ${input.projectId} has no repository row.`);
    if (state.provisionStatus === "ready" && state.headSha) return state.headSha;

    // Turns that already ended in this sandbox: their work goes into the first commit.
    const pending = await getPendingSyncTasks(input.sessionId);
    // Sandbox already there -> attach; otherwise create it under the session's sandbox name.
    const { sandbox } = await reconcileSandbox(input.sessionId);
    const seed = await seedInitialCommit(sandbox, {
      cloneUrl: repository.cloneUrl,
      branch: repository.branch,
      title: state.title,
      // One ended turn -> its message names the commit; several -> the generic initial message.
      message: pending.length === 1 ? pending[0].commitMessage : null,
      getToken: () =>
        getProjectGithubToken(
          { projectId: input.projectId, owner: state.owner },
          { forceRefresh: getStepMetadata().attempt > 1 },
        ),
    });
    if (pending.length > 0) {
      await linkPendingTasksToSeed({
        sessionId: input.sessionId,
        projectId: input.projectId,
        sha: seed.sha,
        branch: repository.branch,
        message: seed.message,
      });
    }
    await markProvisionReady({ projectId: input.projectId, headSha: seed.sha });
    return seed.sha;
  } catch (error) {
    rethrowForWorkflow(error);
  }
}

// ---------------------------------------------------------------------------
// Step 3
// ---------------------------------------------------------------------------

async function bindSessionStep(input: ProvisionProjectInput): Promise<void> {
  "use step";
  const result = await verifySessionBinding({
    projectId: input.projectId,
    sessionId: input.sessionId,
    sandboxName: sessionSandboxName(input.sessionId),
  });
  if (!result.ok) throw new FatalError(`Session binding check failed: ${result.reason}`);
}

async function markErrorStep(projectId: string, message: string): Promise<void> {
  "use step";
  await markProvisionError(projectId, message);
}
