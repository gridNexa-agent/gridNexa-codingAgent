import { NextResponse } from "next/server";

import { getGithubAppOAuth, getPublicAppOrigin, isGithubAppConfigured, missingGithubAppConfig } from "@/lib/github-app/config";
import { resolveRequestUserId } from "@/lib/github-app/identity";
import { encodeGithubFlowState } from "@/lib/github-app/install-state";

export const runtime = "nodejs";

/**
 * GitHub BYO, step 1: the user signs in with their own GitHub account (OAuth authorize of the App).
 * The callback then records that identity and sends the user on to install the App.
 */
export async function GET(request: Request) {
  if (!isGithubAppConfigured()) {
    return NextResponse.json(
      { error: `GitHub App is not configured: ${missingGithubAppConfig().join(", ")}` },
      { status: 503 },
    );
  }
  const requestUrl = new URL(request.url);
  const origin = getPublicAppOrigin(requestUrl.origin);
  const userId = await resolveRequestUserId(request);
  const state = encodeGithubFlowState({
    kind: "auth",
    userId,
    returnTo: requestUrl.searchParams.get("returnTo") ?? "/",
  });

  const oauth = getGithubAppOAuth() as { clientId: string; clientSecret: string };
  const target = new URL("https://github.com/login/oauth/authorize");
  target.searchParams.set("client_id", oauth.clientId);
  target.searchParams.set("redirect_uri", `${origin}/api/github/app/auth/callback`);
  target.searchParams.set("state", state);
  target.searchParams.set("allow_signup", "false");
  return NextResponse.redirect(target);
}
