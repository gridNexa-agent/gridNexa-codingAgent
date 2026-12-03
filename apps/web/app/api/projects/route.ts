import { NextResponse } from "next/server";

import { ensureProjectForSession } from "@/lib/persistence/provision";

export const runtime = "nodejs";

/**
 * Browser entry point: called once a chat session exists so the session is bound to a project and
 * its GitHub repository gets provisioned. Idempotent per session. No user auth yet (like
 * /api/preview/*); add an ownership check here when auth lands.
 */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as {
    sessionId?: string;
    title?: string;
  } | null;
  const sessionId = body?.sessionId?.trim();
  if (!sessionId || sessionId.length > 200) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const title =
    (body?.title ?? "").replace(/\s+/g, " ").trim().slice(0, 60) || "Untitled project";

  try {
    const result = await ensureProjectForSession({ sessionId, title });
    return NextResponse.json({ ok: true, projectId: result.projectId, state: result.state });
  } catch (error) {
    console.error("[projects] ensureProjectForSession failed", error);
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : "failed to create project" },
      { status: 500 },
    );
  }
}
