/**
 * Platform GitHub App credentials for GitHub BYO (bring your own GitHub account): a user installs
 * this App on their personal account, and project repositories live there instead of in GITHUB_ORG.
 * Server-side only; nothing here is ever sent to the browser or the model.
 */

function trimEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value || undefined;
}

/** PEM may arrive with literal `\n` escapes (env files) or base64-encoded. */
export function normalizePrivateKeyPem(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("-----BEGIN")) return trimmed.replace(/\\n/g, "\n");
  const decoded = Buffer.from(trimmed, "base64").toString("utf8");
  if (decoded.includes("-----BEGIN")) return decoded;
  return trimmed.replace(/\\n/g, "\n");
}

export function getGithubAppId(): string | null {
  return trimEnv("GITHUB_APP_ID") ?? null;
}

export function getGithubAppPrivateKey(): string | null {
  const raw = trimEnv("GITHUB_APP_PRIVATE_KEY");
  return raw ? normalizePrivateKeyPem(raw) : null;
}

/** OAuth credentials of the same App; used to prove who completed an installation. */
export function getGithubAppOAuth(): { clientId: string; clientSecret: string } | null {
  const clientId = trimEnv("GITHUB_APP_CLIENT_ID");
  const clientSecret = trimEnv("GITHUB_APP_CLIENT_SECRET");
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/** `https://github.com/apps/<slug>/installations/new`, from GITHUB_APP_INSTALL_URL or GITHUB_APP_SLUG. */
export function getGithubAppInstallUrl(): string | null {
  const explicit = trimEnv("GITHUB_APP_INSTALL_URL");
  if (explicit) return explicit;
  const slug = trimEnv("GITHUB_APP_SLUG");
  return slug ? `https://github.com/apps/${slug}/installations/new` : null;
}

/** Names of the environment variables that are still missing for GitHub BYO. */
export function missingGithubAppConfig(): string[] {
  const missing: string[] = [];
  if (!getGithubAppId()) missing.push("GITHUB_APP_ID");
  if (!getGithubAppPrivateKey()) missing.push("GITHUB_APP_PRIVATE_KEY");
  if (!getGithubAppInstallUrl()) missing.push("GITHUB_APP_SLUG (or GITHUB_APP_INSTALL_URL)");
  if (!getGithubAppOAuth()) missing.push("GITHUB_APP_CLIENT_ID / GITHUB_APP_CLIENT_SECRET");
  return missing;
}

export function isGithubAppConfigured(): boolean {
  return missingGithubAppConfig().length === 0;
}

/** Public origin used for redirects after the GitHub Setup URL callback. */
export function getPublicAppOrigin(requestOrigin: string): string {
  const explicit = trimEnv("PUBLIC_APP_ORIGIN");
  return (explicit ?? requestOrigin).replace(/\/+$/, "");
}

/** Must match "Setup URL" in the GitHub App settings. */
export const GITHUB_APP_SETUP_PATH = "/api/github/app/setup";
