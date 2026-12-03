import { Sandbox } from "@vercel/sandbox";

import { previewConfig } from "../../config/preview.config";
import { readCommandText } from "../sandbox/command-output";
import { eveVercelSandboxName } from "../sandbox/eve-session-name";
import { PersistenceError } from "./errors";
import { INITIAL_COMMIT_MESSAGE, templateFiles } from "./template";

const WORKSPACE_DIR = previewConfig.workingDirectory;
const AUTHOR_NAME = "GridNexa Agent";
const AUTHOR_EMAIL = "agent@gridnexa.dev";

/** Never commit dependency trees, build output, secrets or Eve's own scratch dir. */
const EXCLUDES = ["node_modules/", "dist/", ".next/", ".env", ".env.*", ".eve/", ".eve-code/", ".DS_Store"];

function authParams() {
  if (process.env.VERCEL_TOKEN && process.env.VERCEL_TEAM_ID && process.env.VERCEL_PROJECT_ID) {
    return {
      teamId: process.env.VERCEL_TEAM_ID,
      projectId: process.env.VERCEL_PROJECT_ID,
      token: process.env.VERCEL_TOKEN,
    };
  }
  return {};
}

// ---------------------------------------------------------------------------
// Sandbox reconcile: alive -> attach, gone -> rebuild
// ---------------------------------------------------------------------------

export function sessionSandboxName(sessionId: string): string {
  return eveVercelSandboxName(sessionId);
}

function httpStatus(error: unknown): number | undefined {
  const withResponse = error as { response?: { status?: number }; status?: number };
  return withResponse.response?.status ?? withResponse.status;
}

export type ReconciledSandbox = {
  sandbox: Sandbox;
  /** "attached": the session sandbox was alive (or resumed). "rebuilt": it was gone and a new one was created. */
  state: "attached" | "rebuilt";
};

/**
 * Drives the session sandbox to "ready". The name follows Eve's naming convention, so the
 * agent's file tools and this code see the same filesystem.
 */
export async function reconcileSandbox(sessionId: string): Promise<ReconciledSandbox> {
  const name = sessionSandboxName(sessionId);
  try {
    const sandbox = await Sandbox.get({ name, resume: true, ...authParams() });
    return { sandbox, state: "attached" };
  } catch (error) {
    if (httpStatus(error) !== 404) {
      throw new PersistenceError(
        `Cannot attach session sandbox ${name}: ${error instanceof Error ? error.message : String(error)}`,
        "retryable",
      );
    }
  }

  try {
    const sandbox = await Sandbox.create({
      name,
      ports: [previewConfig.gatewayPort],
      timeout: previewConfig.timeoutMs,
      ...authParams(),
    });
    return { sandbox, state: "rebuilt" };
  } catch (error) {
    throw new PersistenceError(
      `Cannot rebuild session sandbox ${name}: ${error instanceof Error ? error.message : String(error)}`,
      "retryable",
    );
  }
}

/**
 * Attach-only variant for steps that must see the workspace the turn actually produced. A missing
 * sandbox is never rebuilt here (an empty rebuilt workspace would look like "everything deleted");
 * the failure goes back to the workflow, whose attachSandbox step rebuilds and hydrates.
 */
export async function attachSandbox(sessionId: string): Promise<Sandbox> {
  const name = sessionSandboxName(sessionId);
  try {
    return await Sandbox.get({ name, resume: true, ...authParams() });
  } catch (error) {
    throw new PersistenceError(
      `Session sandbox ${name} is not available: ${error instanceof Error ? error.message : String(error)}`,
      "retryable",
    );
  }
}

// ---------------------------------------------------------------------------
// git plumbing
// ---------------------------------------------------------------------------

type GitResult = { exitCode: number; stdout: string; stderr: string };

async function exec(sandbox: Sandbox, cmd: string, args: string[], cwd: string): Promise<GitResult> {
  const result = await sandbox.runCommand({ cmd, args, cwd });
  return {
    exitCode: result.exitCode,
    stdout: (await readCommandText(result, "stdout")).trim(),
    stderr: (await readCommandText(result, "stderr")).trim(),
  };
}

const git = (sandbox: Sandbox, args: string[]) => exec(sandbox, "git", args, WORKSPACE_DIR);

async function gitOk(sandbox: Sandbox, args: string[], what: string): Promise<GitResult> {
  const result = await git(sandbox, args);
  if (result.exitCode !== 0) {
    throw new PersistenceError(
      `git ${what} failed (${result.exitCode}): ${result.stderr || result.stdout}`.slice(0, 600),
      "retryable",
    );
  }
  return result;
}

/**
 * Lets `git` reach github.com with the App token WITHOUT putting it in the sandbox filesystem or
 * environment: the token only exists in the sandbox network policy as a header the egress proxy
 * adds (same mechanism as the git extension's `brokerGitHubLease`). Always cleared afterwards.
 */
async function withGithubLease<T>(sandbox: Sandbox, token: string, fn: () => Promise<T>): Promise<T> {
  const previous = sandbox.networkPolicy ?? "allow-all";
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  await sandbox.updateNetworkPolicy({
    allow: {
      "*": [],
      "github.com": [{ transform: [{ headers: { authorization: `Basic ${basic}` } }] }],
    },
  });
  try {
    return await fn();
  } finally {
    await sandbox.updateNetworkPolicy(previous).catch((error) => {
      console.error("[persistence] failed to clear GitHub credential lease", error);
    });
  }
}

/** git init + remote + configureAuthor + local excludes. Idempotent. */
async function prepareRepo(sandbox: Sandbox, cloneUrl: string, branch: string): Promise<void> {
  const mkdir = await exec(sandbox, "mkdir", ["-p", WORKSPACE_DIR], "/");
  if (mkdir.exitCode !== 0) {
    throw new PersistenceError(`Cannot create ${WORKSPACE_DIR}: ${mkdir.stderr}`, "retryable");
  }

  if ((await git(sandbox, ["--version"])).exitCode !== 0) {
    throw new PersistenceError("git is not available in the session sandbox.", "fatal");
  }

  // `rev-parse --is-inside-work-tree` is also true in a parent repo, so require .git here.
  const hasGitDir = await exec(sandbox, "test", ["-d", ".git"], WORKSPACE_DIR);
  if (hasGitDir.exitCode !== 0) await gitOk(sandbox, ["init", "-b", branch], "init");

  const origin = await git(sandbox, ["remote", "get-url", "origin"]);
  if (origin.exitCode !== 0) {
    await gitOk(sandbox, ["remote", "add", "origin", cloneUrl], "remote add");
  } else if (origin.stdout !== cloneUrl) {
    await gitOk(sandbox, ["remote", "set-url", "origin", cloneUrl], "remote set-url");
  }

  await gitOk(sandbox, ["config", "user.name", AUTHOR_NAME], "config user.name");
  await gitOk(sandbox, ["config", "user.email", AUTHOR_EMAIL], "config user.email");

  // .git/info/exclude is local to this clone, so the model cannot override it via .gitignore.
  const written = await exec(
    sandbox,
    "sh",
    ["-c", 'mkdir -p .git/info && printf "%s\\n" "$1" > .git/info/exclude', "write", EXCLUDES.join("\n")],
    WORKSPACE_DIR,
  );
  if (written.exitCode !== 0) {
    throw new PersistenceError("Could not write .git/info/exclude in the sandbox.", "retryable");
  }
}

/** Head SHA of `branch` on origin, or null when the remote branch does not exist yet. */
async function remoteHead(sandbox: Sandbox, branch: string): Promise<string | null> {
  const result = await git(sandbox, ["ls-remote", "--heads", "origin", branch]);
  if (result.exitCode !== 0) {
    throw new PersistenceError(`git ls-remote failed: ${result.stderr}`.slice(0, 600), "retryable");
  }
  return result.stdout.split(/\s+/)[0] || null;
}

/** Entries that exist in every Eve sandbox and are never the user's work. */
const TOOLING_ENTRIES = "\\.git|\\.eve-code|\\.eve|\\.DS_Store";

async function hasWorkspaceContent(sandbox: Sandbox): Promise<boolean> {
  const listed = await exec(
    sandbox,
    "sh",
    ["-c", `ls -A | grep -vE '^(${TOOLING_ENTRIES})$' | head -n 1`],
    WORKSPACE_DIR,
  );
  return listed.stdout.length > 0;
}

export type WorkspaceProbe = {
  /** The agent produced files in the session workspace. */
  hasCode: boolean;
  /** Directory / package name of what was built, for naming the repository. */
  nameHint: string | null;
};

/**
 * Has the agent produced code in this session's sandbox yet? A missing sandbox or an empty
 * workspace (pure Q&A, a turn that failed before writing anything) is "no code".
 */
export async function probeWorkspace(sessionId: string): Promise<WorkspaceProbe> {
  const name = sessionSandboxName(sessionId);
  let sandbox: Sandbox;
  try {
    sandbox = await Sandbox.get({ name, resume: true, ...authParams() });
  } catch (error) {
    if (httpStatus(error) === 404) return { hasCode: false, nameHint: null };
    throw new PersistenceError(
      `Cannot inspect session sandbox ${name}: ${error instanceof Error ? error.message : String(error)}`,
      "retryable",
    );
  }
  if (!(await hasWorkspaceContent(sandbox))) return { hasCode: false, nameHint: null };

  // The agent often builds in one subdirectory (e.g. /workspace/snake): that name is a good hint.
  const entries = await exec(
    sandbox,
    "sh",
    ["-c", `ls -A | grep -vE '^(${TOOLING_ENTRIES})$'`],
    WORKSPACE_DIR,
  );
  const names = entries.stdout.split("\n").filter(Boolean);
  if (names.length === 1) {
    const isDir = await exec(sandbox, "test", ["-d", names[0]], WORKSPACE_DIR);
    if (isDir.exitCode === 0) return { hasCode: true, nameHint: names[0] };
  }

  const pkg = await exec(
    sandbox,
    "sh",
    ["-c", `sed -n 's/.*"name": *"\\([^"]*\\)".*/\\1/p' package.json 2>/dev/null | head -n 1`],
    WORKSPACE_DIR,
  );
  const pkgName = pkg.stdout && pkg.stdout !== "session-preview-app" ? pkg.stdout : null;
  return { hasCode: true, nameHint: pkgName };
}

async function writeTemplate(sandbox: Sandbox, title: string): Promise<void> {
  const files = templateFiles(title).map((file) => ({
    path: `${WORKSPACE_DIR}/${file.path}`,
    content: Buffer.from(file.content, "utf-8"),
  }));
  await sandbox.writeFiles(files);
}

// ---------------------------------------------------------------------------
// provisionProject step 2: first push
// ---------------------------------------------------------------------------

export type SeedResult = {
  sha: string;
  /** Subject of the commit that is on the remote (the turn's message when it adopted turn work). */
  message: string;
};

/** Adds the template files (README, .gitignore) the agent did not create itself. */
async function ensureTemplateFiles(sandbox: Sandbox, title: string): Promise<void> {
  for (const file of templateFiles(title)) {
    const present = await exec(sandbox, "test", ["-e", file.path], WORKSPACE_DIR);
    if (present.exitCode === 0) continue;
    await sandbox.writeFiles([
      { path: `${WORKSPACE_DIR}/${file.path}`, content: Buffer.from(file.content, "utf-8") },
    ]);
  }
}

/**
 * provisionProject step 2: makes the first commit and pushes it to an empty GitHub repo.
 * - Sandbox already holds work (the agent's turns): that work IS the first commit. The commit takes
 *   the message of the single ended turn when `message` is given, so history reads like the turns.
 * - Sandbox empty: the template is laid and committed as `chore: initialize project`.
 * Re-entrant: a remote that already has the branch returns its head.
 */
export async function seedInitialCommit(
  sandbox: Sandbox,
  input: {
    cloneUrl: string;
    branch: string;
    title: string;
    message?: string | null;
    getToken: () => Promise<string>;
  },
): Promise<SeedResult> {
  await prepareRepo(sandbox, input.cloneUrl, input.branch);
  const token = await input.getToken();

  return withGithubLease(sandbox, token, async () => {
    const existing = await remoteHead(sandbox, input.branch);
    if (existing) return { sha: existing, message: INITIAL_COMMIT_MESSAGE };

    const head = await git(sandbox, ["rev-parse", "--verify", "HEAD"]);
    if (head.exitCode !== 0) {
      if (await hasWorkspaceContent(sandbox)) {
        await ensureTemplateFiles(sandbox, input.title);
        await gitOk(sandbox, ["add", "-A"], "add");
        const message = input.message?.trim() || INITIAL_COMMIT_MESSAGE;
        await gitOk(sandbox, ["commit", "--allow-empty", "-m", message], "commit");
      } else {
        await writeTemplate(sandbox, input.title);
        await gitOk(sandbox, ["add", "-A"], "add");
        await gitOk(sandbox, ["commit", "--allow-empty", "-m", INITIAL_COMMIT_MESSAGE], "commit");
      }
    }

    const sha = (await gitOk(sandbox, ["rev-parse", "HEAD"], "rev-parse")).stdout;
    const message = (await gitOk(sandbox, ["log", "-1", "--format=%s", sha], "log")).stdout;
    await gitOk(sandbox, ["push", "origin", `${sha}:refs/heads/${input.branch}`], "push");
    return { sha, message };
  });
}

// ---------------------------------------------------------------------------
// syncTurn: hydrate / commit / push
// ---------------------------------------------------------------------------

/** After a sandbox rebuild: restore the last pushed state into the empty workspace. */
export async function hydrateWorkspace(
  sandbox: Sandbox,
  input: { cloneUrl: string; branch: string; getToken: () => Promise<string> },
): Promise<void> {
  await prepareRepo(sandbox, input.cloneUrl, input.branch);
  const token = await input.getToken();
  await withGithubLease(sandbox, token, async () => {
    await gitOk(sandbox, ["fetch", "origin", input.branch], "fetch");
  });
  await gitOk(sandbox, ["checkout", "-f", "-B", input.branch, "FETCH_HEAD"], "checkout");
}

export type SnapshotResult = { kind: "no_changes" } | { kind: "commit"; sha: string };

/**
 * Captures the workspace as a local commit.
 * - dirty tree: commit (`message`).
 * - clean tree and HEAD == remote head: nothing changed.
 * - clean tree but HEAD != remote head: an earlier attempt committed but never recorded it;
 *   return HEAD so the push step recovers it (no second commit).
 */
export async function snapshotWorkspace(
  sandbox: Sandbox,
  input: {
    cloneUrl: string;
    branch: string;
    message: string;
    remoteHeadSha: string | null;
    getToken: () => Promise<string>;
  },
): Promise<SnapshotResult> {
  await prepareRepo(sandbox, input.cloneUrl, input.branch);

  const head = await git(sandbox, ["rev-parse", "--verify", "HEAD"]);
  if (head.exitCode !== 0) {
    // Fresh .git (sandbox rebuilt without hydrate, or first sync): adopt the remote head as
    // parent without touching the working tree; the sandbox content stays the source of truth.
    const token = await input.getToken();
    await withGithubLease(sandbox, token, async () => {
      await gitOk(sandbox, ["fetch", "origin", input.branch], "fetch");
    });
    if (await hasWorkspaceContent(sandbox)) {
      await gitOk(sandbox, ["reset", "--mixed", "FETCH_HEAD"], "reset to remote head");
    } else {
      // Empty workspace: restore the remote state instead of committing a mass deletion.
      await gitOk(sandbox, ["checkout", "-f", "-B", input.branch, "FETCH_HEAD"], "checkout");
    }
  }

  await gitOk(sandbox, ["add", "-A"], "add");
  const status = await gitOk(sandbox, ["status", "--porcelain"], "status");

  if (status.stdout.length === 0) {
    const sha = (await gitOk(sandbox, ["rev-parse", "HEAD"], "rev-parse")).stdout;
    return sha === input.remoteHeadSha ? { kind: "no_changes" } : { kind: "commit", sha };
  }

  await gitOk(sandbox, ["commit", "-m", input.message], "commit");
  return { kind: "commit", sha: (await gitOk(sandbox, ["rev-parse", "HEAD"], "rev-parse")).stdout };
}

/** True when `sha` is a commit object present in the sandbox repo (the commit survived). */
export async function hasLocalCommit(sandbox: Sandbox, sha: string): Promise<boolean> {
  const result = await git(sandbox, ["cat-file", "-e", `${sha}^{commit}`]);
  return result.exitCode === 0;
}

const NON_FAST_FORWARD = /non-fast-forward|fetch first|\[rejected\]/i;
const PERMANENT_REFUSAL = /GH006|protected branch|Repository not found|Permission to .* denied/i;

/**
 * Pushes exactly `sha` (never HEAD, so later commits are not pushed under this task).
 * On non-fast-forward it replays: fetch origin, re-create the commit's tree on top of the remote
 * head with `commit-tree` (the working tree is never touched, so a next turn's edits cannot leak
 * in), and push again. Returns the SHA that is now on the remote.
 */
export async function pushCommit(
  sandbox: Sandbox,
  input: { sha: string; branch: string; message: string; token: string },
): Promise<string> {
  const ref = `refs/heads/${input.branch}`;

  return withGithubLease(sandbox, input.token, async () => {
    const first = await git(sandbox, ["push", "origin", `${input.sha}:${ref}`]);
    if (first.exitCode === 0) return input.sha;

    const firstOutput = `${first.stderr}\n${first.stdout}`;
    if (PERMANENT_REFUSAL.test(firstOutput)) {
      throw new PersistenceError(`git push refused: ${firstOutput.trim()}`.slice(0, 600), "fatal");
    }
    if (!NON_FAST_FORWARD.test(firstOutput)) {
      throw new PersistenceError(`git push failed (${first.exitCode}): ${firstOutput.trim()}`.slice(0, 600), "retryable");
    }

    // Replay onto the diverged remote.
    await gitOk(sandbox, ["fetch", "origin", input.branch], "fetch (replay)");
    const remote = (await gitOk(sandbox, ["rev-parse", "FETCH_HEAD"], "rev-parse FETCH_HEAD")).stdout;
    const remoteTree = (await gitOk(sandbox, ["rev-parse", "FETCH_HEAD^{tree}"], "rev-parse tree")).stdout;
    const ourTree = (await gitOk(sandbox, ["rev-parse", `${input.sha}^{tree}`], "rev-parse tree")).stdout;
    // A previous attempt already replayed this exact tree (or the remote already has it).
    if (remoteTree === ourTree) return remote;

    const replayed = (
      await gitOk(
        sandbox,
        ["commit-tree", `${input.sha}^{tree}`, "-p", remote, "-m", input.message],
        "commit-tree (replay)",
      )
    ).stdout;
    const second = await git(sandbox, ["push", "origin", `${replayed}:${ref}`]);
    if (second.exitCode === 0) return replayed;

    // Another writer raced us again: let the retry loop replay once more.
    throw new PersistenceError(
      `git push (replay) failed (${second.exitCode}): ${second.stderr || second.stdout}`.slice(0, 600),
      "retryable",
    );
  });
}
