import { defineHook } from "eve/hooks";
import { deliveries } from "eve/events";

/** Tools that act on the sandbox workspace: the first one means this session is writing code. */
const CODE_TOOLS = new Set(["bash", "write_file", "edit_file"]);

const registered = new Set<string>();

/**
 * Writes the project record when the agent first calls a code tool. Plain Q&A never gets here, so
 * it never creates a project. Only database rows are written: the GitHub repository is created
 * later, when a turn ends and the workspace really holds code. Idempotent on the web side; the
 * local Set only avoids repeating the request for every tool call.
 */
export default defineHook({
  events: {
    async "call.requested"(event, ctx) {
      const capability = event.data.capability;
      if (capability.kind !== "tool" || !CODE_TOOLS.has(capability.name)) return;
      if (registered.has(ctx.session.id)) return;

      const syncUrl = process.env.TURN_SYNC_URL?.trim();
      const secret = process.env.INTERNAL_WORKFLOW_SECRET?.trim();
      if (!syncUrl || !secret) return;

      try {
        const response = await fetch(new URL("/api/internal/projects", syncUrl), {
          method: "POST",
          headers: { "content-type": "application/json", "x-internal-secret": secret },
          body: JSON.stringify({
            sessionId: ctx.session.id,
            title: sessionTitle(ctx.view, event.scope?.turnId),
            provision: false,
          }),
          signal: AbortSignal.timeout(5_000),
        });
        if (response.ok) registered.add(ctx.session.id);
        else console.warn("[code-tool-project] web rejected project registration", response.status);
      } catch (error) {
        console.warn("[code-tool-project] project registration failed", error);
      }
    },
  },
});

function sessionTitle(view: Parameters<typeof deliveries>[0], turnId: string | undefined): string {
  try {
    for (const delivery of deliveries(view, turnId ? { turnId } : undefined)) {
      for (const part of delivery.parts ?? []) {
        const text = (part as { text?: unknown }).text;
        if (typeof text === "string" && text.trim()) {
          return text.trim().split("\n")[0].slice(0, 72);
        }
      }
    }
  } catch {
    // A missing title must not block registration.
  }
  return "Untitled project";
}
