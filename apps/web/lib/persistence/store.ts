import { getSql } from "../db/client";

/** Every write here is idempotent or fenced by a CAS RPC: Workflow steps run at least once. */

// ---------------------------------------------------------------------------
// Projects / provisioning
// ---------------------------------------------------------------------------

export type ProvisionState = {
  projectId: string;
  userId: string;
  title: string;
  owner: string;
  repo: string;
  branch: string;
  visibility: "private" | "public";
  provisionStatus: "pending" | "ready" | "error";
  cloneUrl: string | null;
  htmlUrl: string | null;
  headSha: string | null;
};

function rawSlug(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
}

/**
 * GitHub names are ASCII only, so a non-Latin title (e.g. Chinese) yields nothing useful. Fall
 * back to what the agent actually built (project directory / package name), then to "project".
 */
export function pickBaseSlug(title: string, hint?: string | null): string {
  const fromTitle = rawSlug(title);
  if (fromTitle.length >= 3) return fromTitle;
  const fromHint = hint ? rawSlug(hint) : "";
  if (fromHint.length >= 2) return fromHint;
  return fromTitle || "project";
}

/**
 * One transaction writes everything the workflows rely on: user, project, repository row
 * (provision_status = 'pending') and the primary session binding (with its sandbox name).
 * Repository name is `<slug>-<project hash>`; UNIQUE (github_owner, github_repo) backs it up.
 */
export async function createProjectWithSession(input: {
  externalKey: string;
  title: string;
  owner: string;
  sessionId: string;
  sandboxName: string;
  /** Used for the repository name when the title has no ASCII letters. */
  nameHint?: string | null;
}): Promise<{ projectId: string; userId: string; owner: string; repo: string }> {
  const sql = getSql();
  return sql.begin(async (tx) => {
    const [user] = await tx<{ id: string }[]>`
      insert into public.users (external_key)
      values (${input.externalKey})
      on conflict (external_key) do update set external_key = excluded.external_key
      returning id`;

    const base = pickBaseSlug(input.title, input.nameHint);
    let project: { id: string } | undefined;
    for (let attempt = 0; attempt < 5 && !project; attempt += 1) {
      const slug = attempt === 0 ? base : `${base}-${crypto.randomUUID().slice(0, 4)}`;
      [project] = await tx<{ id: string }[]>`
        insert into public.projects (user_id, title, slug)
        values (${user.id}, ${input.title}, ${slug})
        on conflict (user_id, slug) do nothing
        returning id`;
    }
    if (!project) throw new Error("Could not allocate a unique project slug.");

    const repo = `${base}-${project.id.replaceAll("-", "").slice(0, 8)}`;
    await tx`
      insert into public.project_repositories (project_id, github_owner, github_repo)
      values (${project.id}, ${input.owner}, ${repo})`;

    // Unique index sessions_one_primary_per_project makes a second primary impossible.
    await tx`
      insert into public.sessions (eve_session_id, project_id, user_id, role, sandbox_name)
      values (${input.sessionId}, ${project.id}, ${user.id}, 'primary', ${input.sandboxName})`;

    return { projectId: project.id, userId: user.id, owner: input.owner, repo };
  });
}

/**
 * The project row is written at the agent's first code-tool call, before anything is built, so
 * the repository name may have been derived from a title with no usable letters. Right before the
 * GitHub repository is created, rename it from what the agent actually built. No-op once a
 * provisioning run has started or the repository exists.
 */
export async function renameRepositoryBeforeProvision(
  projectId: string,
  nameHint: string | null,
): Promise<void> {
  const sql = getSql();
  await sql.begin(async (tx) => {
    const [row] = await tx<{ title: string; clone_url: string | null; run: string | null }[]>`
      select p.title, r.clone_url, r.provision_workflow_run_id as run
      from public.project_repositories r
      join public.projects p on p.id = r.project_id
      where r.project_id = ${projectId}
      for update of r`;
    if (!row || row.clone_url || row.run) return;
    const base = pickBaseSlug(row.title, nameHint);
    const repo = `${base}-${projectId.replaceAll("-", "").slice(0, 8)}`;
    await tx`update public.project_repositories set github_repo = ${repo} where project_id = ${projectId}`;
    await tx`
      update public.projects p set slug = ${base}
      where p.id = ${projectId}
        and not exists (
          select 1 from public.projects o
          where o.user_id = p.user_id and o.slug = ${base} and o.id <> p.id)`;
  });
}

export type LinkRepositoryResult =
  | { ok: true; projectId: string }
  | {
      ok: false;
      reason: "not_found" | "already_provisioned" | "provisioning_in_progress" | "repository_in_use";
    };

/**
 * GitHub BYO: points a session's project at a repository the user owns. Only allowed until the
 * project is provisioned (nothing pushed, no provisioning run alive); a provisioned project is
 * never silently moved. Linking again before then (e.g. picking another repository) is fine. The repository must be empty: the first commit is a
 * plain push of the sandbox workspace. `sessions.user_id` fences the caller to its own project.
 */
export async function linkProjectRepository(input: {
  sessionId: string;
  userId: string;
  owner: string;
  repo: string;
  branch: string;
  htmlUrl: string;
  cloneUrl: string;
  visibility: "private" | "public";
}): Promise<LinkRepositoryResult> {
  const sql = getSql();
  return sql.begin(async (tx) => {
    const [row] = await tx<
      {
        project_id: string;
        provision_status: "pending" | "ready" | "error";
        run: string | null;
      }[]
    >`
      select r.project_id, r.provision_status, r.provision_workflow_run_id as run
      from public.sessions s
      join public.project_repositories r on r.project_id = s.project_id
      where s.eve_session_id = ${input.sessionId} and s.user_id = ${input.userId}
      for update of r`;
    if (!row) return { ok: false as const, reason: "not_found" as const };

    if (row.provision_status === "ready") {
      return { ok: false as const, reason: "already_provisioned" as const };
    }
    // A pending project with a run id is being provisioned right now; an errored one is idle.
    if (row.provision_status === "pending" && row.run) {
      return { ok: false as const, reason: "provisioning_in_progress" as const };
    }

    try {
      // Savepoint: a unique violation must not abort the whole transaction state.
      await tx.savepoint(async (sp) => {
        await sp`
          update public.project_repositories
          set github_owner = ${input.owner}, github_repo = ${input.repo},
              default_branch = ${input.branch}, visibility = ${input.visibility},
              html_url = ${input.htmlUrl}, clone_url = ${input.cloneUrl},
              provision_status = 'pending', provision_error = null,
              provision_workflow_run_id = null
          where project_id = ${row.project_id}`;
      });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") {
        return { ok: false as const, reason: "repository_in_use" as const };
      }
      throw error;
    }
    return { ok: true as const, projectId: row.project_id };
  });
}

export async function setProvisionRunId(projectId: string, runId: string): Promise<void> {
  await getSql()`
    update public.project_repositories
    set provision_workflow_run_id = ${runId}
    where project_id = ${projectId}`;
}

export async function getProvisionState(projectId: string): Promise<ProvisionState | null> {
  const [row] = await getSql()<
    {
      project_id: string;
      user_id: string;
      title: string;
      github_owner: string;
      github_repo: string;
      default_branch: string;
      visibility: "private" | "public";
      provision_status: "pending" | "ready" | "error";
      clone_url: string | null;
      html_url: string | null;
      head_sha: string | null;
    }[]
  >`
    select r.project_id, p.user_id, p.title, r.github_owner, r.github_repo, r.default_branch,
           r.visibility, r.provision_status, r.clone_url, r.html_url, r.head_sha
    from public.project_repositories r
    join public.projects p on p.id = r.project_id
    where r.project_id = ${projectId}`;
  if (!row) return null;
  return {
    projectId: row.project_id,
    userId: row.user_id,
    title: row.title,
    owner: row.github_owner,
    repo: row.github_repo,
    branch: row.default_branch,
    visibility: row.visibility,
    provisionStatus: row.provision_status,
    cloneUrl: row.clone_url,
    htmlUrl: row.html_url,
    headSha: row.head_sha,
  };
}

/** Records the repository facts right after GitHub confirmed it exists (still 'pending'). */
export async function saveRepositoryFacts(input: {
  projectId: string;
  htmlUrl: string;
  cloneUrl: string;
}): Promise<void> {
  await getSql()`
    update public.project_repositories
    set html_url = ${input.htmlUrl}, clone_url = ${input.cloneUrl}
    where project_id = ${input.projectId}`;
}

export async function markProvisionReady(input: {
  projectId: string;
  headSha: string;
}): Promise<void> {
  await getSql()`
    update public.project_repositories
    set provision_status = 'ready', provision_error = null,
        head_sha = coalesce(head_sha, ${input.headSha})
    where project_id = ${input.projectId}`;
}

export async function markProvisionError(projectId: string, message: string): Promise<void> {
  await getSql()`
    update public.project_repositories
    set provision_status = 'error', provision_error = ${message.slice(0, 1000)}
    where project_id = ${projectId} and provision_status <> 'ready'`;
}

/**
 * provisionProject step 3: the binding is written by the creation transaction, so this only
 * verifies it and makes sure sessions.sandbox_name follows the naming convention.
 */
export async function verifySessionBinding(input: {
  projectId: string;
  sessionId: string;
  sandboxName: string;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const sql = getSql();
  const [session] = await sql<
    { project_id: string; role: string; sandbox_name: string | null }[]
  >`
    select project_id, role, sandbox_name from public.sessions
    where eve_session_id = ${input.sessionId}`;
  if (!session) return { ok: false, reason: `session ${input.sessionId} has no sessions row` };
  if (session.project_id !== input.projectId) {
    return { ok: false, reason: `session ${input.sessionId} is bound to another project` };
  }
  if (session.role !== "primary") {
    return { ok: false, reason: `session ${input.sessionId} is not the primary writer` };
  }
  if (session.sandbox_name !== input.sandboxName) {
    await sql`
      update public.sessions set sandbox_name = ${input.sandboxName}
      where eve_session_id = ${input.sessionId}`;
  }
  return { ok: true };
}

export async function getProjectStatus(projectId: string) {
  const [row] = await getSql()<
    {
      project_id: string;
      title: string;
      github_owner: string;
      github_repo: string;
      html_url: string | null;
      head_sha: string | null;
      provision_status: string;
      provision_error: string | null;
      provision_workflow_run_id: string | null;
      sync_status: string;
      sync_error: string | null;
      unrecoverable: boolean;
    }[]
  >`
    select r.project_id, p.title, r.github_owner, r.github_repo, r.html_url, r.head_sha,
           r.provision_status, r.provision_error, r.provision_workflow_run_id,
           r.sync_status, r.sync_error, r.unrecoverable
    from public.project_repositories r
    join public.projects p on p.id = r.project_id
    where r.project_id = ${projectId}`;
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Turn sync
// ---------------------------------------------------------------------------

export type SyncContext = {
  sessionId: string;
  projectId: string;
  userId: string;
  owner: string;
  repo: string;
  branch: string;
  cloneUrl: string | null;
  /** Last head SHA known to be on the remote. */
  headSha: string | null;
  provisionStatus: "pending" | "ready" | "error";
  /** `provisionProject` has been started at least once (a workflow run id is recorded). */
  provisionStarted: boolean;
  unrecoverable: boolean;
};

/** Null when the Eve session is not bound to a project (no `sessions` row). */
export async function getSyncContext(sessionId: string): Promise<SyncContext | null> {
  const [row] = await getSql()<
    {
      eve_session_id: string;
      project_id: string;
      user_id: string;
      github_owner: string;
      github_repo: string;
      default_branch: string;
      clone_url: string | null;
      head_sha: string | null;
      provision_status: "pending" | "ready" | "error";
      provision_started: boolean;
      unrecoverable: boolean;
    }[]
  >`
    select s.eve_session_id, s.project_id, s.user_id, r.github_owner, r.github_repo,
           r.default_branch, r.clone_url, r.head_sha, r.provision_status,
           (r.provision_workflow_run_id is not null) as provision_started, r.unrecoverable
    from public.sessions s
    join public.project_repositories r on r.project_id = s.project_id
    where s.eve_session_id = ${sessionId}`;
  if (!row) return null;
  return {
    sessionId: row.eve_session_id,
    projectId: row.project_id,
    userId: row.user_id,
    owner: row.github_owner,
    repo: row.github_repo,
    branch: row.default_branch,
    cloneUrl: row.clone_url,
    headSha: row.head_sha,
    provisionStatus: row.provision_status,
    provisionStarted: row.provision_started,
    unrecoverable: row.unrecoverable,
  };
}

export type SyncOutcome = "completed" | "failed" | "cancelled";
export type RevisionSource = "turn_end" | "manual_save";

export type SyncTask = {
  sessionId: string;
  runId: string;
  outcome: SyncOutcome;
  status: "pending" | "syncing" | "synced" | "no_changes" | "error" | "conflict";
  commitMessage: string | null;
  localCommitSha: string | null;
  remoteSha: string | null;
  attemptCount: number;
};

type SyncTaskRow = {
  session_id: string;
  run_id: string;
  outcome: SyncOutcome;
  status: SyncTask["status"];
  commit_message: string | null;
  local_commit_sha: string | null;
  remote_sha: string | null;
  attempt_count: number;
};

function toTask(row: SyncTaskRow): SyncTask {
  return {
    sessionId: row.session_id,
    runId: row.run_id,
    outcome: row.outcome,
    status: row.status,
    commitMessage: row.commit_message,
    localCommitSha: row.local_commit_sha,
    remoteSha: row.remote_sha,
    attemptCount: row.attempt_count,
  };
}

/** Registers the turn's checkpoint (run_id = Eve turn id). Safe to call repeatedly. */
export async function enqueueSyncTask(input: {
  sessionId: string;
  runId: string;
  userId: string;
  projectId: string;
  outcome: SyncOutcome;
  title: string;
}): Promise<void> {
  const sql = getSql();
  // `turn-N: <title> / Outcome: <outcome>`, N = ordinal of this checkpoint within the session.
  const [{ count }] = await sql<{ count: string }[]>`
    select count(*)::text as count from public.git_sync_tasks where session_id = ${input.sessionId}`;
  const title = input.title.replace(/\s+/g, " ").trim() || "agent turn";
  const message = `turn-${Number(count) + 1}: ${title} / Outcome: ${input.outcome}`;
  await sql`
    insert into public.git_sync_tasks (session_id, run_id, user_id, outcome, commit_message)
    values (${input.sessionId}, ${input.runId}, ${input.userId}, ${input.outcome}, ${message})
    on conflict (session_id, run_id) do nothing`;
  await sql`
    update public.project_repositories
    set sync_status = 'queued'
    where project_id = ${input.projectId} and sync_status in ('idle', 'synced', 'error')`;
}

export async function setSyncTaskWorkflowRun(
  sessionId: string,
  runId: string,
  workflowRunId: string,
): Promise<void> {
  await getSql()`
    update public.git_sync_tasks
    set workflow_run_id = ${workflowRunId}
    where session_id = ${sessionId} and run_id = ${runId}`;
}

export async function getSyncTask(sessionId: string, runId: string): Promise<SyncTask | null> {
  const [row] = await getSql()<SyncTaskRow[]>`
    select session_id, run_id, outcome, status, commit_message, local_commit_sha, remote_sha, attempt_count
    from public.git_sync_tasks
    where session_id = ${sessionId} and run_id = ${runId}`;
  return row ? toTask(row) : null;
}

/**
 * Step 1: atomic lease claim (conditional UPDATE inside the RPC). Null means "exit normally":
 * the task is terminal, leased by another owner, out of attempts, or the repo is unrecoverable.
 * On success the task is `syncing` with attempt_count + 1 and a lease.
 */
export async function claimSyncTask(input: {
  sessionId: string;
  runId: string;
  owner: string;
  projectId: string;
  leaseSeconds: number;
  maxAttempts: number;
}): Promise<SyncTask | null> {
  const sql = getSql();
  const [row] = await sql<SyncTaskRow[]>`
    select session_id, run_id, outcome, status, commit_message, local_commit_sha, remote_sha, attempt_count
    from public.cas_claim_sync_task(
      ${input.sessionId}, ${input.runId}, ${input.owner}, ${input.leaseSeconds}, ${input.maxAttempts})`;
  if (!row) return null;
  await sql`
    update public.project_repositories set sync_status = 'syncing'
    where project_id = ${input.projectId}`;
  return toTask(row);
}

/** Step 3 idempotency credential: once stored, retries only push, never commit again. */
export async function setTaskLocalCommit(
  sessionId: string,
  runId: string,
  sha: string,
): Promise<void> {
  await getSql()`
    update public.git_sync_tasks set local_commit_sha = ${sha}
    where session_id = ${sessionId} and run_id = ${runId}`;
}

/** Step 3: nothing changed. Releases the lease and ends the task. */
export async function finalizeNoChanges(input: {
  sessionId: string;
  runId: string;
  projectId: string;
}): Promise<void> {
  const sql = getSql();
  await sql.begin(async (tx) => {
    await tx`
      update public.git_sync_tasks
      set status = 'no_changes', last_error = null, lease_owner = null, lease_expires_at = null
      where session_id = ${input.sessionId} and run_id = ${input.runId}`;
    await tx`
      update public.project_repositories
      set sync_status = 'synced', sync_error = null
      where project_id = ${input.projectId}`;
  });
}

/** Step 5 success face: task + repository + revision fact in ONE transaction. */
export async function finalizeSuccess(input: {
  sessionId: string;
  runId: string;
  projectId: string;
  remoteSha: string;
  branch: string;
  message: string;
  source: RevisionSource;
}): Promise<void> {
  const sql = getSql();
  await sql.begin(async (tx) => {
    await tx`
      update public.git_sync_tasks
      set status = 'synced', remote_sha = ${input.remoteSha}, last_error = null,
          lease_owner = null, lease_expires_at = null
      where session_id = ${input.sessionId} and run_id = ${input.runId}`;
    await tx`
      update public.project_repositories
      set head_sha = ${input.remoteSha}, sync_status = 'synced', sync_error = null
      where project_id = ${input.projectId}`;
    await tx`
      insert into public.project_revisions (project_id, eve_session_id, commit_sha, branch, message, source)
      values (${input.projectId}, ${input.sessionId}, ${input.remoteSha}, ${input.branch},
              ${input.message}, ${input.source})
      on conflict (project_id, commit_sha) do nothing`;
  });
}

/**
 * Step 5 failure face, attempt_count < max: remember why, give the lease back and leave the task
 * claimable (`pending`). local_commit_sha is kept, so the next attempt resumes from the credential.
 */
export async function recordAttemptFailure(input: {
  sessionId: string;
  runId: string;
  message: string;
}): Promise<void> {
  await getSql()`
    update public.git_sync_tasks
    set status = 'pending', last_error = ${input.message.slice(0, 1000)},
        lease_owner = null, lease_expires_at = null
    where session_id = ${input.sessionId} and run_id = ${input.runId}
      and status not in ('synced', 'no_changes')`;
}

/**
 * Step 5 failure face, attempt_count >= max (or a non-retryable error): the task and the
 * repository both surface the error, and the repository is evaluated for `unrecoverable`.
 * `unrecoverable` blocks cas_claim_turn and cas_claim_sync_task, so no further writes pile up
 * on top of work that could not be persisted. An operator clears it after fixing the cause.
 */
export async function finalizeExhausted(input: {
  sessionId: string;
  runId: string;
  projectId: string;
  message: string;
  /** False when the failure is not about lost work (e.g. repository never provisioned). */
  freeze?: boolean;
}): Promise<{ unrecoverable: boolean }> {
  const sql = getSql();
  const message = input.message.slice(0, 1000);
  const unrecoverable = (input.freeze ?? true) && evaluateUnrecoverable();
  await sql.begin(async (tx) => {
    await tx`
      update public.git_sync_tasks
      set status = 'error', last_error = ${message}, lease_owner = null, lease_expires_at = null
      where session_id = ${input.sessionId} and run_id = ${input.runId}
        and status not in ('synced', 'no_changes')`;
    await tx`
      update public.project_repositories
      set sync_status = 'error', sync_error = ${message},
          unrecoverable = unrecoverable or ${unrecoverable}
      where project_id = ${input.projectId}`;
  });
  return { unrecoverable };
}

/**
 * Persistence that failed its whole retry budget leaves sandbox-only work behind. Letting more
 * turns edit on top would only grow what is lost if the sandbox disappears, so the repository is
 * frozen until someone resolves it. Kept as a function so the policy can become conditional.
 */
function evaluateUnrecoverable(): boolean {
  return true;
}

/**
 * Releases the turn write lock via the fenced CAS RPC. No-op when this turn no longer owns the
 * lock (already released, or no lock was ever claimed). Returns whether the lock was released.
 */
export async function releaseTurnLock(sessionId: string, turnId: string): Promise<boolean> {
  const sql = getSql();
  const [session] = await sql<{ active_turn_id: string | null; turn_revision: string }[]>`
    select active_turn_id, turn_revision from public.sessions where eve_session_id = ${sessionId}`;
  if (!session || session.active_turn_id !== turnId) return false;
  const released = await sql`
    select 1 from public.cas_release_turn(${sessionId}, ${session.turn_revision}::bigint, ${turnId})`;
  return released.length > 0;
}

// ---------------------------------------------------------------------------
// Read model for the UI (Git tab)
// ---------------------------------------------------------------------------

export type SessionCommit = {
  turnNumber: number;
  runId: string;
  outcome: SyncOutcome;
  status: SyncTask["status"];
  message: string | null;
  /** SHA on the remote once pushed, otherwise the local commit (if any). */
  sha: string | null;
  pushed: boolean;
  attempts: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

export type SessionGitLog = {
  repository: { htmlUrl: string | null; branch: string; owner: string; repo: string } | null;
  syncStatus: string | null;
  syncError: string | null;
  unrecoverable: boolean;
  commits: SessionCommit[];
};

/** One row per turn checkpoint of the session, newest first. */
export async function getSessionGitLog(sessionId: string): Promise<SessionGitLog> {
  const sql = getSql();
  const [repo] = await sql<
    {
      html_url: string | null;
      default_branch: string;
      github_owner: string;
      github_repo: string;
      sync_status: string;
      sync_error: string | null;
      unrecoverable: boolean;
    }[]
  >`
    select r.html_url, r.default_branch, r.github_owner, r.github_repo,
           r.sync_status, r.sync_error, r.unrecoverable
    from public.sessions s
    join public.project_repositories r on r.project_id = s.project_id
    where s.eve_session_id = ${sessionId}`;

  const rows = await sql<
    {
      turn_number: string;
      run_id: string;
      outcome: SyncOutcome;
      status: SyncTask["status"];
      commit_message: string | null;
      local_commit_sha: string | null;
      remote_sha: string | null;
      attempt_count: number;
      last_error: string | null;
      created_at: Date;
      updated_at: Date;
    }[]
  >`
    select row_number() over (order by created_at asc, run_id asc)::text as turn_number,
           run_id, outcome, status, commit_message, local_commit_sha, remote_sha,
           attempt_count, last_error, created_at, updated_at
    from public.git_sync_tasks
    where session_id = ${sessionId}
    order by created_at desc, run_id desc`;

  return {
    repository: repo
      ? {
          htmlUrl: repo.html_url,
          branch: repo.default_branch,
          owner: repo.github_owner,
          repo: repo.github_repo,
        }
      : null,
    syncStatus: repo?.sync_status ?? null,
    syncError: repo?.sync_error ?? null,
    unrecoverable: repo?.unrecoverable ?? false,
    commits: rows.map((row) => ({
      turnNumber: Number(row.turn_number),
      runId: row.run_id,
      outcome: row.outcome,
      status: row.status,
      message: row.commit_message,
      sha: row.remote_sha ?? row.local_commit_sha,
      pushed: row.remote_sha !== null,
      attempts: row.attempt_count,
      error: row.last_error,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    })),
  };
}

// ---------------------------------------------------------------------------
// Provisioning <-> turns
// ---------------------------------------------------------------------------

/** Turns that ended but were never synced (their work is in the sandbox, not on GitHub yet). */
export async function getPendingSyncTasks(
  sessionId: string,
): Promise<{ runId: string; commitMessage: string | null }[]> {
  const rows = await getSql()<{ run_id: string; commit_message: string | null }[]>`
    select run_id, commit_message from public.git_sync_tasks
    where session_id = ${sessionId} and status = 'pending' and remote_sha is null
    order by created_at asc`;
  return rows.map((row) => ({ runId: row.run_id, commitMessage: row.commit_message }));
}

/**
 * The seed commit already contains the work of every turn that ended before provisioning, so those
 * tasks are done at that commit. Idempotent: only still-pending tasks are touched.
 */
export async function linkPendingTasksToSeed(input: {
  sessionId: string;
  projectId: string;
  sha: string;
  branch: string;
  message: string;
}): Promise<number> {
  return getSql().begin(async (tx) => {
    const linked = await tx<{ run_id: string }[]>`
      update public.git_sync_tasks
      set status = 'synced', local_commit_sha = ${input.sha}, remote_sha = ${input.sha},
          last_error = null, lease_owner = null, lease_expires_at = null
      where session_id = ${input.sessionId} and status = 'pending' and remote_sha is null
      returning run_id`;
    if (linked.length === 0) return 0;
    await tx`
      update public.project_repositories
      set sync_status = 'synced', sync_error = null, head_sha = ${input.sha}
      where project_id = ${input.projectId}`;
    await tx`
      insert into public.project_revisions (project_id, eve_session_id, commit_sha, branch, message, source)
      values (${input.projectId}, ${input.sessionId}, ${input.sha}, ${input.branch}, ${input.message}, 'turn_end')
      on conflict (project_id, commit_sha) do nothing`;
    return linked.length;
  });
}
