import { NextResponse } from "next/server";

import { touchChatSession } from "@/lib/persistence/chat-sessions";
import { isInternalRequest } from "@/lib/persistence/internal-auth";

export const runtime = "nodejs";

/**
 * Called by agent/hooks/chat-session.ts for every user message a turn takes in. Internal
 * (shared-secret) route: registers the session in the history list or bumps its last activity.
 */
export async function POST(request: Request) {
  if (!isInternalRequest(request)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const body = (await request.json().catch(() => null)) as {
    sessionId?: string;
    title?: string;
    externalKey?: string;
  } | null;
  const sessionId = body?.sessionId?.trim();
  const title = body?.title?.trim();
  if (!sessionId || sessionId.length > 200) {
    return NextResponse.json({ ok: false, error: "sessionId is required" }, { status: 400 });
  }
  if (!title || title.length > 120) {
    return NextResponse.json({ ok: false, error: "title (1-120 chars) is required" }, { status: 400 });
  }

  try {
    await touchChatSession({ sessionId, title, externalKey: body?.externalKey });
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("[chat-sessions] touchChatSession failed", error);
    return NextResponse.json({ ok: false, error: "failed to save chat session" }, { status: 500 });
  }
}
