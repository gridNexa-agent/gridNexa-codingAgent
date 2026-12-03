/** Preview settings for the Eve session sandbox. */
export const previewConfig = {
  /**
   * The single public sandbox port. It is owned by the preview gateway, which serves static
   * files or reverse-proxies to the project's own dev server (whatever port that one picks).
   */
  gatewayPort: 5173,
  /** Hint passed to dev servers as `PORT`; servers that ignore it pick their own port. */
  devServerPort: 5180,
  /** Where the gateway, probe script, target file and logs live inside the sandbox. */
  runtimeDir: "/tmp/gridnexa-preview",
  /** Max time to wait for a dev server to start listening and answer HTTP. */
  devServerStartTimeoutMs: 90_000,
  /** Vercel Sandbox wall-clock timeout for legacy/reconnect paths. */
  timeoutMs: 3 * 60 * 60 * 1000,
  /** Eve session workspace root (shared by write_file / edit_file / Preview). */
  workingDirectory: "/workspace",
  /** Managed image for legacy standalone create path only. */
  image: "vercel/sandbox/node:22" as const,

  /** Legacy standalone provider (`providers/vercel-provider.ts`) only. */
  vitePort: 5173,
  /**
   * Vite DNS-rebinding allowlist for public sandbox URLs (sb-*.vercel.run); legacy provider only.
   * The session preview does not need it: the gateway rewrites Host to localhost.
   */
  viteAllowedHosts: [".vercel.run"] as const,
};
