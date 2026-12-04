import { createPrivateKey, createSign } from "node:crypto";

import { getGithubAppId, getGithubAppOAuth, getGithubAppPrivateKey } from "./config";

const GITHUB_API = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";

export class GithubAppError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "GithubAppError";
  }
}

export type GithubAppInstallation = {
  id: number;
  accountId: number;
  accountLogin: string;
  accountType: string;
  repositorySelection: "all" | "selected";
  suspended: boolean;
};

export type GithubInstallationRepository = {
  id: number;
  name: string;
  ownerLogin: string;
  fullName: string;
  private: boolean;
  htmlUrl: string;
  cloneUrl: string;
  defaultBranch: string;
  createdAt: string;
};

const base64urlJson = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

/** GitHub App JWT (RS256), valid for under 10 minutes. */
export function createGithubAppJwt(): string {
  const appId = getGithubAppId();
  const privateKey = getGithubAppPrivateKey();
  if (!appId || !privateKey) throw new GithubAppError("GitHub App credentials are not configured", 503);

  const now = Math.floor(Date.now() / 1000);
  const data = `${base64urlJson({ alg: "RS256", typ: "JWT" })}.${base64urlJson({
    iat: now - 60,
    exp: now + 9 * 60,
    iss: appId,
  })}`;
  const signer = createSign("RSA-SHA256");
  signer.update(data);
  signer.end();
  return `${data}.${signer.sign(createPrivateKey(privateKey)).toString("base64url")}`;
}

type ApiErrorBody = { message?: string; errors?: Array<{ message?: string }> } | null;

function apiErrorMessage(body: ApiErrorBody, path: string, status: number): string {
  const detail = (body?.errors ?? [])
    .map((entry) => entry.message)
    .filter((message): message is string => Boolean(message))
    .join("; ");
  const head = body?.message?.trim();
  if (head && detail) return `${head} (${detail})`;
  return head || detail || `GitHub API ${path} failed (${status})`;
}

async function githubApi<T>(path: string, token: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${GITHUB_API}${path}`, {
      ...init,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": GITHUB_API_VERSION,
        "user-agent": "gridnexa-codingagent",
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new GithubAppError(
      `GitHub API ${path} unreachable: ${error instanceof Error ? error.message : String(error)}`,
      502,
    );
  }
  const body = (await response.json().catch(() => null)) as (T & ApiErrorBody) | null;
  if (!response.ok) {
    const status = [401, 403, 404, 409, 422].includes(response.status) ? response.status : 502;
    throw new GithubAppError(apiErrorMessage(body, path, response.status), status);
  }
  return body as T;
}

/** Short-lived (about one hour) token acting as the App on one installation. Never persisted. */
export async function getInstallationAccessToken(
  installationId: number,
  options: { repositoryIds?: number[] } = {},
): Promise<string> {
  const body = options.repositoryIds?.length
    ? JSON.stringify({ repository_ids: options.repositoryIds })
    : undefined;
  const data = await githubApi<{ token?: string }>(
    `/app/installations/${installationId}/access_tokens`,
    createGithubAppJwt(),
    { method: "POST", body },
  );
  if (!data.token) throw new GithubAppError("GitHub did not return an installation token", 502);
  return data.token;
}

export async function getGithubAppInstallation(installationId: number): Promise<GithubAppInstallation> {
  const data = await githubApi<{
    id: number;
    repository_selection: "all" | "selected";
    suspended_at?: string | null;
    account: { id: number; login: string; type: string };
  }>(`/app/installations/${installationId}`, createGithubAppJwt());

  if (!Number.isFinite(data.id) || !Number.isFinite(data.account?.id) || !data.account?.login) {
    throw new GithubAppError("GitHub installation metadata is incomplete", 502);
  }
  return {
    id: data.id,
    accountId: data.account.id,
    accountLogin: data.account.login,
    accountType: data.account.type,
    repositorySelection: data.repository_selection,
    suspended: Boolean(data.suspended_at),
  };
}

type RepositoryPayload = {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  html_url: string;
  clone_url: string;
  default_branch: string;
  created_at: string;
  owner: { login: string };
};

function toRepository(repo: RepositoryPayload): GithubInstallationRepository {
  return {
    id: repo.id,
    name: repo.name,
    ownerLogin: repo.owner.login,
    fullName: repo.full_name,
    private: repo.private,
    htmlUrl: repo.html_url,
    cloneUrl: repo.clone_url,
    defaultBranch: repo.default_branch,
    createdAt: repo.created_at,
  };
}

export async function listInstallationRepositories(
  installationId: number,
): Promise<GithubInstallationRepository[]> {
  const token = await getInstallationAccessToken(installationId);
  const repositories: GithubInstallationRepository[] = [];
  for (let page = 1; page <= 20; page += 1) {
    const data = await githubApi<{ total_count: number; repositories: RepositoryPayload[] }>(
      `/installation/repositories?per_page=100&page=${page}`,
      token,
    );
    const batch = data.repositories ?? [];
    repositories.push(...batch.map(toRepository));
    if (batch.length < 100 || repositories.length >= (data.total_count ?? 0)) break;
  }
  return repositories.sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || a.fullName.localeCompare(b.fullName),
  );
}

/**
 * Resolves one repository through a token restricted to it: GitHub refuses to mint that token
 * when the repository is outside the installation, so a forged id cannot reach someone else's repo.
 */
export async function getInstallationRepository(
  installationId: number,
  repositoryId: number,
): Promise<GithubInstallationRepository> {
  const token = await getInstallationAccessToken(installationId, { repositoryIds: [repositoryId] });
  const repo = await githubApi<RepositoryPayload>(`/repositories/${repositoryId}`, token);
  if (repo.id !== repositoryId) throw new GithubAppError("GitHub repository does not match selection", 403);
  return toRepository(repo);
}

/** True when the repository has no commits yet (GitHub answers 409 "Git Repository is empty"). */
export async function isRepositoryEmpty(installationId: number, repositoryId: number): Promise<boolean> {
  const token = await getInstallationAccessToken(installationId, { repositoryIds: [repositoryId] });
  const repo = await githubApi<RepositoryPayload>(`/repositories/${repositoryId}`, token);
  try {
    await githubApi(`/repos/${repo.full_name}/commits?per_page=1`, token);
    return false;
  } catch (error) {
    if (error instanceof GithubAppError && error.status === 409) return true;
    throw error;
  }
}

/** True when GitHub signals the installation is gone, suspended or inaccessible. */
export function isInstallationMissingError(error: unknown): boolean {
  if (!(error instanceof GithubAppError)) return false;
  if (error.status === 404) return true;
  const message = error.message.toLowerCase();
  return (
    (error.status === 401 || error.status === 403) &&
    (message.includes("installation") || message.includes("suspended") || message.includes("not found"))
  );
}

/**
 * Step 1 of the connection: exchanges the OAuth `code` from GitHub's authorize redirect for a user
 * access token. The token only identifies the user; it is used once and never stored.
 */
export async function exchangeOAuthCode(code: string): Promise<string> {
  const oauth = getGithubAppOAuth();
  if (!oauth) throw new GithubAppError("GITHUB_APP_CLIENT_ID / GITHUB_APP_CLIENT_SECRET are not configured", 503);

  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": "gridnexa-codingagent" },
    body: JSON.stringify({ client_id: oauth.clientId, client_secret: oauth.clientSecret, code }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await response.json().catch(() => null)) as { access_token?: string; error?: string } | null;
  if (!response.ok || !body?.access_token) {
    throw new GithubAppError("GitHub rejected the authorization; please try connecting again", 403);
  }
  return body.access_token;
}

/** The GitHub account that authorized the user access token. */
export async function getAuthenticatedGithubUser(userToken: string): Promise<{ id: number; login: string }> {
  const data = await githubApi<{ id: number; login: string }>("/user", userToken);
  if (!Number.isSafeInteger(data.id) || data.id <= 0 || !data.login) {
    throw new GithubAppError("GitHub user metadata is incomplete", 502);
  }
  return { id: data.id, login: data.login };
}

/**
 * Installations of this App that the signed-in GitHub user can access (user access token).
 * Lets an already-installed user connect without visiting the install page again.
 */
export async function listUserInstallations(userToken: string): Promise<GithubAppInstallation[]> {
  const installations: GithubAppInstallation[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const data = await githubApi<{
      installations: Array<{
        id: number;
        repository_selection: "all" | "selected";
        suspended_at?: string | null;
        account: { id: number; login: string; type: string };
      }>;
    }>(`/user/installations?per_page=100&page=${page}`, userToken);
    const batch = data.installations ?? [];
    installations.push(
      ...batch.map((entry) => ({
        id: entry.id,
        accountId: entry.account.id,
        accountLogin: entry.account.login,
        accountType: entry.account.type,
        repositorySelection: entry.repository_selection,
        suspended: Boolean(entry.suspended_at),
      })),
    );
    if (batch.length < 100) break;
  }
  return installations;
}
