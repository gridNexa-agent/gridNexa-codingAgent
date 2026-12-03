import postgres from "postgres";

import { getDbConfig } from "@/lib/db/config";

export type Sql = ReturnType<typeof postgres>;

declare global {
  var __gridnexaSql: Sql | undefined;
}

function createSql(): Sql {
  const config = getDbConfig();
  return postgres({
    host: config.host,
    port: config.port,
    database: config.database,
    username: config.user,
    password: config.password,
    ssl: config.ssl ? "require" : false,
    // Supabase's transaction pooler (port 6543) does not support prepared statements.
    prepare: false,
    max: 10,
    idle_timeout: 20,
    connect_timeout: 10,
  });
}

/** Shared server-side Postgres client (local Supabase stack or cloud). */
export function getSql(): Sql {
  if (!globalThis.__gridnexaSql) {
    globalThis.__gridnexaSql = createSql();
  }
  return globalThis.__gridnexaSql;
}

export async function checkDbConnection(): Promise<{ ok: true; result: number }> {
  const sql = getSql();
  const rows = await sql<{ result: number }[]>`select 1::int as result`;
  const result = rows[0]?.result;
  if (result !== 1) {
    throw new Error("Postgres health check did not return 1");
  }
  return { ok: true, result };
}
