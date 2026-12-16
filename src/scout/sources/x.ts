// X connector: mentions of one account (API v2 `GET /2/users/{id}/mentions`).
// Bearer token: the `x` secret. When only scout.x.username is set, the user id comes from
// `/2/users/by/username/{username}` on each run (one extra call).
// The cursor is the newest tweet id seen (`since_id`). A first run uses `start_time` instead.
// LIVE-UNVERIFIED: built from the documented response shape. Verify once the owner sets a token.

import type { ScoutConfig } from "../../core/schema.ts";
import { clip, type Connector, type FetchResult, getJson, type ScoutDeps, sinceIso } from "../types.ts";

export const X_API = "https://api.x.com";

type Mentions = {
  data?: { id: string; text: string; created_at?: string; author_id?: string }[];
  includes?: { users?: { id: string; username: string; name?: string }[] };
  meta?: { result_count?: number; newest_id?: string; oldest_id?: string };
};

async function userId(config: ScoutConfig, deps: ScoutDeps, token: string): Promise<string> {
  if (config.x.user_id) return config.x.user_id;
  const name = config.x.username.replace(/^@/, "");
  const r = await getJson<{ data?: { id: string } }>(deps, `${X_API}/2/users/by/username/${encodeURIComponent(name)}`, token);
  if (!r.data?.id) throw new Error(`X has no user "${name}"`);
  return r.data.id;
}

export const x: Connector = {
  name: "x",
  missing(config: ScoutConfig, deps: ScoutDeps) {
    if (!config.x.user_id && !config.x.username) return "scout.x.user_id and scout.x.username are empty";
    if (!deps.secret("x")) return "no x secret (heijunka secret set x)";
    return null;
  },
  async fetch(config: ScoutConfig, cursor: string | null, deps: ScoutDeps): Promise<FetchResult> {
    const token = deps.secret("x")!;
    const id = await userId(config, deps, token);
    const params = new URLSearchParams({
      max_results: "100",
      "tweet.fields": "created_at,author_id",
      expansions: "author_id",
      "user.fields": "username",
    });
    // X wants RFC 3339 without fractions.
    if (cursor) params.set("since_id", cursor);
    else params.set("start_time", sinceIso(null, deps).replace(/\.\d+Z$/, "Z"));
    const r = await getJson<Mentions>(deps, `${X_API}/2/users/${encodeURIComponent(id)}/mentions?${params}`, token);
    const users = new Map((r.includes?.users ?? []).map((u) => [u.id, u.username]));
    const signals = (r.data ?? []).map((t) => {
      const author = t.author_id ? users.get(t.author_id) : undefined;
      return {
        source: "x" as const,
        external_id: t.id,
        kind: "mention" as const,
        title: clip(`${author ? `@${author}` : "someone"}: ${t.text}`, 140) ?? t.id,
        url: author ? `https://x.com/${author}/status/${t.id}` : `https://x.com/i/web/status/${t.id}`,
        detail: clip(t.text, 400),
        at: t.created_at ?? null,
      };
    });
    return { signals, cursor: r.meta?.newest_id ?? cursor };
  },
};
