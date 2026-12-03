-- provisionProject records why provisioning failed, separately from sync_error (turn checkpoints).
alter table public.project_repositories
  add column provision_error text;
