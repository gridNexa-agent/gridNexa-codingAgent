import { NextResponse } from "next/server";

import {
  exchangeOAuthCode,
  getAuthenticatedGithubUser,
  listUserInstallations,
} from "@/lib/github-app/app-client";
import { getGithubAppInstallUrl, getPublicAppOrigin } from "@/lib/github-app/config";
import { finalizeInstallation, redirectWithResult } from "@/lib/github-app/finalize";
import { resolveRequestUserId } from "@/lib/github-app/identity";
import { decodeGithubFlowState, encodeGithubFlowState } from "@/lib/github-app/install-state";

export const runtime = "nodejs";

/**
 * The App's OAuth Callback URL. GitHub sends the user here twice in one connection:
 *
 * 1. After they signed in with GitHub (state kind "auth", `code`): we learn which GitHub account
 *    they are. If the App is already installed on that account it is connected right away;
 *    otherwise they are sent to the install page.
 * 2. After the App was installed, when "Request user authorization during installation" is on
 *    (state kind "install", `installation_id`): the installation is checked against the account
 *    from step 1 and recorded.
 */
export async function GET(request: Request) {
  const requestUrl = new URL(request.url);
  const origin = getPublicAppOrigin(requestUrl.origin);
  const params = requestUrl.searchParams;
  let returnTo = "/";
  try {
    const stateRaw = params.get("state");
    if (!stateRaw) return redirectWithResult(origin, returnTo, "error", "missing_state");
    const state = decodeGithubFlowState(stateRaw);
    returnTo = state.returnTo;

    if (params.get("error")) {
      return redirectWithResult(origin, returnTo, "error", params.get("error_description") ?? params.get("error") ?? "");
    }
    const userId = await resolveRequestUserId(request);

    if (state.kind === "install") {
      const result = await finalizeInstallation({
        state,
        userId,
        installationId: Number(params.get("installation_id")),
        setupAction: params.get("setup_action"),
      });
      return result.ok
        ? redirectWithResult(origin, returnTo, "installed")
        : redirectWithResult(origin, returnTo, "error", result.reason);
    }

    if (state.userId !== userId) {
      return redirectWithResult(origin, returnTo, "error", "connection_user_mismatch_please_retry");
    }
    const code = params.get("code");
    if (!code) return redirectWithResult(origin, returnTo, "error", "missing_oauth_code");

    const userToken = await exchangeOAuthCode(code);
    const githubUser = await getAuthenticatedGithubUser(userToken);
    const installState = {
      kind: "install" as const,
      userId,
      returnTo,
      githubAccountId: githubUser.id,
      githubLogin: githubUser.login,
      exp: state.exp,
    };

    // Already installed on this person's own account: connect without another trip to GitHub.
    const existing = (await listUserInstallations(userToken)).find(
      (installation) =>
        installation.accountId === githubUser.id && installation.accountType === "User" && !installation.suspended,
    );
    if (existing) {
      const result = await finalizeInstallation({ state: installState, userId, installationId: existing.id });
      return result.ok
        ? redirectWithResult(origin, returnTo, "installed")
        : redirectWithResult(origin, returnTo, "error", result.reason);
    }

    const installUrl = getGithubAppInstallUrl();
    if (!installUrl) return redirectWithResult(origin, returnTo, "error", "GITHUB_APP_SLUG is not configured");
    const target = new URL(installUrl);
    target.searchParams.set(
      "state",
      encodeGithubFlowState({
        kind: "install",
        userId,
        returnTo,
        githubAccountId: githubUser.id,
        githubLogin: githubUser.login,
      }),
    );
    return NextResponse.redirect(target);
  } catch (error) {
    console.error("[github-app/auth/callback]", error);
    return redirectWithResult(origin, returnTo, "error", error instanceof Error ? error.message : "github_auth_failed");
  }
}
