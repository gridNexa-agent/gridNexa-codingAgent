import { NextResponse } from "next/server";

import { isInternalRequest } from "@/lib/persistence/internal-auth";
import { getProjectStatus } from "@/lib/persistence/store";

export const runtime = "nodejs";

/** Poll provisioning / sync state (provision_status, sync_status, head_sha). */
export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  if (!isInternalRequest(request)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  const { projectId } = await context.params;
  if (!/^[0-9a-f-]{36}$/i.test(projectId)) {
    return NextResponse.json({ ok: false, error: "invalid projectId" }, { status: 400 });
  }
  const status = await getProjectStatus(projectId);
  if (!status) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
  return NextResponse.json({ ok: true, project: status });
}
