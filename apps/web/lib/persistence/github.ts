import {
  ConnectorInstallationRequiredError,
  NoValidTokenError,
  UserAuthorizationRequiredError,
  getToken,
} from "@vercel/connect";

import { GithubAppError, getInstallationAccessToken } from "../github-app/app-client";
import { readInstallationBindingForProject } from "../github-app/installation-store";
import { PersistenceError } from "./errors";

const GITHUB_API = "https://api.github.com";

export function githubConnector(): string {
  return process.env.GITHUB_CONNECTOR?.trim() || "github/gridnexa-codingagent";
}

/** Org that owns every project repository (the GitHub App is installed there). */
export function githubOrg(): string {
  const org = process.env.GITHUB_ORG?.trim();
  if (!org) throw new PersistenceError("GITHUB_ORG is not configured.", "fatal");
  return org;
}

/**
 * True when a project repository lives outside the platform org, i.e. in the user's own GitHub
 * account (GitHub BYO). Such repositories are reached through the user's App installation.
 */
export function isByoOwner(owner: string): boolean {
  const org = process.env.GITHUB_ORG?.trim();
  return !org || owner.toLowerCase() !== org.toLowerCase();
}

/**
 * Token for a project's repository. Platform-org repositories use the Vercel Connect app token;
 * BYO repositories use a short-lived installation token of the owning user's GitHub App
 * installation (minted fresh on every call, never stored).
 */
export async function getProjectGithubToken(
  project: { projectId: string; owner: string },
  options: { forceRefresh?: boolean } = {},
): Promise<string> {
  if (!isByoOwner(project.owner)) return getGithubToken(options);

  const binding = await readInstallationBindingForProject(project.projectId);
  if (!binding) {
    throw new PersistenceError(
      `Project repository ${project.owner} belongs to a user GitHub account, but that user has no GitHub App installation. Reconnect GitHub and retry.`,
      "fatal",
    );
  }
  try {
    return await getInstallationAccessToken(binding.installationId);
  } catch (error) {
    if (error instanceof GithubAppError && [401, 403, 404, 422].includes(error.status)) {
      throw new PersistenceError(
        `GitHub App installation ${binding.installationId} cannot issue a token (uninstalled, suspended or lost access): ${error.message}`,
        "fatal",
      );
    }
    throw new PersistenceError(
      `GitHub installation token request failed: ${error instanceof Error ? error.message : String(error)}`,
      "retryable",
    );
  }
}

/**
 * GitHub App installation token via Vercel Connect (principalType "app", same
 * connector as agent/extensions/git.ts). Never forwarded to the model; for git
 * over HTTPS it is only injected as a network-policy header (see workspace.ts).
 */
export async function getGithubToken(options: { forceRefresh?: boolean } = {}): Promise<string> {
  try {
    return await getToken(
      githubConnector(),
      { subject: { type: "app" } },
      { forceRefresh: options.forceRefresh },
    );
  } catch (error) {
    if (
      error instanceof NoValidTokenError ||
      error instanceof ConnectorInstallationRequiredError ||
      error instanceof UserAuthorizationRequiredError
    ) {
      throw new PersistenceError(
        `GitHub connector "${githubConnector()}" cannot issue an app token: ${error.message}`,
        "fatal",
      );
    }
    throw new PersistenceError(
      `GitHub token request failed: ${error instanceof Error ? error.message : String(error)}`,
      "retryable",
    );
  }
}

async function githubFetch(
  token: string,
  method: "GET" | "POST" | "PUT" | "PATCH",
  path: string,
  body?: unknown,
): Promise<Response> {
  try {
    return await fetch(`${GITHUB_API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "gridnexa-codingagent",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new PersistenceError(
      `GitHub ${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`,
      "retryable",
    );
  }
}

async function failure(response: Response, context: string): Promise<PersistenceError> {
  const detail = (await response.text().catch(() => "")).slice(0, 300);
  const message = `${context}: GitHub ${response.status} ${detail}`;
  const rateLimited =
    response.status === 429 ||
    (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0");
  if (rateLimited) {
    const retryAfter = Number(response.headers.get("retry-after"));
    return new PersistenceError(
      message,
      "retryable",
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1_000 : 60_000,
    );
  }
  // 401: stale installation token -> retry (the step refreshes the token on attempt > 1).
  if (response.status === 401 || response.status >= 500) {
    return new PersistenceError(message, "retryable");
  }
  return new PersistenceError(message, "fatal");
}

export type GithubRepo = {
  htmlUrl: string;
  cloneUrl: string;
  defaultBranch: string;
};

type RepoPayload = { html_url: string; clone_url: string; default_branch: string };

function toRepo(payload: RepoPayload): GithubRepo {
  return {
    htmlUrl: payload.html_url,
    cloneUrl: payload.clone_url,
    defaultBranch: payload.default_branch,
  };
}

/** Idempotent: returns the existing repository or creates it in the org. */
export async function ensureOrgRepo(
  token: string,
  input: { owner: string; repo: string; visibility: "private" | "public"; description: string },
): Promise<GithubRepo> {
  const path = `/repos/${input.owner}/${input.repo}`;

  const existing = await githubFetch(token, "GET", path);
  if (existing.ok) return toRepo((await existing.json()) as RepoPayload);
  if (existing.status !== 404) throw await failure(existing, `read repository ${input.repo}`);

  const created = await githubFetch(token, "POST", `/orgs/${input.owner}/repos`, {
    name: input.repo,
    private: input.visibility === "private",
    description: input.description,
    auto_init: false,
  });
  if (created.ok) return toRepo((await created.json()) as RepoPayload);

  // 422 "name already exists": another attempt created it between our GET and POST.
  if (created.status === 422) {
    const raced = await githubFetch(token, "GET", path);
    if (raced.ok) return toRepo((await raced.json()) as RepoPayload);
  }
  throw await failure(created, `create repository ${input.repo}`);
}

/**
 * BYO: the user created (and selected) the repository themselves, so it must already exist and be
 * reachable through their installation; nothing is created on their behalf.
 */
export async function getExistingRepo(
  token: string,
  input: { owner: string; repo: string },
): Promise<GithubRepo> {
  const response = await githubFetch(token, "GET", `/repos/${input.owner}/${input.repo}`);
  if (response.ok) return toRepo((await response.json()) as RepoPayload);
  if (response.status === 404) {
    throw new PersistenceError(
      `Repository ${input.owner}/${input.repo} was not found or the GitHub App installation can no longer access it.`,
      "fatal",
    );
  }
  throw await failure(response, `read repository ${input.repo}`);
}
