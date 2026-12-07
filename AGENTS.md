# eve Agent App

This project uses the eve framework: an agent is a directory of files under `agent/`, and eve compiles and runs it.

## Package management

Use pnpm for all dependency management and script execution in this project, with Node.js 26.x. Use the developer's installed pnpm with lockfile v9 support (pnpm 9 or newer); do not pin or auto-download another package-manager version without an explicit request. Keep `managePackageManagerVersions: false` in `pnpm-workspace.yaml`. Commit `pnpm-lock.yaml` as the only dependency lockfile; do not introduce lockfiles from other package managers.

Run `pnpm install --frozen-lockfile` for a reproducible install, `pnpm dev` for development, `pnpm typecheck` for type checking, and `pnpm build` for a build. Invoke the local eve CLI with `pnpm exec eve <command>`, including registry searches, integration setup, linking, and deployment. Preserve pnpm usage when an installer adds scripts or apps.

For a content-only change to the root agent's identity, purpose, tone, or response guidelines, edit its existing authored instructions. Fresh projects use `agent/instructions.md`; a project may instead use `agent/instructions.ts` or files under `agent/instructions/`. You do not need to read the framework docs for a content-only instructions change. A fresh project already has its selected model in `agent/agent.ts`; preserve that file unless the user asks to change the model.

## Read the docs before writing code

```sh
ls node_modules/eve/docs
```

Start with `docs/README.md`: it maps each task to the page that covers it. Read that page before authoring tools, connections, channels, skills, subagents, schedules, or deployment. In a workspace or local package install, resolve the installed `eve` package location first. If the package docs are missing, use https://eve.dev/docs.

Use a bounded authoring loop:

1. Read the relevant page and inspect only files you will modify or need to imitate.
2. Stop discovery once the file location, imports, and definition shape are clear. Implement the smallest complete behavior the user requested.
3. Run one narrow verification. Expand investigation only when it fails or the request needs project-specific details.

Follow links or inspect public types only when the routed page leaves the task unanswered. Do not recursively glob `node_modules`, enumerate the entire docs tree, or read unrelated scaffold files when the direct path is known. Package-manager links can hide files from recursive glob tools even though direct reads work.

Keep the bundle small: import SDK clients inside the functions that use them, and keep one version of each dependency. See `docs/guides/deployment/index.md#keep-the-bundle-small`.

## Prefer an existing integration

When a task names an external product or service, search the registry before implementing its integration. For a generic capability, author a tool instead.

```sh
eve registry search <query> --json
eve registry view <item>
```

Prefer items whose `implementation` is `native`; use Chat SDK adapters when no native channel fits. `registry view` links the item's documentation.

Install without driving interactive prompts:

```sh
eve add <item> --non-interactive
```

Exit code 0 means setup completed, 1 failed, and 2 needs an answer or a prerequisite. On exit 2, run the `next.command` from the final NDJSON event. For a non-secret question, replace its `<JSON value>` answer placeholder with the answer you collected; string values need JSON quotes. Never pass a secret in `--answer`. See `docs/install-integrations.mdx` for setup prerequisites.

## Use eve for Vercel operations

Use eve to link and deploy Vercel projects:

```sh
eve link --non-interactive --project <name-or-id> [--team <team-id-or-slug>]
eve deploy --non-interactive --yes [--project <name-or-id>]
```

A setup may report `eve link` as a prerequisite; run it, then retry the continuation. When a completed setup event has `deploymentRequired: true`, run the `next` command it reports.

## Environments and database

There are two environments. Do not mix them up.

- **Production (Vercel):** the app is deployed to Vercel with its built-in Supabase database. Connection settings come from Vercel project environment variables (for example `POSTGRES_URL_NON_POOLING`, the direct connection, and `POSTGRES_URL`, the pooled one). Read them with `vercel env pull <file> --environment=production --yes`, use the file, and delete it right away. Never print these values or commit them.
- **Local:** `pnpm dev:web` and `pnpm dev` use the local Supabase stack in Docker. Its database container is `supabase_db_gridnexa-codingagent`, and `DB_*` in the root `.env.local` (the only local env file; `dev:web` loads it via `scripts/next-with-root-env.mjs`) points at it. `pnpm db:up` / `pnpm db:down` start and stop the stack; `pnpm db:psql` opens a shell in the container.

Schema lives in `supabase/migrations/*.sql`, named `<timestamp>_<name>.sql`. Nothing in the repo applies them automatically. Apply each new file to both databases yourself, in timestamp order.

- **Local:** `docker exec -i supabase_db_gridnexa-codingagent psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/migrations/<file>.sql`. Do not run `pnpm db:reset` unless the user asks for it: it drops local data and replays every migration.
- **Production:** check first. The `supabase_migrations.schema_migrations` table on production lists applied versions; a file whose version is already there has been applied. Before changing production, confirm with the user. Apply new files with the direct connection string from Vercel (not the pooled one), in one transaction, and keep the pulled env file out of the repo and out of output.

The `supabase` CLI is not installed in this environment, so use `psql` (through the local container, or a host-installed client) as above.

## Validate the change

Run the validation the task requests. When it does not establish the behavior you changed, run the narrowest relevant check.
