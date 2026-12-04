import { ensureUserId } from "./installation-store";

/**
 * Placeholder owner identity until real auth lands (same default as POST /api/internal/projects).
 * Every GitHub BYO route resolves its user here, so adding login later means changing this one
 * function and nothing else.
 */
export const PLACEHOLDER_EXTERNAL_KEY = "local-dev";

export async function resolveRequestUserId(_request: Request): Promise<string> {
  return ensureUserId(PLACEHOLDER_EXTERNAL_KEY);
}
