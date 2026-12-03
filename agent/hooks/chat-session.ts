import { defineHook } from "eve/hooks";

import { chatTitleFrom } from "../lib/chat-title";

/**
 * Keeps the web UI's chat history list current. Every user message a turn takes in upserts one
 * directory row (session id, title, last activity) in apps/web; message bodies stay in eve and
 * are replayed by session id. The title only applies when the row is created, so later messages
 * just move the conversation to the top. Hooks are not retried by eve and errors are swallowed,
 * so a web outage never fails the user's turn. Skipped when TURN_SYNC_URL is unset.
 */
export default defineHook({
  events: {
    async "delivery.consumed"(event, ctx) {
      // Context-only and file-only deliveries have no text to title a conversation with.
      const title = chatTitleFrom(event.data.parts);
      if (!title) return;

      const syncUrl = process.env.TURN_SYNC_URL?.trim();
      const secret = process.env.INTERNAL_WORKFLOW_SECRET?.trim();
      if (!syncUrl || !secret) return;

      try {
        const response = await fetch(new URL("/api/internal/chat-sessions", syncUrl), {
          method: "POST",
          headers: { "content-type": "application/json", "x-internal-secret": secret },
          body: JSON.stringify({ sessionId: ctx.session.id, title }),
          signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) {
          console.warn("[chat-session] web rejected history upsert", {
            status: response.status,
            sessionId: ctx.session.id,
          });
        }
      } catch (error) {
        console.warn("[chat-session] history upsert failed", {
          sessionId: ctx.session.id,
          error,
        });
      }
    },
  },
});
