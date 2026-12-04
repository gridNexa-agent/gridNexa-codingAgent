"use client";

import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CircleDashedIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  LoaderCircleIcon,
  MinusCircleIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { GithubConnect } from "@/components/github-connect";
import { cn } from "@/lib/utils";

type Commit = {
  turnNumber: number;
  runId: string;
  outcome: "completed" | "failed" | "cancelled";
  status: "pending" | "syncing" | "synced" | "no_changes" | "error" | "conflict";
  message: string | null;
  sha: string | null;
  pushed: boolean;
  attempts: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

type GitLog = {
  repository: { htmlUrl: string | null; branch: string; owner: string; repo: string } | null;
  syncStatus: string | null;
  syncError: string | null;
  unrecoverable: boolean;
  commits: Commit[];
};

const POLL_MS = 4_000;

const STATUS_LABEL: Record<Commit["status"], string> = {
  pending: "等待同步",
  syncing: "同步中",
  synced: "已推送",
  no_changes: "无变更",
  error: "同步失败",
  conflict: "冲突",
};

function StatusIcon({ status }: { readonly status: Commit["status"] }) {
  switch (status) {
    case "synced":
      return <CheckCircle2Icon className="size-4 text-emerald-500" />;
    case "no_changes":
      return <MinusCircleIcon className="size-4 text-muted-foreground" />;
    case "syncing":
      return <LoaderCircleIcon className="size-4 animate-spin text-sky-500" />;
    case "pending":
      return <CircleDashedIcon className="size-4 text-amber-500" />;
    default:
      return <AlertTriangleIcon className="size-4 text-destructive" />;
  }
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function GitLogPanel({ sessionId }: { readonly sessionId?: string }) {
  const [log, setLog] = useState<GitLog | null>(null);
  const [error, setError] = useState<string>();

  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const load = async () => {
      try {
        const response = await fetch(`/api/git/commits?sessionId=${encodeURIComponent(sessionId)}`, {
          cache: "no-store",
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const payload = (await response.json()) as GitLog;
        if (cancelled) return;
        setLog(payload);
        setError(undefined);
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : "加载失败");
      } finally {
        if (!cancelled) timer = setTimeout(() => void load(), POLL_MS);
      }
    };
    void load();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [sessionId, reloadKey]);

  if (!sessionId) {
    return (
      <Empty title="Git 记录" hint="发送一条消息创建会话后,每一轮对话的提交会显示在这里。" />
    );
  }

  const commits = log?.commits ?? [];
  const repository = log?.repository;
  const commitUrl = (sha: string) =>
    repository?.htmlUrl ? `${repository.htmlUrl.replace(/\/$/, "")}/commit/${sha}` : undefined;

  return (
    <div className="absolute inset-0 flex flex-col overflow-hidden bg-background">
      <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/40 px-3 py-2 text-xs">
        <GitBranchIcon className="size-3.5 text-muted-foreground" />
        {repository ? (
          <>
            <a
              className="truncate font-mono hover:underline"
              href={repository.htmlUrl ?? undefined}
              rel="noreferrer"
              target="_blank"
            >
              {repository.owner}/{repository.repo}
            </a>
            <span className="font-mono text-muted-foreground">{repository.branch}</span>
          </>
        ) : (
          <span className="text-muted-foreground">未绑定项目仓库</span>
        )}
        <span className="ml-auto tabular-nums text-muted-foreground">{commits.length} 次提交</span>
      </div>

      {log && !repository?.htmlUrl ? (
        <GithubConnect onLinked={() => setReloadKey((key) => key + 1)} sessionId={sessionId} />
      ) : null}

      {log?.unrecoverable || log?.syncStatus === "error" ? (
        <div className="shrink-0 border-b border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {log.unrecoverable ? "仓库同步已冻结:" : "最近一次同步失败:"} {log.syncError ?? "未知错误"}
        </div>
      ) : null}
      {error ? (
        <div className="shrink-0 border-b border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      ) : null}

      {commits.length === 0 ? (
        <Empty
          title={log ? "还没有提交" : "加载中…"}
          hint="每一轮对话结束后,沙箱里的改动会自动提交并推送到 GitHub。"
        />
      ) : (
        <ol className="min-h-0 flex-1 overflow-y-auto p-3">
          {commits.map((commit, index) => {
            const url = commit.sha && commit.pushed ? commitUrl(commit.sha) : undefined;
            return (
              <li className="relative flex gap-3 pb-4" key={commit.runId}>
                {index < commits.length - 1 ? (
                  <span className="absolute top-6 bottom-0 left-[7px] w-px bg-border" />
                ) : null}
                <span className="relative z-10 mt-0.5 shrink-0 bg-background">
                  <StatusIcon status={commit.status} />
                </span>
                <div className="min-w-0 flex-1 rounded-md border border-border p-2.5">
                  <p className="text-sm leading-snug font-medium break-words">
                    {commit.message ?? `turn-${commit.turnNumber}`}
                  </p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span
                      className={cn(
                        "rounded px-1.5 py-0.5",
                        commit.status === "synced" && "bg-emerald-500/10 text-emerald-600",
                        (commit.status === "error" || commit.status === "conflict") &&
                          "bg-destructive/10 text-destructive",
                        (commit.status === "pending" || commit.status === "syncing") &&
                          "bg-amber-500/10 text-amber-600",
                      )}
                    >
                      {STATUS_LABEL[commit.status]}
                    </span>
                    {commit.sha ? (
                      url ? (
                        <a
                          className="inline-flex items-center gap-1 font-mono hover:text-foreground hover:underline"
                          href={url}
                          rel="noreferrer"
                          target="_blank"
                        >
                          <GitCommitHorizontalIcon className="size-3" />
                          {commit.sha.slice(0, 7)}
                        </a>
                      ) : (
                        <span
                          className="inline-flex items-center gap-1 font-mono"
                          title={commit.pushed ? undefined : "本地提交,尚未推送"}
                        >
                          <GitCommitHorizontalIcon className="size-3" />
                          {commit.sha.slice(0, 7)}
                        </span>
                      )
                    ) : null}
                    {commit.attempts > 1 ? <span>尝试 {commit.attempts} 次</span> : null}
                    <span className="ml-auto tabular-nums">{formatTime(commit.createdAt)}</span>
                  </div>
                  {commit.error && commit.status !== "synced" && commit.status !== "no_changes" ? (
                    <p className="mt-1.5 text-xs break-words text-destructive">{commit.error}</p>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

function Empty({ title, hint }: { readonly title: string; readonly hint: string }) {
  return (
    <div className="flex h-full flex-1 flex-col items-center justify-center gap-2 bg-muted/20 px-6 text-center">
      <GitBranchIcon className="size-6 text-muted-foreground" />
      <p className="text-sm font-medium">{title}</p>
      <p className="max-w-sm text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}
