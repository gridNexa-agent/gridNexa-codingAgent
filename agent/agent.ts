import { defineAgent } from "eve";
import { defineDynamic } from "eve/models";

// Deployed (Vercel production/preview): paid model.
const ONLINE_MODEL = "deepseek/deepseek-v4-flash";

// Local debugging: best coding model on the AI Gateway free tier (no credits needed).
// Note: reflection/beam-contributor is free in exchange for Reflection using prompts/outputs
// for training, so don't paste secrets or private code while debugging locally.
// Other free options: recursive/flint-v1.0, nvidia/nemotron-3.5-lightning-free.
const LOCAL_MODEL = "reflection/beam-contributor";

// `AGENT_MODEL` overrides either side (e.g. AGENT_MODEL=deepseek/deepseek-v4-flash locally
// once you have gateway credits).
function isDeployed(): boolean {
  const env = process.env.VERCEL_ENV;
  return env === "production" || env === "preview";
}

export default defineAgent({
  model: defineDynamic(() => {
    const override = process.env.AGENT_MODEL?.trim();
    if (override) return override;
    return isDeployed()
      ? { model: ONLINE_MODEL, reasoning: "none" as const }
      : { model: LOCAL_MODEL };
  }),
});
