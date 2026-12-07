// Run `next <args>` inside apps/web with the repo-root `.env.local` loaded.
//
// Why not `node --env-file=...`: Next forwards the parent's Node flags to its
// worker processes through NODE_OPTIONS, and Node rejects `--env-file*` there.
// Loading the file here only puts values in process.env, which children inherit.
//
// Usage: node scripts/next-with-root-env.mjs <dev|build|start> [next args...]
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const webDir = fileURLToPath(new URL("../apps/web/", import.meta.url));
const envFile = fileURLToPath(new URL("../.env.local", import.meta.url));

// loadEnvFile never overrides variables that are already set in the shell.
if (existsSync(envFile)) process.loadEnvFile(envFile);

const require = createRequire(root + "package.json");
const nextBin = require.resolve("next/dist/bin/next");

const child = spawn(process.execPath, [nextBin, ...process.argv.slice(2)], {
  cwd: webDir,
  stdio: "inherit",
  env: process.env,
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
