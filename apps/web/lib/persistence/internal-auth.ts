import { timingSafeEqual } from "node:crypto";

/**
 * Shared-secret check for server-to-server routes (eve hook -> web, operator tooling).
 * Fails closed when INTERNAL_WORKFLOW_SECRET is unset.
 */
export function isInternalRequest(request: Request): boolean {
  const expected = process.env.INTERNAL_WORKFLOW_SECRET?.trim();
  if (!expected) return false;
  const actual = Buffer.from(request.headers.get("x-internal-secret") ?? "");
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}
