import { getSql } from "../db/client";

/**
 * Chat history directory (public.chat_sessions): which eve sessions exist, for the sidebar.
 * Message bodies live in eve and are replayed by session id; nothing about them is stored here.
 */

/** Placeholder owner until user auth exists; same identity the project tables use. */
export const DEFAULT_EXTERNAL_KEY = "local-dev";

export type ChatSessionSummary = {
  sessionId: string;
  title: string;
  createdAt: string;
  lastActiveAt: string;
};

/**
 * Registers the session on its first message and bumps `last_active_at` on later ones. The title
 * is only written on insert, so a conversation keeps the title of its first message. Idempotent;
 * a session id already owned by another user is left untouched.
 */
export async function touchChatSession(input: {
  sessionId: string;
  title: string;
  externalKey?: string;
}): Promise<void> {
  const externalKey = input.externalKey?.trim() || DEFAULT_EXTERNAL_KEY;
  await getSql().begin(async (tx) => {
    const [user] = await tx<{ id: string }[]>`
      insert into public.users (external_key)
      values (${externalKey})
      on conflict (external_key) do update set external_key = excluded.external_key
      returning id`;
    await tx`
      insert into public.chat_sessions (user_id, session_id, title)
      values (${user.id}, ${input.sessionId}, ${input.title})
      on conflict (session_id) do update set last_active_at = now()
      where chat_sessions.user_id = excluded.user_id`;
  });
}

/** Newest activity first. */
export async function listChatSessions(input: {
  externalKey?: string;
  limit?: number;
}): Promise<ChatSessionSummary[]> {
  const externalKey = input.externalKey?.trim() || DEFAULT_EXTERNAL_KEY;
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const rows = await getSql()<
    { session_id: string; title: string; created_at: Date; last_active_at: Date }[]
  >`
    select c.session_id, c.title, c.created_at, c.last_active_at
    from public.chat_sessions c
    join public.users u on u.id = c.user_id
    where u.external_key = ${externalKey}
    order by c.last_active_at desc
    limit ${limit}`;
  return rows.map((row) => ({
    sessionId: row.session_id,
    title: row.title,
    createdAt: row.created_at.toISOString(),
    lastActiveAt: row.last_active_at.toISOString(),
  }));
}
