// Sentry connector. Two issue searches on the organization issues endpoint:
//   - new issues: `is:unresolved firstSeen:>{cursor}`;
//   - regressions: `is:regressed`. The key is the issue id, so one regression gives one signal.
//     An issue that regresses a second time after a resolve stays de-duplicated (known limit).
// Bearer token: the `sentry` secret (an org auth token with event:read).
// LIVE-UNVERIFIED: built from the documented response shape. Verify once the owner sets a token.

import type { ScoutConfig } from "../../core/schema.ts";
import { clip, type Connector, type FetchResult, getJson, type ScoutDeps, type Signal, sinceIso } from "../types.ts";

type SentryIssue = {
  id: string;
  shortId?: string;
  title: string;
  culprit?: string | null;
  permalink?: string | null;
  level?: string;
  firstSeen?: string;
  lastSeen?: string;
  count?: string | number;
  userCount?: number;
  project?: { slug?: string; name?: string };
};

/** Sentry search takes a naive ISO time (UTC) without fractions. */
function searchTime(iso: string): string {
  return iso.replace(/\.\d+Z$/, "").replace(/Z$/, "");
}

export function issuesUrl(config: ScoutConfig, query: string): string {
  const host = config.sentry.host.replace(/\/+$/, "");
  const params = new URLSearchParams();
  // Numeric entries are project ids (the endpoint's `project` parameter). A slug goes into the query.
  const ids = config.sentry.projects.filter((p) => /^\d+$/.test(p));
  const slugs = config.sentry.projects.filter((p) => !/^\d+$/.test(p));
  const fullQuery = slugs.length ? `${query} project:[${slugs.join(",")}]` : query;
  params.set("query", fullQuery);
  if (ids.length) for (const id of ids) params.append("project", id);
  else params.set("project", "-1");
  params.set("limit", "50");
  return `${host}/api/0/organizations/${encodeURIComponent(config.sentry.org)}/issues/?${params}`;
}

function toSignal(issue: SentryIssue, kind: "error_new" | "error_regressed"): Signal {
  const where = [issue.project?.slug, issue.culprit].filter(Boolean).join(" ");
  const count = issue.count !== undefined ? `, ${issue.count} events, ${issue.userCount ?? 0} users` : "";
  return {
    source: "sentry",
    external_id: kind === "error_new" ? `new:${issue.id}` : `regressed:${issue.id}`,
    kind,
    title: `${issue.shortId ? `${issue.shortId}: ` : ""}${issue.title}`,
    url: issue.permalink ?? null,
    detail: clip(`${where}${issue.level ? ` [${issue.level}]` : ""}${count}`),
    at: (kind === "error_new" ? issue.firstSeen : issue.lastSeen) ?? null,
  };
}

export const sentry: Connector = {
  name: "sentry",
  missing(config: ScoutConfig, deps: ScoutDeps) {
    if (!config.sentry.org) return "scout.sentry.org is empty";
    if (!deps.secret("sentry")) return "no sentry secret (heijunka secret set sentry)";
    return null;
  },
  async fetch(config: ScoutConfig, cursor: string | null, deps: ScoutDeps): Promise<FetchResult> {
    const token = deps.secret("sentry")!;
    const started = deps.now().toISOString();
    const since = searchTime(sinceIso(cursor, deps));
    const fresh = await getJson<SentryIssue[]>(deps, issuesUrl(config, `is:unresolved firstSeen:>${since}`), token);
    const regressed = await getJson<SentryIssue[]>(deps, issuesUrl(config, "is:regressed"), token);
    return {
      signals: [...fresh.map((i) => toSignal(i, "error_new")), ...regressed.map((i) => toSignal(i, "error_regressed"))],
      cursor: started,
    };
  },
};
