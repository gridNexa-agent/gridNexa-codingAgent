-- Project code persistence schema: 6 tables + turn/sync CAS RPCs.
-- Design principles:
--   1. Postgres stores bindings, state machines, and commit facts; code blobs live in GitHub.
--   2. One state machine per table; both success and failure surfaces are explicit.
--   3. All check-then-write concurrency transitions happen atomically in DB RPCs.

-- ---------------------------------------------------------------------------
-- Shared trigger helper
-- ---------------------------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- 1. users — ownership anchor (placeholder external_key before Auth)
-- ---------------------------------------------------------------------------
create table public.users (
  id           uuid primary key default gen_random_uuid(),
  external_key text not null unique,
  display_name text,
  created_at   timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 2. projects — static project metadata (no active_session_id concurrency hotspot)
-- ---------------------------------------------------------------------------
create table public.projects (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references public.users(id) on delete cascade,
  title      text not null,
  slug       text not null,
  status     text not null default 'active'
             check (status in ('active', 'archived')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, slug)
);

create index projects_user_updated_idx
  on public.projects (user_id, updated_at desc);

create trigger projects_set_updated_at
  before update on public.projects
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- 3. project_repositories — 1:1 GitHub source of truth + sync health + safety valve
-- ---------------------------------------------------------------------------
create table public.project_repositories (
  id                        uuid primary key default gen_random_uuid(),
  project_id                uuid not null unique references public.projects(id) on delete cascade,
  github_owner              text not null,
  github_repo               text not null,
  default_branch            text not null default 'main',
  visibility                text not null default 'private'
                            check (visibility in ('private', 'public')),
  html_url                  text,
  clone_url                 text,
  head_sha                  text,

  provision_status          text not null default 'pending'
                            check (provision_status in ('pending', 'ready', 'error')),
  provision_workflow_run_id text,

  sync_status               text not null default 'idle'
                            check (sync_status in ('idle', 'queued', 'syncing', 'synced', 'error', 'conflict')),
  sync_error                text,
  unrecoverable             boolean not null default false,

  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  unique (github_owner, github_repo)
);

create trigger project_repositories_set_updated_at
  before update on public.project_repositories
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- 4. sessions — Eve session <-> project binding + turn-level writer mutex
-- ---------------------------------------------------------------------------
create table public.sessions (
  eve_session_id text primary key,
  project_id     uuid not null references public.projects(id) on delete cascade,
  user_id        uuid not null references public.users(id) on delete cascade,
  role           text not null default 'primary'
                 check (role in ('primary', 'viewer')),

  sandbox_name   text,
  last_seen_at   timestamptz not null default now(),

  turn_status    text not null default 'idle'
                 check (turn_status in ('idle', 'pending', 'running', 'cancelling')),
  active_turn_id text,
  turn_revision  bigint not null default 0 check (turn_revision >= 0),

  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),

  -- Invariant: idle has no active_turn_id; active states must identify the turn.
  check (
    (turn_status = 'idle' and active_turn_id is null)
    or (turn_status <> 'idle' and active_turn_id is not null)
  )
);

-- Hard DB guarantee: at most one primary writer session per project at any time.
create unique index sessions_one_primary_per_project
  on public.sessions (project_id)
  where role = 'primary';

create index sessions_project_id_idx on public.sessions (project_id);
create index sessions_user_id_idx on public.sessions (user_id);

create trigger sessions_set_updated_at
  before update on public.sessions
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- 5. project_revisions — append-only record of commits pushed to remote
-- ---------------------------------------------------------------------------
create table public.project_revisions (
  id             uuid primary key default gen_random_uuid(),
  project_id     uuid not null references public.projects(id) on delete cascade,
  eve_session_id text not null references public.sessions(eve_session_id) on delete cascade,
  commit_sha     text not null,
  branch         text not null default 'main',
  message        text,
  source         text not null
                 check (source in ('turn_end', 'manual_save', 'sandbox_restore')),
  created_at     timestamptz not null default now(),
  unique (project_id, commit_sha)
);

create index project_revisions_project_created_idx
  on public.project_revisions (project_id, created_at desc);

-- ---------------------------------------------------------------------------
-- 6. git_sync_tasks — reliable, idempotent per-turn checkpoint execution
-- ---------------------------------------------------------------------------
create table public.git_sync_tasks (
  session_id       text not null references public.sessions(eve_session_id) on delete cascade,
  run_id           text not null,
  user_id          uuid not null references public.users(id) on delete cascade,

  status           text not null default 'pending'
                   check (status in ('pending', 'syncing', 'synced', 'no_changes', 'error', 'conflict')),
  outcome          text not null
                   check (outcome in ('completed', 'failed', 'cancelled')),
  commit_message   text,

  local_commit_sha text,
  remote_sha       text,
  attempt_count    int not null default 0 check (attempt_count >= 0),
  last_error       text,
  workflow_run_id  text,

  lease_owner      text,
  lease_expires_at timestamptz,

  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  primary key (session_id, run_id)
);

create index git_sync_tasks_session_status_idx
  on public.git_sync_tasks (session_id, status);

create index git_sync_tasks_active_lease_idx
  on public.git_sync_tasks (lease_expires_at)
  where status in ('pending', 'syncing');

create trigger git_sync_tasks_set_updated_at
  before update on public.git_sync_tasks
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Row Level Security: default-deny PostgREST anon/authenticated until Auth is wired.
-- Server-side Postgres owner and Supabase service_role bypass RLS.
-- ---------------------------------------------------------------------------
alter table public.users enable row level security;
alter table public.projects enable row level security;
alter table public.project_repositories enable row level security;
alter table public.sessions enable row level security;
alter table public.project_revisions enable row level security;
alter table public.git_sync_tasks enable row level security;

-- ---------------------------------------------------------------------------
-- 7. CAS RPCs (security definer, locked search_path, service_role only)
-- ---------------------------------------------------------------------------

-- 7a. Claim turn write lock (optimistic lock + primary role + unrecoverable safety valve).
create or replace function public.cas_claim_turn(
  p_session_id        text,
  p_expected_revision bigint,
  p_turn_id           text
)
returns setof public.sessions
language sql
security definer
set search_path = ''
as $$
  update public.sessions as s
  set
    turn_status    = 'running',
    active_turn_id = p_turn_id,
    turn_revision  = s.turn_revision + 1,
    last_seen_at   = now(),
    updated_at     = now()
  where s.eve_session_id = p_session_id
    and s.role = 'primary'
    and s.turn_revision = p_expected_revision
    and s.turn_status = 'idle'
    and p_turn_id is not null
    and length(trim(p_turn_id)) > 0
    and not exists (
      select 1
      from public.project_repositories as r
      where r.project_id = s.project_id
        and r.unrecoverable = true
    )
  returning s.*;
$$;

-- 7b. Mark an active turn as cancelling without bumping turn_revision,
--     so the running worker's release CAS with its claimed revision still succeeds.
create or replace function public.cas_cancel_turn(
  p_session_id text,
  p_turn_id    text
)
returns setof public.sessions
language sql
security definer
set search_path = ''
as $$
  update public.sessions as s
  set
    turn_status = 'cancelling',
    updated_at  = now()
  where s.eve_session_id = p_session_id
    and s.active_turn_id = p_turn_id
    and s.turn_status in ('pending', 'running')
  returning s.*;
$$;

-- 7c. Release turn lock on turn end (completed / failed / cancelled).
--     Fenced by both expected_revision and active_turn_id so a stale worker cannot clear a newer turn.
create or replace function public.cas_release_turn(
  p_session_id        text,
  p_expected_revision bigint,
  p_turn_id           text
)
returns setof public.sessions
language sql
security definer
set search_path = ''
as $$
  update public.sessions as s
  set
    turn_status    = 'idle',
    active_turn_id = null,
    turn_revision  = s.turn_revision + 1,
    last_seen_at   = now(),
    updated_at     = now()
  where s.eve_session_id = p_session_id
    and s.turn_revision = p_expected_revision
    and s.active_turn_id = p_turn_id
    and s.turn_status in ('pending', 'running', 'cancelling')
  returning s.*;
$$;

-- 7d. Claim a git sync task lease atomically.
--     Guards against terminal states, retry exhaustion, active foreign leases, and unrecoverable repos.
create or replace function public.cas_claim_sync_task(
  p_session_id    text,
  p_run_id        text,
  p_owner         text,
  p_lease_seconds int default 60,
  p_max_attempts  int default 5
)
returns setof public.git_sync_tasks
language sql
security definer
set search_path = ''
as $$
  update public.git_sync_tasks as t
  set
    status           = 'syncing',
    attempt_count    = t.attempt_count + 1,
    lease_owner      = p_owner,
    lease_expires_at = now() + make_interval(secs => greatest(p_lease_seconds, 1)),
    updated_at       = now()
  from public.sessions as s
  left join public.project_repositories as r
    on r.project_id = s.project_id
  where t.session_id = p_session_id
    and t.run_id = p_run_id
    and s.eve_session_id = t.session_id
    and p_owner is not null
    and length(trim(p_owner)) > 0
    and coalesce(r.unrecoverable, false) = false
    and t.status not in ('synced', 'no_changes', 'conflict')
    and t.attempt_count < p_max_attempts
    and (
      t.lease_expires_at is null
      or t.lease_expires_at < now()
      or t.lease_owner = p_owner
    )
  returning t.*;
$$;

-- Lock down RPC execution from public/anon/authenticated; only server roles may invoke.
revoke all on function public.cas_claim_turn(text, bigint, text) from public, anon, authenticated;
revoke all on function public.cas_cancel_turn(text, text) from public, anon, authenticated;
revoke all on function public.cas_release_turn(text, bigint, text) from public, anon, authenticated;
revoke all on function public.cas_claim_sync_task(text, text, text, int, int) from public, anon, authenticated;

grant execute on function public.cas_claim_turn(text, bigint, text) to service_role;
grant execute on function public.cas_cancel_turn(text, text) to service_role;
grant execute on function public.cas_release_turn(text, bigint, text) to service_role;
grant execute on function public.cas_claim_sync_task(text, text, text, int, int) to service_role;
