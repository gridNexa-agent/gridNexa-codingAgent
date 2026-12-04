import { getSql } from "../db/client";

/** Per-user GitHub App installation (table `user_github_app_installations`). Holds no tokens. */
export type GithubInstallationBinding = {
  userId: string;
  installationId: number;
  githubAccountId: number;
  githubLogin: string;
};

type Row = {
  user_id: string;
  installation_id: string | number;
  github_account_id: string | number;
  github_login: string;
};

const fromRow = (row: Row): GithubInstallationBinding => ({
  userId: row.user_id,
  // bigint columns arrive as strings; GitHub ids are far below 2^53.
  installationId: Number(row.installation_id),
  githubAccountId: Number(row.github_account_id),
  githubLogin: row.github_login,
});

/** Resolves (creating on first sight) the platform user for a placeholder identity key. */
export async function ensureUserId(externalKey: string): Promise<string> {
  const [user] = await getSql()<{ id: string }[]>`
    insert into public.users (external_key)
    values (${externalKey})
    on conflict (external_key) do update set external_key = excluded.external_key
    returning id`;
  return user.id;
}

export async function readInstallationBinding(userId: string): Promise<GithubInstallationBinding | null> {
  const [row] = await getSql()<Row[]>`
    select user_id, installation_id, github_account_id, github_login
    from public.user_github_app_installations
    where user_id = ${userId}`;
  return row ? fromRow(row) : null;
}

/** The binding of the user who owns a project (used to mint tokens for BYO repositories). */
export async function readInstallationBindingForProject(
  projectId: string,
): Promise<GithubInstallationBinding | null> {
  const [row] = await getSql()<Row[]>`
    select i.user_id, i.installation_id, i.github_account_id, i.github_login
    from public.projects p
    join public.user_github_app_installations i on i.user_id = p.user_id
    where p.id = ${projectId}`;
  return row ? fromRow(row) : null;
}

/** An installation belongs to one user: a different user already holding it is a conflict. */
export async function writeInstallationBinding(
  binding: GithubInstallationBinding,
): Promise<{ ok: true } | { ok: false; reason: "installation_taken" }> {
  const sql = getSql();
  const [taken] = await sql<{ user_id: string }[]>`
    select user_id from public.user_github_app_installations
    where installation_id = ${binding.installationId} and user_id <> ${binding.userId}`;
  if (taken) return { ok: false, reason: "installation_taken" };

  await sql`
    insert into public.user_github_app_installations
      (user_id, installation_id, github_account_id, github_login)
    values
      (${binding.userId}, ${binding.installationId}, ${binding.githubAccountId}, ${binding.githubLogin})
    on conflict (user_id) do update set
      installation_id = excluded.installation_id,
      github_account_id = excluded.github_account_id,
      github_login = excluded.github_login`;
  return { ok: true };
}

export async function deleteInstallationBinding(userId: string): Promise<void> {
  await getSql()`delete from public.user_github_app_installations where user_id = ${userId}`;
}
