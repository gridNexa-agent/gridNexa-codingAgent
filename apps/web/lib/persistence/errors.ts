import { FatalError, RetryableError } from "workflow";

/**
 * How a persistence failure should be treated by Workflow:
 * - retryable: transient (network, 5xx, rate limit, stale token) -> step retries
 * - fatal:     deterministic (bad config, missing permission, sandbox gone) -> no retry
 * - conflict:  remote diverged (non-fast-forward) -> no retry, task becomes `conflict`
 */
export class PersistenceError extends Error {
  constructor(
    message: string,
    readonly kind: "retryable" | "fatal" | "conflict",
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "PersistenceError";
  }
}

/** Prefix that survives the step -> workflow error boundary so the workflow can detect conflicts. */
export const CONFLICT_PREFIX = "CONFLICT: ";

export function isConflictMessage(message: string): boolean {
  return message.startsWith(CONFLICT_PREFIX);
}

/** Call from a `"use step"` catch block to map domain errors onto Workflow retry semantics. */
export function rethrowForWorkflow(error: unknown): never {
  if (error instanceof FatalError || error instanceof RetryableError) throw error;
  if (error instanceof PersistenceError) {
    if (error.kind === "retryable") {
      throw new RetryableError(error.message, { retryAfter: error.retryAfterMs ?? 2_000 });
    }
    throw new FatalError(
      error.kind === "conflict" ? `${CONFLICT_PREFIX}${error.message}` : error.message,
    );
  }
  // Unknown errors keep the default behavior: the step retries.
  throw error;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A sync cannot run because the repository itself is not provisioned. That is a dependency
 * failure, not a persistence failure: it must not freeze the repository (`unrecoverable`).
 */
export const PROVISION_BLOCKED_PREFIX = "Repository provisioning failed";

export function isProvisionBlockedMessage(message: string): boolean {
  return message.includes(PROVISION_BLOCKED_PREFIX);
}
