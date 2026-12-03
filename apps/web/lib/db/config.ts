export type DbConfig = {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: boolean;
};

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(
      `Missing ${name}. Set DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD (and DB_SSL) for Postgres, ` +
        `or POSTGRES_URL (injected by the Vercel Supabase integration).`,
    );
  }
  return value;
}

function parsePort(raw: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid DB_PORT: ${raw}`);
  }
  return port;
}

function parseSsl(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "require";
}

/**
 * Connection URL injected by the Vercel Supabase integration (the pooled `POSTGRES_URL`).
 * Integration-managed variables are read-only in Vercel, so they cannot be aliased to DB_*.
 */
function fromConnectionUrl(raw: string): DbConfig {
  const url = new URL(raw);
  const sslmode = url.searchParams.get("sslmode");
  return {
    host: url.hostname,
    port: url.port ? parsePort(url.port) : 5432,
    database: decodeURIComponent(url.pathname.replace(/^\//, "")) || "postgres",
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    ssl: sslmode ? sslmode !== "disable" : true,
  };
}

/**
 * Reads DB_* from the process environment (local Docker or cloud Supabase). When DB_HOST is not
 * set, falls back to POSTGRES_URL so a Vercel Supabase integration works without extra variables.
 */
export function getDbConfig(): DbConfig {
  if (!process.env.DB_HOST?.trim()) {
    const url = process.env.POSTGRES_URL?.trim();
    if (url) return fromConnectionUrl(url);
  }
  return {
    host: required("DB_HOST"),
    port: parsePort(required("DB_PORT")),
    database: required("DB_NAME"),
    user: required("DB_USER"),
    password: required("DB_PASSWORD"),
    ssl: parseSsl(process.env.DB_SSL),
  };
}
