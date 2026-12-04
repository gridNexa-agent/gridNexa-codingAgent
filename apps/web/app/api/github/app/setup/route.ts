import { getPublicAppOrigin } from "@/lib/github-app/config";
import { finalizeInstallation, redirectWithResult } from "@/lib/github-app/finalize";
import { resolveRequestUserId } from "@/lib/github-app/identity";
import { decodeGithubFlowState } from "@/lib/github-app/install-state";

export const runtime = "nodejs";

/**
 * GitHub App Setup URL. Used when "Request user authorization during installation" is OFF: GitHub
 * redirects here after installation with `installation_id` and our signed `state`. (When it is on,
 * GitHub uses the Callback URL instead; see ../auth/callback.)
 */
export async function GET(request: Request) {
  const requestUrl = new URL(request.url);
  const origin = getPublicAppOrigin(requestUrl.origin);
  const params = requestUrl.searchParams;

  let returnTo = "/";
  try {
    const stateRaw = params.get("state");
    if (!stateRaw) return redirectWithResult(origin, returnTo, "error", "missing_installation_state");
    const state = decodeGithubFlowState(stateRaw);
    if (state.kind !== "install") return redirectWithResult(origin, returnTo, "error", "invalid_state_kind");
    returnTo = state.returnTo;

    const result = await finalizeInstallation({
      state,
      userId: await resolveRequestUserId(request),
      installationId: Number(params.get("installation_id")),
      setupAction: params.get("setup_action"),
    });
    return result.ok
      ? redirectWithResult(origin, returnTo, "installed")
      : redirectWithResult(origin, returnTo, "error", result.reason);
  } catch (error) {
    console.error("[github-app/setup]", error);
    return redirectWithResult(origin, returnTo, "error", error instanceof Error ? error.message : "github_installation_failed");
  }
}
