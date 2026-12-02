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
      `Missing ${name}. Set DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD (and DB_SSL) for Postgres.`,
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

/** Reads DB_* from the process environment (local Docker or cloud Supabase). */
export function getDbConfig(): DbConfig {
  return {
    host: required("DB_HOST"),
    port: parsePort(required("DB_PORT")),
    database: required("DB_NAME"),
    user: required("DB_USER"),
    password: required("DB_PASSWORD"),
    ssl: parseSsl(process.env.DB_SSL),
  };
}
