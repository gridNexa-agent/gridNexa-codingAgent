import { NextResponse } from "next/server";

import { listChatSessions } from "@/lib/persistence/chat-sessions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Browser entry point: the history list for the sidebar. Lists the placeholder owner's
 * conversations. No user auth yet (like /api/projects); resolve the signed-in user here, and
 * scope the query by it, when auth lands.
 */
export async function GET() {
  try {
    const sessions = await listChatSessions({});
    return NextResponse.json({ sessions });
  } catch (error) {
    console.error("[chat-sessions] listChatSessions failed", error);
    return NextResponse.json({ error: "failed to load chat sessions" }, { status: 500 });
  }
}
