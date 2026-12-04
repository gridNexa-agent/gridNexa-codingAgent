import { Sandbox } from "@vercel/sandbox";

import { previewConfig } from "@/config/preview.config";
import { readCommandResult, readCommandText } from "@/lib/sandbox/command-output";
import { eveVercelSandboxName } from "@/lib/sandbox/eve-session-name";
import {
  analyzeHtml,
  devCommand,
  installCommand,
  pickPackageManager,
  readPackageInfo,
  type PackageInfo,
  type PackageManager,
} from "@/lib/sandbox/preview/detect";
import { GATEWAY_SOURCE, GATEWAY_VERSION, PROBE_SOURCE } from "@/lib/sandbox/preview/gateway-source";

/**
 * Session preview, framework-agnostic.
 *
 *   public sandbox port  ->  gateway (inside the sandbox)  ->  static directory
 *                                                          \->  project's own dev server
 *
 * What to run is decided by what the files ARE, not by which framework made them:
 *   1. package.json declares `dev` / `start`        -> run it as a dev server, find the port it opened
 *   2. a finished .html page (browser-runnable)     -> serve the directory statically
 *   3. an index.html that is a *source template*    -> needs (1); falls back to built output (dist/...)
 *      (points at /src/main.jsx, .vue, .ts, bare `import "react"`, ...)
 */

const WORKSPACE_ROOT = previewConfig.workingDirectory;
const RUNTIME_DIR = previewConfig.runtimeDir;
const GATEWAY_PATH = `${RUNTIME_DIR}/gateway.mjs`;
const PROBE_PATH = `${RUNTIME_DIR}/probe.mjs`;
const TARGET_PATH = `${RUNTIME_DIR}/target.json`;
const DEV_PID_PATH = `${RUNTIME_DIR}/dev.pid`;
/** "<pid> <startTime>": identifies the dev server so a recycled pid is never killed by mistake. */
const DEV_ID_PATH = `${RUNTIME_DIR}/dev.id`;
/** Exists while the user wants a preview running (set on start, cleared on stop). */
const ENABLED_PATH = `${RUNTIME_DIR}/enabled`;
const LOCK_PATH = `${RUNTIME_DIR}/launch.lock`;
const LOCK_STALE_MINUTES = 6;
const LOCK_WAIT_MS = 150_000;
const DEV_LOG_PATH = `${RUNTIME_DIR}/dev.log`;
const GATEWAY_LOG_PATH = `${RUNTIME_DIR}/gateway.log`;

/** Build output directories that may hold a finished static page. */
const BUILD_OUTPUT_DIRS = ["dist", "build", "out"];

function authParams() {
  if (
    process.env.VERCEL_TOKEN &&
    process.env.VERCEL_TEAM_ID &&
    process.env.VERCEL_PROJECT_ID
  ) {
    return {
      teamId: process.env.VERCEL_TEAM_ID,
      projectId: process.env.VERCEL_PROJECT_ID,
      token: process.env.VERCEL_TOKEN,
    };
  }
  return {};
}

export type PreviewMode = "static" | "dev-server";

export type SessionPreviewHandle = {
  sandbox: Sandbox;
  sandboxId: string;
  url: string;
  appRoot: string;
  mode: PreviewMode;
};

type GatewayTarget =
  | { mode: "none" }
  | { mode: "static"; root: string; entry: string | null }
  | { mode: "proxy"; host: string; port: number };

type GatewayHealth = {
  ok: boolean;
  version: string;
  target: GatewayTarget;
  upstreamUp: boolean;
};

type PreviewPlan =
  | { kind: "static"; root: string; entry: string | null; reason: string }
  | {
      kind: "dev-server";
      root: string;
      script: "dev" | "start";
      manager: PackageManager;
      info: PackageInfo;
    }
  | { kind: "none"; reason: string };

// ---------------------------------------------------------------------------
// sandbox helpers
// ---------------------------------------------------------------------------

async function exec(sandbox: Sandbox, cmd: string, args: string[], cwd = "/") {
  const result = await sandbox.runCommand({ cmd, args, cwd });
  return readCommandResult(result);
}

async function sh(sandbox: Sandbox, script: string, cwd = "/", ...args: string[]) {
  return exec(sandbox, "sh", ["-c", script, "sh", ...args], cwd);
}

async function writeSandboxFile(sandbox: Sandbox, path: string, content: string): Promise<void> {
  try {
    await sandbox.writeFiles([{ path, content: Buffer.from(content, "utf-8") }]);
    return;
  } catch {
    // Fall through to shell write — some sandbox sessions reject certain writeFiles shapes.
  }

  const encoded = Buffer.from(content, "utf-8").toString("base64");
  const result = await exec(sandbox, "sh", [
    "-c",
    'mkdir -p "$(dirname "$1")" && printf %s "$2" | base64 -d > "$1"',
    "write",
    path,
    encoded,
  ]);
  if (!result.success) {
    throw new Error(`Failed to write ${path}: ${result.stderr || result.stdout}`);
  }
}

async function readText(sandbox: Sandbox, path: string): Promise<string | null> {
  const result = await exec(sandbox, "cat", [path]);
  return result.success ? result.stdout : null;
}

async function listDir(sandbox: Sandbox, dir: string): Promise<string[]> {
  const result = await exec(sandbox, "ls", ["-1A", dir]);
  if (!result.success) return [];
  return result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
}

async function tailLog(sandbox: Sandbox, path: string, lines = 40): Promise<string> {
  const result = await sh(sandbox, 'tail -n "$2" "$1" 2>/dev/null || true', "/", path, String(lines));
  return result.stdout.trim();
}

function withLog(message: string, log: string): string {
  return log ? `${message}\n--- log ---\n${log}` : message;
}

// ---------------------------------------------------------------------------
// connect / locate project
// ---------------------------------------------------------------------------

export async function connectEveSessionSandbox(sessionId: string): Promise<{
  sandbox: Sandbox;
  sandboxId: string;
  url: string;
}> {
  const sandboxId = eveVercelSandboxName(sessionId);
  try {
    const sandbox = await Sandbox.get({
      name: sandboxId,
      resume: true,
      ...authParams(),
    });
    return {
      sandbox,
      sandboxId,
      url: sandbox.domain(previewConfig.gatewayPort),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Session sandbox not open yet (${sandboxId}). Send a coding message so the agent creates files in the Eve workspace first. ${message}`,
    );
  }
}

/** How deep below the workspace root a previewable project may live (e.g. todo-app/frontend). */
const APP_ROOT_SEARCH_DEPTH = 4;

/** Directory names that usually hold the browser-facing app in a multi-package repo. */
const FRONTEND_DIR_HINT = /^(front-?end|web|client|ui|app|site|www|admin|packages?)$/i;

function dirnameOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

function depthBelowRoot(dir: string): number {
  if (dir === WORKSPACE_ROOT) return 0;
  return dir.slice(WORKSPACE_ROOT.length + 1).split("/").length;
}

/**
 * Picks the directory to preview. Projects are not always at the workspace root: a full-stack
 * repo often looks like `todo-app/frontend` + `todo-app/backend`, so we search several levels deep.
 *
 *   1. a directory whose package.json declares `dev` / `start` (shallowest; frontend-looking names first)
 *   2. a directory holding a finished-looking .html page (shallowest)
 *   3. the workspace root
 *
 * Build output (dist/build/out), dependencies, VCS and dot directories are never candidates —
 * they are looked at later, relative to the chosen root.
 */
async function resolveAppRoot(sandbox: Sandbox): Promise<string> {
  const listing = await sh(
    sandbox,
    [
      `find "$1" -maxdepth ${APP_ROOT_SEARCH_DEPTH + 1} \\`,
      "  \\( -name node_modules -o -name target -o -name dist -o -name build -o -name out -o -name '.*' \\) -prune -o \\",
      "  -type f \\( -name package.json -o -name '*.html' -o -name '*.htm' \\) -print 2>/dev/null | head -n 400",
    ].join("\n"),
    "/",
    WORKSPACE_ROOT,
  );

  const packageDirs = new Set<string>();
  const htmlDirs = new Set<string>();
  for (const line of listing.stdout.split("\n")) {
    const path = line.trim();
    if (!path.startsWith(`${WORKSPACE_ROOT}/`)) continue;
    const dir = dirnameOf(path);
    if (depthBelowRoot(dir) > APP_ROOT_SEARCH_DEPTH) continue;
    if (path.endsWith("/package.json")) packageDirs.add(dir);
    else htmlDirs.add(dir);
  }

  const byProximity = (left: string, right: string) => {
    const depth = depthBelowRoot(left) - depthBelowRoot(right);
    if (depth !== 0) return depth;
    const hint =
      Number(FRONTEND_DIR_HINT.test(right.split("/").at(-1) ?? "")) -
      Number(FRONTEND_DIR_HINT.test(left.split("/").at(-1) ?? ""));
    return hint !== 0 ? hint : left.localeCompare(right);
  };

  for (const dir of [...packageDirs].sort(byProximity)) {
    const source = await readText(sandbox, `${dir}/package.json`);
    if (source && readPackageInfo(source)?.devScript) return dir;
  }

  const [html] = [...htmlDirs].sort(byProximity);
  return html ?? WORKSPACE_ROOT;
}

// ---------------------------------------------------------------------------
// plan: how should this project be previewed?
// ---------------------------------------------------------------------------

/** Reads files a page references (`/src/main.js`, `app.js`) relative to its root. */
function localReader(sandbox: Sandbox, root: string) {
  return async (reference: string): Promise<string | null> => {
    const relative = reference.replace(/^\/+/, "");
    if (!relative || relative.split("/").includes("..")) return null;
    return readText(sandbox, `${root}/${relative}`);
  };
}

async function resolvePackageManager(
  sandbox: Sandbox,
  rootFiles: string[],
  info: PackageInfo,
): Promise<PackageManager> {
  const wanted = pickPackageManager(rootFiles, info.packageManagerField);
  if (wanted === "npm") return wanted;
  const available = await sh(sandbox, 'command -v "$1" >/dev/null 2>&1 && echo yes || echo no', "/", wanted);
  return available.stdout.includes("yes") ? wanted : "npm";
}

async function resolvePlan(sandbox: Sandbox, root: string): Promise<PreviewPlan> {
  const files = await listDir(sandbox, root);

  const packageSource = files.includes("package.json") ? await readText(sandbox, `${root}/package.json`) : null;
  const info = packageSource ? readPackageInfo(packageSource) : null;

  // 1. The project declares how to run it.
  if (info?.devScript) {
    const manager = await resolvePackageManager(sandbox, files, info);
    return { kind: "dev-server", root, script: info.devScript, manager, info };
  }

  // 2. A finished page the browser can run as-is.
  const pages = files.filter((name) => /\.html?$/i.test(name));
  let templateReason: string | null = null;

  const staticEntry = async (dir: string, name: string) => {
    const html = await readText(sandbox, `${dir}/${name}`);
    if (html === null) return null;
    return analyzeHtml(html, localReader(sandbox, dir));
  };

  if (pages.includes("index.html")) {
    const analysis = await staticEntry(root, "index.html");
    if (analysis?.kind === "static") {
      return { kind: "static", root, entry: null, reason: "index.html 可直接在浏览器运行" };
    }
    if (analysis?.kind === "source-template") templateReason = analysis.reason;
  }

  // 3. Source template with no way to run it: use built output when there is one.
  for (const dirName of BUILD_OUTPUT_DIRS) {
    const dir = `${root}/${dirName}`;
    const dirFiles = await listDir(sandbox, dir);
    if (!dirFiles.includes("index.html")) continue;
    const analysis = await staticEntry(dir, "index.html");
    if (analysis?.kind === "static") {
      return { kind: "static", root: dir, entry: null, reason: `使用构建产物 ${dirName}/` };
    }
  }

  for (const name of pages.filter((page) => page !== "index.html").sort()) {
    const analysis = await staticEntry(root, name);
    if (analysis?.kind === "static") {
      return { kind: "static", root, entry: name, reason: `${name} 可直接在浏览器运行` };
    }
  }

  if (templateReason) {
    const where = packageSource ? "package.json 里没有 dev / start 脚本" : "项目里没有 package.json";
    return {
      kind: "none",
      reason: `index.html 是源码模版（${templateReason}），需要 dev server 才能预览，但${where}。请添加 "dev" 脚本并安装依赖，或先构建出 dist/。`,
    };
  }
  return {
    kind: "none",
    reason: "工作区里还没有可预览的内容：没有 dev / start 脚本，也没有可直接打开的 .html 页面。",
  };
}

// ---------------------------------------------------------------------------
// gateway
// ---------------------------------------------------------------------------

async function readGatewayHealth(sandbox: Sandbox): Promise<GatewayHealth | null> {
  const result = await exec(sandbox, "curl", [
    "-fsS",
    "--max-time",
    "3",
    `http://127.0.0.1:${previewConfig.gatewayPort}/__gn/health`,
  ]);
  if (!result.success) return null;
  try {
    return JSON.parse(result.stdout) as GatewayHealth;
  } catch {
    return null;
  }
}

async function writeTarget(sandbox: Sandbox, target: GatewayTarget): Promise<void> {
  // Write-then-rename so the gateway never reads a half-written file.
  await writeSandboxFile(sandbox, `${TARGET_PATH}.tmp`, JSON.stringify(target));
  const moved = await exec(sandbox, "mv", ["-f", `${TARGET_PATH}.tmp`, TARGET_PATH]);
  if (!moved.success) throw new Error(`Failed to update preview target: ${moved.stderr}`);
}

async function ensureGateway(sandbox: Sandbox): Promise<void> {
  await exec(sandbox, "mkdir", ["-p", RUNTIME_DIR]);
  await writeSandboxFile(sandbox, GATEWAY_PATH, GATEWAY_SOURCE);
  await writeSandboxFile(sandbox, PROBE_PATH, PROBE_SOURCE);

  const current = await readGatewayHealth(sandbox);
  if (current?.version === GATEWAY_VERSION) return;

  // Something else (an older gateway, a dev server from a previous run) may hold the port.
  await exec(sandbox, "node", [PROBE_PATH, "kill-port", String(previewConfig.gatewayPort)]);

  await sandbox.runCommand({
    cmd: "sh",
    args: ["-c", 'exec node "$0" >> "$1" 2>&1', GATEWAY_PATH, GATEWAY_LOG_PATH],
    cwd: "/",
    detached: true,
    env: { GN_PORT: String(previewConfig.gatewayPort), GN_TARGET: TARGET_PATH },
  });

  const started = Date.now();
  while (Date.now() - started < 10_000) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const health = await readGatewayHealth(sandbox);
    if (health?.version === GATEWAY_VERSION) return;
  }
  throw new Error(
    withLog(
      `Preview gateway did not start on port ${previewConfig.gatewayPort}.`,
      await tailLog(sandbox, GATEWAY_LOG_PATH),
    ),
  );
}

// ---------------------------------------------------------------------------
// dev server lifecycle
// ---------------------------------------------------------------------------

async function stopDevServer(sandbox: Sandbox): Promise<void> {
  await sh(
    sandbox,
    [
      // A pid file outlives the sandbox's processes; only kill when pid AND start time still match.
      'if [ -f "$2" ]; then',
      '  read pid start < "$2"',
      '  [ -n "$pid" ] && [ -n "$start" ] && node "$1" kill "$pid" "$start" >/dev/null 2>&1',
      "fi",
      'rm -f "$2" "$3"',
      "true",
    ].join("\n"),
    "/",
    PROBE_PATH,
    DEV_ID_PATH,
    DEV_PID_PATH,
  );
}

type DevServerPlan = Extract<PreviewPlan, { kind: "dev-server" }>;

async function dependenciesInstalled(sandbox: Sandbox, plan: DevServerPlan): Promise<boolean> {
  if (!plan.info.hasDependencies) return true;
  const installed = await readText(sandbox, `${plan.root}/node_modules/.gridnexa-deps`);
  return installed?.trim() === plan.info.dependencyHash;
}

async function installDependencies(sandbox: Sandbox, plan: DevServerPlan): Promise<void> {
  if (await dependenciesInstalled(sandbox, plan)) return;
  const marker = `${plan.root}/node_modules/.gridnexa-deps`;

  const command = installCommand(plan.manager);
  let result = await sh(sandbox, command, plan.root);

  if (!result.success && plan.manager === "npm") {
    // ERESOLVE usually comes from a stale node_modules/lockfile or a peer conflict in what the
    // agent wrote: clean up and retry once with --legacy-peer-deps.
    await exec(sandbox, "rm", ["-rf", "node_modules", "package-lock.json"], plan.root);
    result = await sh(sandbox, "npm install --legacy-peer-deps --no-audit --no-fund", plan.root);
  }

  if (!result.success) {
    throw new Error(
      withLog(
        `Dependency install failed (${command}) in ${plan.root}.`,
        (result.stderr || result.stdout).trim().split("\n").slice(-40).join("\n"),
      ),
    );
  }
  await writeSandboxFile(sandbox, marker, plan.info.dependencyHash);
}

async function startDevServer(
  sandbox: Sandbox,
  plan: Extract<PreviewPlan, { kind: "dev-server" }>,
): Promise<number> {
  const command = devCommand(plan.manager, plan.script);

  await sandbox.runCommand({
    cmd: "sh",
    args: [
      "-c",
      [
        'dir=$1; cmd=$2',
        ': > "$dir/dev.log"',
        // The inner shell records its own pid, then becomes the dev command (exec), so the pid
        // is the root of the process tree the probe walks to find the listening port.
        `sh -c 'echo $$ > "$1/dev.pid"; exec sh -c "$2"' sh "$dir" "$cmd" >> "$dir/dev.log" 2>&1 < /dev/null`,
      ].join("\n"),
      "start",
      RUNTIME_DIR,
      command,
    ],
    cwd: plan.root,
    detached: true,
    env: {
      PORT: String(previewConfig.devServerPort),
      HOST: "0.0.0.0",
      HOSTNAME: "0.0.0.0",
      BROWSER: "none",
      NO_COLOR: "1",
    },
  });

  for (let attempt = 0; attempt < 20; attempt++) {
    const pid = Number((await readText(sandbox, DEV_PID_PATH))?.trim());
    if (Number.isInteger(pid) && pid > 0) {
      const identity = await exec(sandbox, "node", [PROBE_PATH, "identity", String(pid)]);
      const startTime = identity.stdout.trim();
      if (startTime) await writeSandboxFile(sandbox, DEV_ID_PATH, `${pid} ${startTime}`);
      return pid;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(withLog(`Dev server did not start (${command}).`, await tailLog(sandbox, DEV_LOG_PATH)));
}

type Candidate = { host: string | null; port: number; status: number; type: string };

/**
 * Finds the port the dev server opened, whatever it is: walks the process tree for LISTEN sockets
 * and asks each one for `/`. Prefers a port that answers with HTML.
 */
async function waitForUpstream(
  sandbox: Sandbox,
  pid: number,
  command: string,
): Promise<{ host: string; port: number }> {
  const started = Date.now();
  let last: Candidate[] = [];

  while (Date.now() - started < previewConfig.devServerStartTimeoutMs) {
    const alive = await sh(sandbox, 'kill -0 "$1" 2>/dev/null && echo yes || echo no', "/", String(pid));
    if (!alive.stdout.includes("yes")) {
      throw new Error(
        withLog(`Dev server exited before it started listening (${command}).`, await tailLog(sandbox, DEV_LOG_PATH)),
      );
    }

    const probe = await exec(sandbox, "node", [
      PROBE_PATH,
      "tree",
      String(pid),
      String(previewConfig.gatewayPort),
    ]);
    if (probe.success) {
      try {
        last = JSON.parse(probe.stdout) as Candidate[];
      } catch {
        last = [];
      }
    }

    const elapsed = Date.now() - started;
    const reachable = last.filter((c) => c.host && c.status > 0);
    const html = reachable.filter((c) => /html/i.test(c.type));
    const pick =
      html.find((c) => c.status < 500) ??
      (elapsed > 20_000 ? html[0] : undefined) ??
      (elapsed > 35_000 ? reachable[0] : undefined);
    if (pick?.host) return { host: pick.host, port: pick.port };

    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }

  const seen = last.length
    ? `Listening ports: ${last.map((c) => `${c.port}${c.status ? ` (HTTP ${c.status})` : " (no HTTP)"}`).join(", ")}.`
    : "No listening port found.";
  throw new Error(
    withLog(`Dev server (${command}) did not serve a page in time. ${seen}`, await tailLog(sandbox, DEV_LOG_PATH)),
  );
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

function isHealthy(health: GatewayHealth | null): health is GatewayHealth {
  return Boolean(
    health && health.version === GATEWAY_VERSION && health.target.mode !== "none" && health.upstreamUp,
  );
}

function modeOf(target: GatewayTarget): PreviewMode | undefined {
  return target.mode === "static" ? "static" : target.mode === "proxy" ? "dev-server" : undefined;
}

/**
 * One launch at a time per sandbox (turn-end refresh, page-load revive and the Start button can
 * race, and two launches would kill each other's dev server). A lock directory is atomic.
 */
async function acquireLaunchLock(sandbox: Sandbox): Promise<() => Promise<void>> {
  const started = Date.now();
  for (;;) {
    const attempt = await sh(
      sandbox,
      [
        'mkdir -p "$(dirname "$1")"',
        'if mkdir "$1" 2>/dev/null; then echo acquired; exit 0; fi',
        // A launch that crashed mid-way would otherwise block every later one.
        `if [ -n "$(find "$1" -maxdepth 0 -mmin +${LOCK_STALE_MINUTES} 2>/dev/null)" ]; then rmdir "$1" 2>/dev/null; fi`,
        "echo busy",
      ].join("\n"),
      "/",
      LOCK_PATH,
    );
    if (attempt.stdout.includes("acquired")) {
      return async () => {
        await exec(sandbox, "rmdir", [LOCK_PATH]);
      };
    }
    if (Date.now() - started > LOCK_WAIT_MS) {
      throw new Error("Another preview launch is still running in this sandbox. Try again in a moment.");
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

type RefreshCheck = { needsLaunch: boolean; mode?: PreviewMode };

/**
 * Cheap "is the running preview still right for the files on disk?" check, used after edits.
 * Static targets are re-pointed in place; a dev server only needs a relaunch when it is gone,
 * the project switched kind, or declared dependencies changed (HMR cannot install packages).
 */
async function evaluateRefresh(sandbox: Sandbox, appRoot: string): Promise<RefreshCheck> {
  const health = await readGatewayHealth(sandbox);
  if (!isHealthy(health)) return { needsLaunch: true };

  const plan = await resolvePlan(sandbox, appRoot);

  if (plan.kind === "static") {
    const current = health.target;
    const same = current.mode === "static" && current.root === plan.root && current.entry === plan.entry;
    if (!same) {
      await stopDevServer(sandbox);
      await writeTarget(sandbox, { mode: "static", root: plan.root, entry: plan.entry });
    }
    return { needsLaunch: false, mode: "static" };
  }

  if (plan.kind === "dev-server") {
    if (health.target.mode !== "proxy") return { needsLaunch: true };
    if (!(await dependenciesInstalled(sandbox, plan))) return { needsLaunch: true };
    return { needsLaunch: false, mode: "dev-server" };
  }

  // Nothing previewable on disk right now (mid-edit): keep showing what is running.
  return { needsLaunch: false, mode: modeOf(health.target) };
}

async function launchPreview(
  sessionId: string,
  options: { recheck?: (sandbox: Sandbox, appRoot: string) => Promise<RefreshCheck> } = {},
): Promise<SessionPreviewHandle> {
  const connected = await connectEveSessionSandbox(sessionId);
  const { sandbox } = connected;
  const appRoot = await resolveAppRoot(sandbox);
  // A refresh keeps the user's existing intent; only an explicit start/restart (re)sets it.
  const explicit = !options.recheck;

  const release = await acquireLaunchLock(sandbox);
  try {
    if (options.recheck) {
      // Someone else may have finished the launch while we waited for the lock.
      const check = await options.recheck(sandbox, appRoot);
      if (!check.needsLaunch && check.mode) return { ...connected, appRoot, mode: check.mode };
    }

    await ensureGateway(sandbox);
    if (explicit) await writeSandboxFile(sandbox, ENABLED_PATH, "1");
    await stopDevServer(sandbox);
    await writeTarget(sandbox, { mode: "none" });

    const plan = await resolvePlan(sandbox, appRoot);
    if (plan.kind === "none") throw new Error(plan.reason);

    if (plan.kind === "static") {
      await writeTarget(sandbox, { mode: "static", root: plan.root, entry: plan.entry });
      return { ...connected, appRoot, mode: "static" };
    }

    await installDependencies(sandbox, plan);
    const pid = await startDevServer(sandbox, plan);
    const upstream = await waitForUpstream(sandbox, pid, devCommand(plan.manager, plan.script));
    await writeTarget(sandbox, { mode: "proxy", host: upstream.host, port: upstream.port });
    return { ...connected, appRoot, mode: "dev-server" };
  } catch (error) {
    // Never leave a half-started dev server behind; a failed explicit start is not "wanted".
    await stopDevServer(sandbox).catch(() => undefined);
    if (explicit) await exec(sandbox, "rm", ["-f", ENABLED_PATH]).catch(() => undefined);
    throw error;
  } finally {
    await release().catch(() => undefined);
  }
}

export const startSessionPreview = (sessionId: string) => launchPreview(sessionId);

/** Re-detects the project and relaunches (a dev server is restarted, static is re-resolved). */
export const restartSessionPreview = (sessionId: string) => launchPreview(sessionId);

export type PreviewRefreshResult =
  | { action: "disabled" }
  | { action: "reloaded" | "relaunched"; preview: SessionPreviewHandle };

/**
 * Brings the preview in line with the files on disk. Called when an agent turn ends (edits are
 * done) and when the page loads:
 *  - sandbox restarted (processes do not survive a stop/snapshot): relaunch gateway + dev server
 *  - dependencies changed / project switched kind: relaunch
 *  - otherwise only re-point the target, and the client does a full iframe reload — so a preview
 *    never depends on HMR's websocket (which can stall behind the sandbox proxy) to show an edit.
 * Does nothing unless the user started a preview.
 */
export async function refreshSessionPreview(sessionId: string): Promise<PreviewRefreshResult> {
  let connected: Awaited<ReturnType<typeof connectEveSessionSandbox>>;
  try {
    connected = await connectEveSessionSandbox(sessionId);
  } catch {
    return { action: "disabled" };
  }
  const { sandbox } = connected;

  const enabled = await exec(sandbox, "test", ["-f", ENABLED_PATH]);
  if (!enabled.success) return { action: "disabled" };

  const appRoot = await resolveAppRoot(sandbox);
  const check = await evaluateRefresh(sandbox, appRoot);
  if (!check.needsLaunch && check.mode) {
    return { action: "reloaded", preview: { ...connected, appRoot, mode: check.mode } };
  }

  const preview = await launchPreview(sessionId, { recheck: evaluateRefresh });
  return { action: "relaunched", preview };
}

/** Stops the preview process only; never touches the workspace files. */
export async function stopSessionPreview(sessionId: string): Promise<void> {
  try {
    const connected = await connectEveSessionSandbox(sessionId);
    await exec(connected.sandbox, "rm", ["-f", ENABLED_PATH]);
    await stopDevServer(connected.sandbox);
    await writeTarget(connected.sandbox, { mode: "none" });
  } catch {
    // Sandbox may already be gone; preview UI just clears local state.
  }
}

export async function readSessionPreviewStatus(sessionId: string): Promise<{
  active: boolean;
  /** The user started a preview that is not currently running (e.g. after a sandbox restart). */
  enabled: boolean;
  sandboxId: string | null;
  url: string | null;
  appRoot?: string;
  mode?: PreviewMode;
}> {
  try {
    const connected = await connectEveSessionSandbox(sessionId);
    const health = await readGatewayHealth(connected.sandbox);
    const mode = health ? modeOf(health.target) : undefined;
    const appRoot = await resolveAppRoot(connected.sandbox);
    const enabled = (await exec(connected.sandbox, "test", ["-f", ENABLED_PATH])).success;
    return {
      active: Boolean(health && mode && health.upstreamUp),
      enabled,
      sandboxId: connected.sandboxId,
      url: connected.url,
      appRoot,
      mode,
    };
  } catch {
    return { active: false, enabled: false, sandboxId: null, url: null };
  }
}

export async function listSessionPreviewFiles(
  sessionId: string,
): Promise<{ appRoot: string; files: string[] }> {
  const connected = await connectEveSessionSandbox(sessionId);
  const appRoot = await resolveAppRoot(connected.sandbox);
  const listed = await connected.sandbox.runCommand({
    cmd: "sh",
    args: [
      "-c",
      `find ${appRoot} -type f \\( -name '*.jsx' -o -name '*.js' -o -name '*.tsx' -o -name '*.ts' -o -name '*.css' -o -name '*.json' -o -name '*.html' -o -name '*.md' \\) -not -path '*/node_modules/*' -not -path '*/.git/*' | sed "s|^${appRoot}/||"`,
    ],
    cwd: "/",
  });
  const parsed = await readCommandResult(listed);
  if (!parsed.success) {
    throw new Error(parsed.stderr || "Failed to list session sandbox files");
  }
  return {
    appRoot,
    files: parsed.stdout.split("\n").filter((line) => line.trim() !== ""),
  };
}

export async function readSessionPreviewFile(
  sessionId: string,
  relativePath: string,
): Promise<string> {
  if (!relativePath || relativePath.includes("..") || relativePath.startsWith("/")) {
    throw new Error("Invalid path");
  }
  const connected = await connectEveSessionSandbox(sessionId);
  const appRoot = await resolveAppRoot(connected.sandbox);
  const fullPath = `${appRoot}/${relativePath}`;
  const result = await connected.sandbox.runCommand({
    cmd: "cat",
    args: [fullPath],
  });
  const stdout = await readCommandText(result, "stdout");
  const parsed = await readCommandResult(result);
  if (!parsed.success) {
    throw new Error(parsed.stderr || `Failed to read ${relativePath}`);
  }
  return stdout;
}
