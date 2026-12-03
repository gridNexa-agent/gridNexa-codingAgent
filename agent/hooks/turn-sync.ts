import { defineHook } from "eve/hooks";
import { deliveries } from "eve/events";

/**
 * Turn-end trigger for project persistence. Hooks are not retried by eve, so this only
 * notifies apps/web, which registers the checkpoint and starts the durable `syncTurn`
 * workflow (retries, leases and idempotency live there). Errors are swallowed so a web
 * outage never fails the user's turn. Skipped entirely when TURN_SYNC_URL is unset.
 */
export default defineHook({
  events: {
    async "turn.settled"(event, ctx) {
      const url = process.env.TURN_SYNC_URL?.trim();
      const secret = process.env.INTERNAL_WORKFLOW_SECRET?.trim();
      if (!url || !secret) return;

      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-internal-secret": secret },
          body: JSON.stringify({
            sessionId: ctx.session.id,
            turnId: event.data.turnId,
            outcome: event.data.outcome,
            title: turnTitle(ctx.view, event.data.turnId),
          }),
          signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) {
          console.warn("[turn-sync] web rejected checkpoint trigger", {
            status: response.status,
            sessionId: ctx.session.id,
            turnId: event.data.turnId,
          });
        }
      } catch (error) {
        console.warn("[turn-sync] checkpoint trigger failed", {
          sessionId: ctx.session.id,
          turnId: event.data.turnId,
          error,
        });
      }
    },
  },
});

/** First line of the user's message that started the turn; becomes the commit subject. */
function turnTitle(view: Parameters<typeof deliveries>[0], turnId: string): string {
  try {
    for (const delivery of deliveries(view, { turnId })) {
      for (const part of delivery.parts ?? []) {
        const text = (part as { text?: unknown }).text;
        if (typeof text === "string" && text.trim()) {
          return text.trim().split("\n")[0].slice(0, 72);
        }
      }
    }
  } catch {
    // A missing title must never block the checkpoint.
  }
  return "";
}
