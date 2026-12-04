import { NextResponse } from "next/server";

import { GithubAppError, getGithubAppInstallation } from "./app-client";
import type { GithubFlowState } from "./install-state";
import { writeInstallationBinding } from "./installation-store";

type InstallState = Extract<GithubFlowState, { kind: "install" }>;

/** Redirect back to the page that started the connection, reporting the outcome in the query. */
export function redirectWithResult(
  origin: string,
  returnTo: string,
  result: "installed" | "error",
  reason?: string,
): NextResponse {
  const url = new URL(returnTo, origin);
  url.searchParams.set("github", result);
  if (reason) url.searchParams.set("github_error", reason.slice(0, 200));
  return NextResponse.redirect(url);
}

/**
 * The last step of connecting, shared by the two places GitHub can send the user to after the App
 * is installed (the Callback URL when "Request user authorization during installation" is on, the
 * Setup URL otherwise) and by the already-installed shortcut. The installation must belong to the
 * GitHub account the user signed in with (`state.githubAccountId`, proven in the OAuth step);
 * only then is it recorded for the platform user.
 */
export async function finalizeInstallation(input: {
  state: InstallState;
  /** Platform user of the current request; must be the one that started the flow. */
  userId: string;
  installationId: number;
  setupAction?: string | null;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { state, userId, installationId } = input;
  if (input.setupAction === "request") {
    return { ok: false, reason: "GitHub App installation is waiting for owner approval" };
  }
  if (!Number.isSafeInteger(installationId) || installationId <= 0) {
    return { ok: false, reason: "invalid_installation_id" };
  }
  if (state.userId !== userId) {
    return { ok: false, reason: "installation_user_mismatch_please_retry" };
  }

  try {
    const installation = await getGithubAppInstallation(installationId);
    if (installation.suspended) throw new GithubAppError("GitHub App installation is suspended", 403);
    if (installation.accountType !== "User") {
      throw new GithubAppError("Only personal GitHub account repositories are supported", 400);
    }
    if (installation.accountId !== state.githubAccountId) {
      throw new GithubAppError(
        `This installation belongs to a different GitHub account than the one you signed in with (${state.githubLogin}). Sign in with that account, or install the App there.`,
        403,
      );
    }
    const written = await writeInstallationBinding({
      userId,
      installationId: installation.id,
      githubAccountId: installation.accountId,
      githubLogin: installation.accountLogin,
    });
    if (!written.ok) {
      return { ok: false, reason: "This GitHub installation is already connected to another user" };
    }
    return { ok: true };
  } catch (error) {
    console.error("[github-app/finalize]", error);
    return { ok: false, reason: error instanceof Error ? error.message : "github_installation_failed" };
  }
}
