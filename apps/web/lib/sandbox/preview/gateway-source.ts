import { createHash } from "node:crypto";

/**
 * Zero-dependency Node scripts that run INSIDE the session sandbox.
 *
 * The sandbox exposes a single public port. That port is owned by the gateway, which reads a
 * small target file on every request and either serves a directory (static) or reverse-proxies
 * to whatever port the project's own dev server ended up on (proxy). Because the gateway rewrites
 * `Host` / `Origin` / `Referer` to localhost, dev servers' host checks (Vite allowedHosts, Next
 * dev origins, webpack-dev-server) accept the public sb-*.vercel.run URL without touching the
 * project's config.
 *
 * NOTE: these are written with String.raw; do not use backticks or `${` inside.
 */

const GATEWAY_BODY = String.raw`
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";

const PORT = Number(process.env.GN_PORT || 5173);
const TARGET_FILE = process.env.GN_TARGET || "/tmp/gridnexa-preview/target.json";
const VERSION = "__VERSION__";

const MIME = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".avif": "image/avif", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2",
  ".ttf": "font/ttf", ".otf": "font/otf", ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
  ".mp4": "video/mp4", ".webm": "video/webm", ".xml": "application/xml; charset=utf-8",
  ".pdf": "application/pdf"
};

function readTarget() {
  try { return JSON.parse(fs.readFileSync(TARGET_FILE, "utf8")); } catch { return { mode: "none" }; }
}

function notice(res, status, title, message, refreshSeconds) {
  const refresh = refreshSeconds ? '<meta http-equiv="refresh" content="' + refreshSeconds + '">' : "";
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(
    '<!doctype html><meta charset="utf-8">' + refresh +
    '<body style="font:14px system-ui;padding:24px;color:#444"><h3>' + title + "</h3><p>" + message + "</p></body>"
  );
}

function upstreamAlive(target) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: target.host, port: target.port });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(600, () => done(false));
    socket.on("connect", () => done(true));
    socket.on("error", () => done(false));
  });
}

function send(req, res, file) {
  fs.stat(file, (error, stat) => {
    if (error || !stat.isFile()) return notice(res, 404, "404", "Not found");
    res.writeHead(200, {
      "content-type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "content-length": stat.size,
      "cache-control": "no-store"
    });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
  });
}

function serveStatic(req, res, target) {
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); return res.end(); }
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, "http://x").pathname); }
  catch { res.writeHead(400); return res.end(); }

  const root = path.resolve(target.root);
  const entry = path.join(root, target.entry || "index.html");
  const file = path.join(root, pathname);
  if (file !== root && !file.startsWith(root + path.sep)) { res.writeHead(403); return res.end(); }
  if (pathname === "/" && target.entry) return send(req, res, entry);

  fs.stat(file, (error, stat) => {
    if (!error && stat.isDirectory()) {
      const index = path.join(file, "index.html");
      return fs.access(index, (missing) => {
        if (!missing) return send(req, res, index);
        if (file === root) return send(req, res, entry);
        return notice(res, 404, "404", "Not found");
      });
    }
    if (!error && stat.isFile()) return send(req, res, file);
    // Client-side routing: an extension-less path falls back to the entry page.
    if (!path.extname(pathname)) return send(req, res, entry);
    return notice(res, 404, "404", "Not found");
  });
}

function localOrigin(target) { return "http://localhost:" + target.port; }

function rewriteReferer(value, target) {
  try { const u = new URL(value); return localOrigin(target) + u.pathname + u.search; } catch { return value; }
}

function rewriteLocation(value, target) {
  const hosts = ["localhost", "127.0.0.1", "[::1]", "0.0.0.0"];
  for (const h of hosts) {
    const prefix = "http://" + h + ":" + target.port;
    if (value.startsWith(prefix)) return value.slice(prefix.length) || "/";
  }
  return value;
}

function proxy(req, res, target) {
  const headers = { ...req.headers, host: "localhost:" + target.port };
  if (headers.origin) headers.origin = localOrigin(target);
  if (headers.referer) headers.referer = rewriteReferer(headers.referer, target);

  const upstream = http.request(
    { host: target.host, port: target.port, method: req.method, path: req.url, headers },
    (upstreamRes) => {
      const out = { ...upstreamRes.headers };
      delete out["x-frame-options"];
      if (typeof out["content-security-policy"] === "string") {
        out["content-security-policy"] = out["content-security-policy"].replace(/frame-ancestors[^;]*;?/gi, "");
      }
      if (typeof out.location === "string") out.location = rewriteLocation(out.location, target);
      res.writeHead(upstreamRes.statusCode || 502, out);
      upstreamRes.pipe(res);
    }
  );
  upstream.on("error", () => {
    if (res.headersSent) return res.destroy();
    notice(res, 502, "Dev server is not responding", "Waiting for the app to come up, retrying...", 2);
  });
  req.pipe(upstream);
}

const server = http.createServer(async (req, res) => {
  const url = (req.url || "/").split("?")[0];
  const target = readTarget();

  if (url === "/__gn/health") {
    const upstreamUp = target.mode === "proxy" ? await upstreamAlive(target) : target.mode === "static";
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    return res.end(JSON.stringify({ ok: true, version: VERSION, target, upstreamUp }));
  }

  if (target.mode === "static") return serveStatic(req, res, target);
  if (target.mode === "proxy") return proxy(req, res, target);
  return notice(res, 503, "Preview not started", "Start the preview from the workspace panel.", 3);
});

server.on("upgrade", (req, socket, head) => {
  const target = readTarget();
  if (target.mode !== "proxy") return socket.destroy();
  const upstream = net.connect({ host: target.host, port: target.port }, () => {
    let raw = req.method + " " + req.url + " HTTP/1.1\r\n";
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const key = req.rawHeaders[i];
      let value = req.rawHeaders[i + 1];
      const lower = key.toLowerCase();
      if (lower === "host") value = "localhost:" + target.port;
      else if (lower === "origin") value = localOrigin(target);
      else if (lower === "referer") value = rewriteReferer(value, target);
      raw += key + ": " + value + "\r\n";
    }
    upstream.write(raw + "\r\n");
    if (head && head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
});

server.on("error", (error) => { console.error("[gateway]", error); process.exit(1); });
process.on("uncaughtException", (error) => console.error("[gateway] uncaught", error));
server.listen(PORT, () => console.log("[gateway] " + VERSION + " listening on " + PORT));
`;

const PROBE_BODY = String.raw`
import fs from "node:fs";
import http from "node:http";

const [command, first, second] = process.argv.slice(2);

function listeningSockets() {
  const inodes = new Map();
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    for (const line of text.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10 || cols[3] !== "0A") continue;
      inodes.set(cols[9], parseInt(cols[1].split(":")[1], 16));
    }
  }
  return inodes;
}

function parents() {
  const map = new Map();
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync("/proc/" + name + "/stat", "utf8");
      map.set(Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
    } catch {}
  }
  return map;
}

function tree(root) {
  const map = parents();
  const found = [root];
  for (let i = 0; i < found.length; i++) {
    for (const [pid, ppid] of map) if (ppid === found[i] && !found.includes(pid)) found.push(pid);
  }
  return found;
}

function portsOf(pids) {
  const inodes = listeningSockets();
  const ports = new Set();
  for (const pid of pids) {
    let fds;
    try { fds = fs.readdirSync("/proc/" + pid + "/fd"); } catch { continue; }
    for (const fd of fds) {
      try {
        const match = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync("/proc/" + pid + "/fd/" + fd));
        if (match && inodes.has(match[1])) ports.add(inodes.get(match[1]));
      } catch {}
    }
  }
  return [...ports];
}

function request(host, port) {
  return new Promise((resolve) => {
    const req = http.get(
      { host, port, path: "/", headers: { host: "localhost:" + port, accept: "text/html" }, timeout: 3000 },
      (res) => { res.resume(); resolve({ host, port, status: res.statusCode || 0, type: String(res.headers["content-type"] || "") }); }
    );
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
  });
}

async function describe(port) {
  return (await request("127.0.0.1", port)) || (await request("::1", port)) || { host: null, port, status: 0, type: "" };
}

function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

// Process start time (clock ticks since boot). A pid file survives a sandbox restart but the pid
// may then belong to an unrelated process; pid + start time identifies the original one.
function startTime(pid) {
  try {
    const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] || null;
  } catch { return null; }
}

async function killAll(pids) {
  const targets = pids.filter((pid) => pid !== process.pid);
  for (const pid of [...targets].reverse()) { try { process.kill(pid, "SIGTERM"); } catch {} }
  await new Promise((resolve) => setTimeout(resolve, 1000));
  for (const pid of targets) if (alive(pid)) { try { process.kill(pid, "SIGKILL"); } catch {} }
}

if (command === "tree") {
  const exclude = Number(second);
  const ports = portsOf(tree(Number(first))).filter((port) => port !== exclude);
  console.log(JSON.stringify(await Promise.all(ports.map(describe))));
} else if (command === "identity") {
  console.log(startTime(Number(first)) || "");
} else if (command === "kill") {
  // With a start time, only kill when the pid still is the process we started.
  if (second === undefined || startTime(Number(first)) === second) await killAll(tree(Number(first)));
} else if (command === "kill-port") {
  const owners = [];
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    if (portsOf([Number(name)]).includes(Number(first))) owners.push(Number(name));
  }
  const all = new Set();
  for (const pid of owners) for (const member of tree(pid)) all.add(member);
  await killAll([...all]);
  console.log(JSON.stringify(owners));
} else {
  console.error("usage: probe.mjs tree <pid> <excludePort> | identity <pid> | kill <pid> [startTime] | kill-port <port>");
  process.exit(2);
}
`;

export const GATEWAY_VERSION = createHash("sha1").update(GATEWAY_BODY).digest("hex").slice(0, 12);
export const GATEWAY_SOURCE = GATEWAY_BODY.replace("__VERSION__", GATEWAY_VERSION);
export const PROBE_SOURCE = PROBE_BODY;
