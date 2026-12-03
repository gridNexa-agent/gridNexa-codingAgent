import { NextResponse } from "next/server";

import { isInternalRequest } from "@/lib/persistence/internal-auth";
import { ensureProjectForSession } from "@/lib/persistence/provision";

export const runtime = "nodejs";

/**
 * Creates the project, repository row and primary session binding in one transaction. Unless
 * `provision: false`, it also starts the provisioning workflow (see lib/persistence/provision.ts).
 * The agent's first code-tool call uses `provision: false`: rows only, no GitHub repository yet. Internal (shared-secret) variant of
 * POST /api/projects; `externalKey` is the placeholder owner identity until user auth exists.
 */
export async function POST(request: Request) {
  if (!isInternalRequest(request)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const body = (await request.json().catch(() => null)) as {
    title?: string;
    externalKey?: string;
    sessionId?: string;
    provision?: boolean;
  } | null;
  const title = body?.title?.trim();
  const sessionId = body?.sessionId?.trim();
  if (!title || title.length > 120) {
    return NextResponse.json({ ok: false, error: "title (1-120 chars) is required" }, { status: 400 });
  }
  if (!sessionId) {
    return NextResponse.json({ ok: false, error: "sessionId is required" }, { status: 400 });
  }

  const result = await ensureProjectForSession({
    sessionId,
    title,
    externalKey: body?.externalKey,
    provision: body?.provision !== false,
  });
  return NextResponse.json(
    { ok: true, ...result },
    { status: result.state !== "existing" && !result.duplicate && result.runId ? 202 : 200 },
  );
}
