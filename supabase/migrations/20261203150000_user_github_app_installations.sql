-- GitHub BYO: which GitHub App installation (a user's own GitHub account) each platform user
-- connected. One installation per user; an installation belongs to exactly one user.
-- Contains no tokens: installation access tokens are minted on demand from the App private key.

create table public.user_github_app_installations (
  user_id           uuid        primary key references public.users(id) on delete cascade,
  installation_id   bigint      not null unique,
  github_account_id bigint      not null,
  github_login      text        not null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create trigger user_github_app_installations_set_updated_at
  before update on public.user_github_app_installations
  for each row execute function public.set_updated_at();

-- Default-deny PostgREST anon/authenticated; server-side Postgres owner / service_role bypass RLS.
alter table public.user_github_app_installations enable row level security;
