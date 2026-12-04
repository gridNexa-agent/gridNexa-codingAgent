"use client";

import { PanelLeftCloseIcon, PanelLeftIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type ChatSessionItem = {
  readonly sessionId: string;
  readonly title: string;
  readonly lastActiveAt: string;
};

/**
 * Past conversations. The list is only a directory; opening one goes to /s/{sessionId}, where
 * AgentChat replays the messages from eve. Plain links on purpose: a full navigation remounts the
 * chat, which a client-side route change would not (see replaceSessionRoute in agent-chat.tsx).
 */
export function ChatHistory({
  activeSessionId,
  busy,
}: {
  readonly activeSessionId?: string;
  /** Refetch when a turn starts or ends: the first message adds the row, later ones reorder it. */
  readonly busy: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<readonly ChatSessionItem[]>([]);
  const [failed, setFailed] = useState(false);

  // `activeSessionId` and `busy` are refetch triggers, not values read inside the effect.
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/chat-sessions", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`status ${response.status}`);
        const data = (await response.json()) as { sessions?: ChatSessionItem[] };
        setItems(data.sessions ?? []);
        setFailed(false);
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setFailed(true);
      });
    return () => controller.abort();
  }, [activeSessionId, busy]);

  if (!open) {
    return (
      <aside className="hidden w-12 shrink-0 flex-col items-center border-r border-border md:flex">
        <Button
          aria-expanded={false}
          aria-label="Show history"
          className="mt-2"
          onClick={() => setOpen(true)}
          size="icon"
          type="button"
          variant="ghost"
        >
          <PanelLeftIcon className="size-4" />
        </Button>
      </aside>
    );
  }

  return (
    <aside className="hidden w-64 shrink-0 flex-col border-r border-border md:flex">
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-3 text-muted-foreground text-sm">
        History
        <Button
          aria-expanded
          aria-label="Hide history"
          onClick={() => setOpen(false)}
          size="icon"
          type="button"
          variant="ghost"
        >
          <PanelLeftCloseIcon className="size-4" />
        </Button>
      </div>
      <nav className="min-h-0 flex-1 overflow-y-auto p-2">
        {failed ? (
          <p className="px-2 py-1.5 text-muted-foreground text-xs">Unable to load history.</p>
        ) : items.length === 0 ? (
          <p className="px-2 py-1.5 text-muted-foreground text-xs">No conversations yet.</p>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {items.map((item) => (
              <li key={item.sessionId}>
                <a
                  aria-current={item.sessionId === activeSessionId ? "page" : undefined}
                  className={cn(
                    "block truncate rounded-md px-2 py-1.5 text-sm hover:bg-accent",
                    item.sessionId === activeSessionId && "bg-accent font-medium",
                  )}
                  href={`/s/${encodeURIComponent(item.sessionId)}`}
                  title={item.title}
                >
                  {item.title}
                </a>
              </li>
            ))}
          </ul>
        )}
      </nav>
    </aside>
  );
}
