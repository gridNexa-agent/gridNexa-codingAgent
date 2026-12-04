import { NextResponse } from "next/server";

import {
  GithubAppError,
  isInstallationMissingError,
  listInstallationRepositories,
} from "@/lib/github-app/app-client";
import { resolveRequestUserId } from "@/lib/github-app/identity";
import { deleteInstallationBinding, readInstallationBinding } from "@/lib/github-app/installation-store";

export const runtime = "nodejs";

/** Repositories the user's GitHub App installation can reach (candidates to link to a project). */
export async function GET(request: Request) {
  const userId = await resolveRequestUserId(request);
  const binding = await readInstallationBinding(userId);
  if (!binding) {
    return NextResponse.json({ error: "GitHub is not connected", code: "not_installed" }, { status: 409 });
  }
  try {
    const repositories = await listInstallationRepositories(binding.installationId);
    return NextResponse.json(
      { githubLogin: binding.githubLogin, repositories },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (isInstallationMissingError(error)) {
      await deleteInstallationBinding(userId);
      return NextResponse.json(
        { error: "GitHub App installation is gone; reconnect GitHub", code: "not_installed" },
        { status: 409 },
      );
    }
    const status = error instanceof GithubAppError ? error.status : 500;
    return NextResponse.json({ error: error instanceof Error ? error.message : "failed" }, { status });
  }
}
