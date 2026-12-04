-- Chat history directory: one row per eve session, so the web UI can list past conversations.
-- Message bodies are NOT stored here: eve already persists them and replays them by session id.
-- Separate from public.sessions, which only binds sessions that wrote code to a project.

create table public.chat_sessions (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references public.users(id) on delete cascade,
  session_id     text not null unique,
  title          text not null,
  created_at     timestamptz not null default now(),
  last_active_at timestamptz not null default now()
);

create index chat_sessions_user_active_idx
  on public.chat_sessions (user_id, last_active_at desc);

-- Default-deny PostgREST anon/authenticated, like the other tables; the server connects directly.
alter table public.chat_sessions enable row level security;
