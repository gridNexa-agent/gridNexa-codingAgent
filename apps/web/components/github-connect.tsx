"use client";

import { GitBranchIcon, LoaderCircleIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

type Installation = {
  configured: boolean;
  missing?: string[];
  installed: boolean;
  githubLogin: string | null;
  manageUrl?: string;
};

type Repository = { id: number; fullName: string; private: boolean };

async function readError(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as { error?: string } | null;
  return body?.error ?? `HTTP ${response.status}`;
}

/**
 * GitHub BYO: connect your own GitHub account (GitHub App installation) and link the project to
 * one of your empty repositories. Shown while the session has no repository yet.
 */
export function GithubConnect({
  sessionId,
  onLinked,
}: {
  readonly sessionId: string;
  readonly onLinked?: () => void;
}) {
  const [installation, setInstallation] = useState<Installation | null>(null);
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();

  const loadInstallation = useCallback(async () => {
    const response = await fetch("/api/github/installation", { cache: "no-store" });
    if (!response.ok) throw new Error(await readError(response));
    const status = (await response.json()) as Installation;
    setInstallation(status);
    if (!status.installed) {
      setRepositories([]);
      return;
    }
    const repos = await fetch("/api/github/repositories", { cache: "no-store" });
    if (!repos.ok) throw new Error(await readError(repos));
    const payload = (await repos.json()) as { repositories: Repository[] };
    setRepositories(payload.repositories);
    setSelected((current) => current || String(payload.repositories[0]?.id ?? ""));
  }, []);

  useEffect(() => {
    // Result of the GitHub install redirect (?github=installed|error&github_error=…).
    const params = new URLSearchParams(window.location.search);
    const result = params.get("github");
    if (result === "error") setMessage(params.get("github_error") ?? "GitHub 连接失败");
    if (result === "installed") setMessage(undefined);
    if (result) {
      params.delete("github");
      params.delete("github_error");
      const query = params.toString();
      window.history.replaceState(null, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
    }
    loadInstallation().catch((cause: unknown) =>
      setMessage(cause instanceof Error ? cause.message : "加载 GitHub 状态失败"),
    );
  }, [loadInstallation]);

  const link = async () => {
    setBusy(true);
    setMessage(undefined);
    try {
      const response = await fetch("/api/projects/repository", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, repositoryId: Number(selected) }),
      });
      if (!response.ok) throw new Error(await readError(response));
      onLinked?.();
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : "关联仓库失败");
    } finally {
      setBusy(false);
    }
  };

  if (!installation) return null;
  if (!installation.configured) {
    return (
      <div className="shrink-0 border-b border-border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground">
        GitHub 连接未配置,缺少环境变量:{(installation.missing ?? []).join(", ")}
      </div>
    );
  }

  // Starts with GitHub sign-in (OAuth), then installs the App for that account, then comes back here.
  const connectHref = `/api/github/app/connect?returnTo=${encodeURIComponent(`/s/${sessionId}?workspace=git`)}`;

  return (
    <div className="shrink-0 space-y-2 border-b border-border bg-muted/30 px-3 py-2.5 text-xs">
      {installation.installed ? (
        <>
          <div className="flex items-center gap-2">
            <GitBranchIcon className="size-3.5" />
            <span>
              已连接 <span className="font-mono">{installation.githubLogin}</span>,选择一个空仓库保存本项目代码
            </span>
          </div>
          <div className="flex items-center gap-2">
            <select
              className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 font-mono"
              disabled={busy || repositories.length === 0}
              onChange={(event) => setSelected(event.target.value)}
              value={selected}
            >
              {repositories.length === 0 ? <option value="">没有可用仓库</option> : null}
              {repositories.map((repository) => (
                <option key={repository.id} value={repository.id}>
                  {repository.fullName}
                  {repository.private ? " (private)" : ""}
                </option>
              ))}
            </select>
            <button
              className="inline-flex items-center gap-1 rounded-md bg-foreground px-2.5 py-1 text-background disabled:opacity-50"
              disabled={busy || !selected}
              onClick={() => void link()}
              type="button"
            >
              {busy ? <LoaderCircleIcon className="size-3 animate-spin" /> : null}
              关联
            </button>
          </div>
          <p className="text-muted-foreground">
            仓库必须为空(创建时不要勾选 README)。
            {installation.manageUrl ? (
              <>
                {" "}
                <a className="underline" href={installation.manageUrl} rel="noreferrer" target="_blank">
                  管理可访问的仓库
                </a>
              </>
            ) : null}
          </p>
        </>
      ) : (
        <div className="flex items-center gap-2">
          <GitBranchIcon className="size-3.5" />
          <span className="flex-1">先登录你自己的 GitHub 账号,再安装 GitHub App,代码将保存在你的仓库中。</span>
          <a className="rounded-md bg-foreground px-2.5 py-1 text-background" href={connectHref}>
            连接 GitHub
          </a>
        </div>
      )}
      {message ? <p className="break-words text-destructive">{message}</p> : null}
    </div>
  );
}
