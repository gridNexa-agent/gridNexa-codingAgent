import { NextResponse } from "next/server";

import {
  GithubAppError,
  getInstallationRepository,
  isInstallationMissingError,
  isRepositoryEmpty,
} from "@/lib/github-app/app-client";
import { PLACEHOLDER_EXTERNAL_KEY, resolveRequestUserId } from "@/lib/github-app/identity";
import { deleteInstallationBinding, readInstallationBinding } from "@/lib/github-app/installation-store";
import { ensureProjectForSession } from "@/lib/persistence/provision";
import { linkProjectRepository } from "@/lib/persistence/store";

export const runtime = "nodejs";

const CONFLICTS = {
  already_provisioned: "This project already has a repository; it cannot be moved.",
  provisioning_in_progress: "The project's repository is being provisioned right now; try again shortly.",
  repository_in_use: "That repository is already linked to another project.",
  not_found: "No project found for this session.",
} as const;

/**
 * GitHub BYO: link the project of `sessionId` to an existing, empty repository of the user's own
 * GitHub account (chosen from GET /api/github/repositories). The first commit is pushed with the
 * user's installation token when the next turn settles; nothing is created on GitHub here.
 * Body: { sessionId, repositoryId, title? }.
 */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as {
    sessionId?: string;
    repositoryId?: number;
    title?: string;
  } | null;
  const sessionId = body?.sessionId?.trim();
  const repositoryId = body?.repositoryId;
  if (!sessionId || sessionId.length > 200) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  if (typeof repositoryId !== "number" || !Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
    return NextResponse.json({ error: "repositoryId is required" }, { status: 400 });
  }

  const userId = await resolveRequestUserId(request);
  const binding = await readInstallationBinding(userId);
  if (!binding) {
    return NextResponse.json({ error: "GitHub is not connected", code: "not_installed" }, { status: 409 });
  }

  try {
    const repository = await getInstallationRepository(binding.installationId, repositoryId);
    if (!(await isRepositoryEmpty(binding.installationId, repositoryId))) {
      return NextResponse.json(
        { error: `${repository.fullName} is not empty. Create a new empty repository (no README) and select it.` },
        { status: 409 },
      );
    }

    // The project rows normally appear at the agent's first code-tool call; make sure they exist.
    const title = (body?.title ?? "").replace(/\s+/g, " ").trim().slice(0, 60) || "Untitled project";
    await ensureProjectForSession({
      sessionId,
      title,
      owner: repository.ownerLogin,
      externalKey: PLACEHOLDER_EXTERNAL_KEY,
      provision: false,
    });

    const linked = await linkProjectRepository({
      sessionId,
      userId,
      owner: repository.ownerLogin,
      repo: repository.name,
      branch: repository.defaultBranch,
      htmlUrl: repository.htmlUrl,
      cloneUrl: repository.cloneUrl,
      visibility: repository.private ? "private" : "public",
    });
    if (!linked.ok) {
      return NextResponse.json({ error: CONFLICTS[linked.reason], code: linked.reason }, { status: 409 });
    }
    return NextResponse.json({
      ok: true,
      projectId: linked.projectId,
      repository: { fullName: repository.fullName, htmlUrl: repository.htmlUrl },
    });
  } catch (error) {
    if (isInstallationMissingError(error)) {
      await deleteInstallationBinding(userId);
      return NextResponse.json(
        { error: "GitHub App installation is gone or lost access to this repository; reconnect GitHub", code: "not_installed" },
        { status: 409 },
      );
    }
    console.error("[projects/repository] link failed", error);
    const status = error instanceof GithubAppError ? error.status : 500;
    return NextResponse.json({ error: error instanceof Error ? error.message : "failed to link repository" }, { status });
  }
}
