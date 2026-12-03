import { createHash } from "node:crypto";

/**
 * Pure, framework-agnostic helpers that decide HOW a project can be previewed.
 *
 * The question is never "which framework is this" but "can the browser use these files as-is":
 *   - a page whose scripts the browser can run directly            -> serve statically
 *   - a page that needs a bundler / transform (the Vite/React `index.html` that points at
 *     `/src/main.jsx`, `.vue`, `.ts`, bare `import "react"`, ...)    -> needs a dev server
 */

/** Script / style extensions a browser cannot execute without a transform step. */
const SOURCE_EXT = /\.(jsx|tsx|ts|mts|cts|vue|svelte|astro|coffee|scss|sass|less|styl)$/i;

/** Placeholders that only a build tool replaces (CRA, Vite, EJS-style templates). */
const BUILD_PLACEHOLDER = /%PUBLIC_URL%|%VITE_[A-Z0-9_]*%|<%[=\-#]/;

/** Specifiers a browser resolves natively. Anything else is a bare module name needing a bundler. */
const NATIVE_SPECIFIER = /^(\.{1,2}\/|\/|https?:\/\/|data:|blob:)/i;

const IMPORT_SPECIFIER =
  /(?:\bimport|\bexport)\s[^'"`;]*?\sfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;

export type HtmlAnalysis =
  | { kind: "static" }
  | { kind: "source-template"; reason: string };

/** Reads a file referenced by the page (relative to the page's root). Returns null when missing. */
export type ReadLocalFile = (reference: string) => Promise<string | null>;

function isRemote(reference: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(reference) || /^(?:data|blob|mailto|javascript):/i.test(reference);
}

function stripQuery(reference: string): string {
  return reference.split(/[?#]/)[0] ?? reference;
}

function attribute(attrs: string, name: string): string | null {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(attrs);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? "";
}

function firstBareSpecifier(code: string): string | null {
  IMPORT_SPECIFIER.lastIndex = 0;
  for (const match of code.matchAll(IMPORT_SPECIFIER)) {
    const specifier = match[1] ?? match[2] ?? match[3];
    if (specifier && !NATIVE_SPECIFIER.test(specifier)) return specifier;
  }
  return null;
}

/**
 * Decides whether an HTML file is a finished page (static) or a source template that needs a
 * dev server. Only looks at what the page itself references; never at package.json or frameworks.
 */
export async function analyzeHtml(html: string, readLocal: ReadLocalFile): Promise<HtmlAnalysis> {
  if (BUILD_PLACEHOLDER.test(html)) {
    return { kind: "source-template", reason: "页面含有构建期占位符（如 %PUBLIC_URL% / %VITE_*%）" };
  }

  // An import map makes bare specifiers valid for the browser itself.
  const hasImportMap = /<script\b[^>]*type\s*=\s*["']importmap["']/i.test(html);

  for (const match of html.matchAll(/<link\b([^>]*)>/gi)) {
    const href = attribute(match[1] ?? "", "href");
    if (href && !isRemote(href) && SOURCE_EXT.test(stripQuery(href))) {
      return { kind: "source-template", reason: `引用了需要转译的样式 ${href}` };
    }
  }

  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = match[1] ?? "";
    const inline = match[2] ?? "";
    const src = attribute(attrs, "src");
    const isModule = /^module$/i.test(attribute(attrs, "type") ?? "");

    if (src) {
      if (isRemote(src)) continue;
      const clean = stripQuery(src);
      if (SOURCE_EXT.test(clean)) {
        return { kind: "source-template", reason: `入口脚本 ${src} 需要转译（浏览器无法直接执行）` };
      }
      if (/^\/@[a-z-]+\//i.test(clean)) {
        return { kind: "source-template", reason: `引用了 dev server 专属路径 ${src}` };
      }
      if (isModule && !hasImportMap) {
        const code = await readLocal(clean);
        const bare = code ? firstBareSpecifier(code) : null;
        if (bare) {
          return { kind: "source-template", reason: `模块 ${src} 使用了需要打包器解析的依赖 "${bare}"` };
        }
      }
      continue;
    }

    if (isModule && !hasImportMap) {
      const bare = firstBareSpecifier(inline);
      if (bare) {
        return { kind: "source-template", reason: `内联模块使用了需要打包器解析的依赖 "${bare}"` };
      }
    }
    if (isModule && /from\s*['"]\/src\//.test(inline)) {
      return { kind: "source-template", reason: "内联模块引用了 /src/ 下的源码" };
    }
  }

  return { kind: "static" };
}

export type PackageManager = "npm" | "pnpm" | "yarn";

export type PackageInfo = {
  /** Script to run for a live server, or null when the project declares none. */
  devScript: "dev" | "start" | null;
  hasDependencies: boolean;
  /** Stable hash of declared dependencies, used to know when `install` must run again. */
  dependencyHash: string;
  packageManagerField: string | null;
};

export function readPackageInfo(source: string): PackageInfo | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const pkg = parsed as {
    scripts?: Record<string, unknown>;
    dependencies?: Record<string, unknown>;
    devDependencies?: Record<string, unknown>;
    optionalDependencies?: Record<string, unknown>;
    packageManager?: unknown;
  };

  const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
  const declared = (name: string) => typeof scripts[name] === "string" && String(scripts[name]).trim() !== "";
  const devScript = declared("dev") ? "dev" : declared("start") ? "start" : null;

  const deps = {
    dependencies: pkg.dependencies ?? {},
    devDependencies: pkg.devDependencies ?? {},
    optionalDependencies: pkg.optionalDependencies ?? {},
  };
  const hasDependencies = Object.values(deps).some((group) => Object.keys(group).length > 0);

  return {
    devScript,
    hasDependencies,
    dependencyHash: createHash("sha1").update(JSON.stringify(deps)).digest("hex").slice(0, 16),
    packageManagerField: typeof pkg.packageManager === "string" ? pkg.packageManager : null,
  };
}

/** Lockfile (or the `packageManager` field) decides the tool; defaults to npm. */
export function pickPackageManager(rootFiles: string[], packageManagerField: string | null): PackageManager {
  if (rootFiles.includes("pnpm-lock.yaml")) return "pnpm";
  if (rootFiles.includes("yarn.lock")) return "yarn";
  if (rootFiles.includes("package-lock.json")) return "npm";
  const field = packageManagerField?.split("@")[0];
  if (field === "pnpm" || field === "yarn") return field;
  return "npm";
}

export function devCommand(manager: PackageManager, script: "dev" | "start"): string {
  if (manager === "yarn") return `yarn ${script}`;
  return `${manager} run ${script}`;
}

export function installCommand(manager: PackageManager): string {
  if (manager === "pnpm") return "pnpm install --no-frozen-lockfile";
  if (manager === "yarn") return "yarn install";
  return "npm install --no-audit --no-fund";
}
