import type { NextConfig } from "next";
import { withEve } from "eve/next";
import { withWorkflow } from "workflow/next";
import { fileURLToPath } from "node:url";

const nextConfig: NextConfig = {
  // Local browsers often open http://127.0.0.1:3000 while next reports
  // localhost; without this, Next blocks /_next/* and the chat form falls
  // back to a native GET submit (?message=...) with no agent call.
  allowedDevOrigins: ["127.0.0.1", "localhost"],
  experimental: {
    agentUpgrade: "security",
  },
};

const eveRoot = fileURLToPath(new URL("../..", import.meta.url));

// Local `next dev` needs withEve so /eve/v1/* is served by Next.
// On Vercel, vercel.ts already mounts the agent as a separate service —
// wrapping again would conflict, so keep a plain Next config there.
// withWorkflow compiles apps/web/workflows (project persistence: provision / sync-turn).
export default withWorkflow(async (phase, ctx) => {
  if (process.env.VERCEL) return nextConfig;
  const withEveConfig = withEve(nextConfig, { eveRoot });
  return typeof withEveConfig === "function"
    ? await withEveConfig(phase, ctx)
    : withEveConfig;
});
