// PostHog connector. Bearer token: the `posthog` secret (a personal API key with alert:read and
// error_tracking:read).
//   - Alerts in the "Firing" state (`/api/projects/{id}/alerts/`). One signal per notification:
//     the key carries last_notified_at, so the same firing episode is not sent twice.
//   - Error tracking issues first seen after the cursor
//     (`/api/environments/{id}/error_tracking/issues/`). The time filter runs here, on the first page.
// LIVE-UNVERIFIED: both endpoints and shapes come from the documented API. The error tracking
// endpoint is the least certain. Verify both once the owner sets a key.

import type { ScoutConfig } from "../../core/schema.ts";
import { clip, type Connector, type FetchResult, getJson, type ScoutDeps, type Signal, sinceIso } from "../types.ts";

type Page<T> = { results: T[]; next?: string | null };

type Alert = {
  id: string;
  name: string;
  state: string;
  enabled?: boolean;
  last_notified_at?: string | null;
  last_checked_at?: string | null;
  insight?: { id?: number; short_id?: string; name?: string | null } | null;
};

type ErrorIssue = {
  id: string;
  status?: string;
  name?: string | null;
  description?: string | null;
  first_seen?: string | null;
};

function base(config: ScoutConfig): string {
  return config.posthog.host.replace(/\/+$/, "");
}

export const posthog: Connector = {
  name: "posthog",
  missing(config: ScoutConfig, deps: ScoutDeps) {
    if (!config.posthog.project_id) return "scout.posthog.project_id is empty";
    if (!deps.secret("posthog")) return "no posthog secret (heijunka secret set posthog)";
    return null;
  },
  async fetch(config: ScoutConfig, cursor: string | null, deps: ScoutDeps): Promise<FetchResult> {
    const token = deps.secret("posthog")!;
    const started = deps.now().toISOString();
    const sinceMs = Date.parse(sinceIso(cursor, deps));
    const host = base(config);
    const id = encodeURIComponent(config.posthog.project_id);
    const signals: Signal[] = [];

    const alerts = await getJson<Page<Alert>>(deps, `${host}/api/projects/${id}/alerts/?limit=100`, token);
    for (const a of alerts.results ?? []) {
      if (a.state.toLowerCase() !== "firing" || a.enabled === false) continue;
      const shortId = a.insight?.short_id;
      signals.push({
        source: "posthog",
        external_id: `alert:${a.id}:${a.last_notified_at ?? a.last_checked_at ?? "firing"}`,
        kind: "alert",
        title: `Alert firing: ${a.name}`,
        url: shortId ? `${host}/project/${id}/insights/${shortId}?alert_id=${a.id}` : `${host}/project/${id}/alerts`,
        detail: clip(a.insight?.name ? `insight ${a.insight.name}` : null),
        at: a.last_notified_at ?? a.last_checked_at ?? null,
      });
    }

    const issues = await getJson<Page<ErrorIssue>>(deps, `${host}/api/environments/${id}/error_tracking/issues/?limit=100`, token);
    for (const issue of issues.results ?? []) {
      if (!issue.first_seen || Date.parse(issue.first_seen) <= sinceMs) continue;
      if (issue.status && issue.status !== "active") continue;
      signals.push({
        source: "posthog",
        external_id: `issue:${issue.id}`,
        kind: "error_new",
        title: issue.name || "Unnamed error",
        url: `${host}/project/${id}/error_tracking/${issue.id}`,
        detail: clip(issue.description),
        at: issue.first_seen,
      });
    }
    return { signals, cursor: started };
  },
};
