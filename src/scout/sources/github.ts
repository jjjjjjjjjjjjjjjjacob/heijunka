// GitHub connector. It uses the owner's `gh` login, so it needs no heijunka secret.
//   - Notifications since the cursor (`gh api notifications`). Only participating reasons count;
//     subscriptions and state changes are noise for the scout.
//   - Failed workflow runs on the configured repos (`gh run list --status failure`).
// The cursor is the ISO time when the last fetch started. Overlap is safe: the store de-duplicates.

import type { ScoutConfig } from "../../core/schema.ts";
import { clip, type Connector, type FetchResult, type ScoutDeps, type Signal, type SignalKind, sinceIso } from "../types.ts";

type Notification = {
  id: string;
  reason: string;
  updated_at: string;
  subject: { title: string; url: string | null; type: string };
  repository: { full_name: string; html_url: string };
};

type FailedRun = { databaseId: number; displayTitle: string; url: string; createdAt: string; workflowName: string };

/** Notification reasons the scout keeps, and their signal kind. Other reasons are dropped. */
export const REASON_KINDS: Record<string, SignalKind> = {
  mention: "mention",
  team_mention: "mention",
  review_requested: "pr_review",
  assign: "issue",
  author: "issue",
  comment: "issue",
  ci_activity: "ci_failure",
};

/** api.github.com/repos/o/r/pulls/1 -> github.com/o/r/pull/1. A subject with no url (a check suite) gets the repo page. */
export function htmlUrl(apiUrl: string | null, repoHtml: string): string {
  if (!apiUrl) return repoHtml;
  return apiUrl
    .replace("https://api.github.com/repos/", "https://github.com/")
    .replace(/\/pulls\/(\d+)/, "/pull/$1")
    .replace(/\/commits\/([0-9a-f]+)/, "/commit/$1");
}

/** `gh api --paginate --slurp` prints one array of pages. */
function parsePages<T>(stdout: string): T[] {
  const parsed = JSON.parse(stdout || "[]") as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((page) => (Array.isArray(page) ? (page as T[]) : [page as T]));
}

async function notifications(since: string, deps: ScoutDeps): Promise<Signal[]> {
  const r = await deps.run(["gh", "api", "notifications", "--paginate", "--slurp", "-X", "GET", "-f", `since=${since}`, "-f", "all=false"]);
  if (r.code !== 0) throw new Error(`gh api notifications failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
  const signals: Signal[] = [];
  for (const n of parsePages<Notification>(r.stdout)) {
    const kind = REASON_KINDS[n.reason];
    if (!kind) continue;
    signals.push({
      source: "github",
      // A thread gets new activity under the same id. The update time makes each activity new.
      external_id: `notification:${n.id}@${n.updated_at}`,
      kind,
      title: n.subject.title,
      url: htmlUrl(n.subject.url, n.repository.html_url),
      detail: clip(`${n.repository.full_name} ${n.subject.type}, reason ${n.reason}`),
      at: n.updated_at,
    });
  }
  return signals;
}

async function failedRuns(repo: string, since: string, deps: ScoutDeps): Promise<Signal[]> {
  const r = await deps.run([
    "gh", "run", "list", "-R", repo, "--status", "failure",
    "--json", "databaseId,displayTitle,url,createdAt,workflowName", "--limit", "20",
  ]);
  if (r.code !== 0) throw new Error(`gh run list -R ${repo} failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
  const sinceMs = Date.parse(since);
  return (JSON.parse(r.stdout || "[]") as FailedRun[])
    .filter((run) => Date.parse(run.createdAt) > sinceMs)
    .map((run) => ({
      source: "github" as const,
      external_id: `run:${repo}:${run.databaseId}`,
      kind: "ci_failure" as const,
      title: `${run.workflowName} failed: ${run.displayTitle}`,
      url: run.url,
      detail: clip(`${repo} workflow run ${run.databaseId}`),
      at: run.createdAt,
    }));
}

export const github: Connector = {
  name: "github",
  missing(config: ScoutConfig, deps: ScoutDeps) {
    if (!config.github.notifications && config.github.repos.length === 0) return "scout.github.notifications is false and scout.github.repos is empty";
    if (!deps.which("gh")) return "gh is not on PATH";
    return null;
  },
  async fetch(config: ScoutConfig, cursor: string | null, deps: ScoutDeps): Promise<FetchResult> {
    const started = deps.now().toISOString();
    const since = sinceIso(cursor, deps);
    const signals: Signal[] = [];
    if (config.github.notifications) signals.push(...(await notifications(since, deps)));
    for (const repo of config.github.repos) signals.push(...(await failedRuns(repo, since, deps)));
    return { signals, cursor: started };
  },
};
