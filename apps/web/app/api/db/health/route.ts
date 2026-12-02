import { NextResponse } from "next/server";

import { checkDbConnection, getDbConfig } from "@/lib/db";

export const runtime = "nodejs";

export async function GET() {
  try {
    const config = getDbConfig();
    const health = await checkDbConnection();
    return NextResponse.json({
      ok: health.ok,
      result: health.result,
      target: {
        host: config.host,
        port: config.port,
        database: config.database,
        user: config.user,
        ssl: config.ssl,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown database error";
    return NextResponse.json({ ok: false, error: message }, { status: 503 });
  }
}
