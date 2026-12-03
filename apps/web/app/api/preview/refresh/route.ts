import { NextResponse } from "next/server";

import { refreshSessionPreview } from "@/lib/sandbox/session-preview";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Syncs the preview with the files on disk (after an agent turn, or when the page loads).
 * Revives the gateway / dev server when the sandbox was restarted, then tells the client to do a
 * full iframe reload. A no-op (`action: "disabled"`) unless the user started a preview.
 */
export async function POST(request: Request) {
  let sessionId: string | undefined;
  try {
    const body = (await request.json()) as { sessionId?: string };
    sessionId = body.sessionId?.trim();
  } catch {
    sessionId = undefined;
  }

  if (!sessionId) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }

  try {
    const result = await refreshSessionPreview(sessionId);
    if (result.action === "disabled") {
      return NextResponse.json({ action: "disabled", sessionId });
    }
    return NextResponse.json({
      action: result.action,
      sessionId,
      url: result.preview.url,
      sandboxId: result.preview.sandboxId,
      appRoot: result.preview.appRoot,
      mode: result.preview.mode,
    });
  } catch (error) {
    // The preview may be mid-edit (nothing runnable yet); the client keeps what it shows.
    return NextResponse.json(
      { action: "failed", error: error instanceof Error ? error.message : "Failed to refresh preview" },
      { status: 500 },
    );
  }
}
