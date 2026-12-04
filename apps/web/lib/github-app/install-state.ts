import { createPrivateKey, createPublicKey, createSign, createVerify } from "node:crypto";

import { getGithubAppPrivateKey } from "./config";

/**
 * Signed `state` carried through GitHub's two redirects. Two steps, each with its own `kind` so a
 * token from one step cannot be replayed as the other:
 *  1. "auth"    - OAuth authorize -> our callback. Proves which GitHub account the user is.
 *  2. "install" - GitHub App installation -> Setup URL. Carries that verified GitHub account so the
 *                 installation can be checked against it.
 */
type FlowPayload =
  | { kind: "auth"; userId: string; returnTo: string }
  | {
      kind: "install";
      userId: string;
      returnTo: string;
      githubAccountId: number;
      githubLogin: string;
    };

export type GithubFlowState = FlowPayload & { exp: number };

const DEFAULT_TTL_MS = 15 * 60 * 1000;

function privateKey() {
  const raw = getGithubAppPrivateKey();
  if (!raw) throw new Error("GITHUB_APP_PRIVATE_KEY is not configured");
  return createPrivateKey(raw);
}

/** Only same-origin absolute paths; anything else falls back to `/`. */
export function safeReturnTo(value: string | null | undefined): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("://") || value.includes("\\")) {
    return "/";
  }
  return value;
}

export function encodeGithubFlowState(payload: FlowPayload, ttlMs = DEFAULT_TTL_MS): string {
  const state = { ...payload, returnTo: safeReturnTo(payload.returnTo), exp: Date.now() + ttlMs };
  const body = Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
  const signer = createSign("RSA-SHA256");
  signer.update(body);
  signer.end();
  return `${body}.${signer.sign(privateKey()).toString("base64url")}`;
}

export function decodeGithubFlowState(raw: string): GithubFlowState {
  const [body, signature] = raw.split(".");
  if (!body || !signature) throw new Error("Invalid GitHub connection state");

  const verifier = createVerify("RSA-SHA256");
  verifier.update(body);
  verifier.end();
  if (!verifier.verify(createPublicKey(privateKey()), Buffer.from(signature, "base64url"))) {
    throw new Error("Invalid GitHub connection state signature");
  }

  const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<GithubFlowState>;
  if (typeof parsed.userId !== "string" || typeof parsed.returnTo !== "string" || typeof parsed.exp !== "number") {
    throw new Error("Invalid GitHub connection state payload");
  }
  if (Date.now() > parsed.exp) throw new Error("GitHub connection state expired; please try again");

  const returnTo = safeReturnTo(parsed.returnTo);
  if (parsed.kind === "auth") {
    return { kind: "auth", userId: parsed.userId, returnTo, exp: parsed.exp };
  }
  if (
    parsed.kind === "install" &&
    typeof parsed.githubAccountId === "number" &&
    Number.isSafeInteger(parsed.githubAccountId) &&
    parsed.githubAccountId > 0 &&
    typeof parsed.githubLogin === "string"
  ) {
    return {
      kind: "install",
      userId: parsed.userId,
      returnTo,
      githubAccountId: parsed.githubAccountId,
      githubLogin: parsed.githubLogin,
      exp: parsed.exp,
    };
  }
  throw new Error("Invalid GitHub connection state kind");
}
