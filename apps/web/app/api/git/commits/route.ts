import { NextResponse } from "next/server";

import { getSessionGitLog } from "@/lib/persistence/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Per-turn commit log of a session (git_sync_tasks) for the workspace Git tab. */
export async function GET(request: Request) {
  const sessionId = new URL(request.url).searchParams.get("sessionId")?.trim();
  if (!sessionId) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  return NextResponse.json(await getSessionGitLog(sessionId));
}
