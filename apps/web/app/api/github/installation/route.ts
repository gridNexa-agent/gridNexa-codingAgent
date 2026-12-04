import { NextResponse } from "next/server";

import { getGithubAppInstallation, isInstallationMissingError } from "@/lib/github-app/app-client";
import { missingGithubAppConfig } from "@/lib/github-app/config";
import { resolveRequestUserId } from "@/lib/github-app/identity";
import { deleteInstallationBinding, readInstallationBinding } from "@/lib/github-app/installation-store";

export const runtime = "nodejs";
const NO_STORE = { "Cache-Control": "no-store" };

/** Connection status for the current user. Stale bindings (uninstalled / suspended) are dropped. */
export async function GET(request: Request) {
  const missing = missingGithubAppConfig();
  const configured = missing.length === 0;
  const userId = await resolveRequestUserId(request);
  const binding = await readInstallationBinding(userId);
  if (!configured || !binding) {
    return NextResponse.json({ configured, missing, installed: false, githubLogin: null }, { headers: NO_STORE });
  }

  try {
    const installation = await getGithubAppInstallation(binding.installationId);
    if (installation.suspended || installation.accountId !== binding.githubAccountId) {
      await deleteInstallationBinding(userId);
      return NextResponse.json({ configured, missing, installed: false, githubLogin: null }, { headers: NO_STORE });
    }
    return NextResponse.json(
      {
        configured,
        missing,
        installed: true,
        githubLogin: installation.accountLogin,
        manageUrl: `https://github.com/settings/installations/${installation.id}`,
      },
      { headers: NO_STORE },
    );
  } catch (error) {
    if (isInstallationMissingError(error)) {
      await deleteInstallationBinding(userId);
      return NextResponse.json({ configured, missing, installed: false, githubLogin: null }, { headers: NO_STORE });
    }
    // A transient GitHub failure must not make a valid installation look disconnected.
    return NextResponse.json(
      { configured, missing, installed: true, githubLogin: binding.githubLogin, stale: true },
      { headers: NO_STORE },
    );
  }
}

/** Disconnects locally. Uninstalling the App on GitHub is done by the user on github.com. */
export async function DELETE(request: Request) {
  await deleteInstallationBinding(await resolveRequestUserId(request));
  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
