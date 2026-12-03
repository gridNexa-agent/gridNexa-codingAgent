import { NextResponse } from "next/server";
import { start } from "workflow/api";
import { HookConflictError } from "workflow/errors";

import { isInternalRequest } from "@/lib/persistence/internal-auth";
import { type SyncOutcome } from "@/lib/persistence/store";
import { triggerTurnSync } from "@/lib/persistence/sync-trigger";
import { bootstrapProject } from "@/workflows/bootstrap-project";

export const runtime = "nodejs";

const OUTCOMES: readonly SyncOutcome[] = ["completed", "failed", "cancelled"];

/**
 * Called by the Eve `turn.settled` hook. Hooks are not retried, so this route only registers the
 * checkpoint (DB row) and starts a durable workflow; everything slow happens there:
 * - session bound to a project -> `syncTurn` (commit + push this turn)
 * - session without a project  -> `bootstrapProject`, which creates the project and repository
 *   only if the agent has produced code (otherwise nothing is created).
 */
export async function POST(request: Request) {
  if (!isInternalRequest(request)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const body = (await request.json().catch(() => null)) as {
    sessionId?: string;
    turnId?: string;
    outcome?: string;
    title?: string;
  } | null;
  const outcome = OUTCOMES.find((value) => value === body?.outcome);
  if (!body?.sessionId || !body.turnId || !outcome) {
    return NextResponse.json(
      { ok: false, error: "sessionId, turnId and outcome (completed|failed|cancelled) are required" },
      { status: 400 },
    );
  }
  const { sessionId, turnId } = body;
  const title = typeof body.title === "string" ? body.title.slice(0, 200) : "";

  const result = await triggerTurnSync({ sessionId, turnId, outcome, title });
  if (result.kind === "started") {
    return NextResponse.json({ ok: true, runId: result.runId }, { status: 202 });
  }
  if (result.kind === "duplicate") {
    return NextResponse.json({ ok: true, duplicate: true, runId: result.runId }, { status: 200 });
  }

  // No project yet: decide inside the workflow whether this session has produced code.
  try {
    const run = await start(bootstrapProject, [{ sessionId, turnId, outcome, title }], {
      experimental_hook: { token: `bootstrap:${sessionId}:${turnId}` },
    });
    return NextResponse.json({ ok: true, bootstrapping: true, runId: run.runId }, { status: 202 });
  } catch (error) {
    if (HookConflictError.is(error)) {
      return NextResponse.json(
        { ok: true, bootstrapping: true, duplicate: true, runId: error.conflictingRunId },
        { status: 200 },
      );
    }
    throw error;
  }
}
