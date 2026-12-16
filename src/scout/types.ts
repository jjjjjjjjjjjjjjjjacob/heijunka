// Shared types for the scout connectors. A connector is deterministic and read-only: it fetches
// new signal since a cursor and returns it. Only the scout role (a model) turns signal into briefs.

import type { ScoutConfig } from "../core/schema.ts";

export const SOURCES = ["github", "sentry", "posthog", "x"] as const;
export type SourceName = (typeof SOURCES)[number];

export type SignalKind =
  | "issue"
  | "pr_review"
  | "mention"
  | "ci_failure"
  | "error_new"
  | "error_regressed"
  | "alert";

export type Signal = {
  source: SourceName;
  /** Unique per source. The store de-duplicates on (source, external_id) across runs. */
  external_id: string;
  kind: SignalKind;
  title: string;
  url: string | null;
  detail: string | null;
  /** ISO time of the event at the source. */
  at: string | null;
};

export type FetchResult = { signals: Signal[]; cursor: string | null };

export type CommandResult = { code: number | null; stdout: string; stderr: string };

/** Injected effects, so tests run every connector on fixtures with no network and no `gh`. */
export type ScoutDeps = {
  run: (cmd: string[]) => Promise<CommandResult>;
  fetch: (url: string, init?: { headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
  secret: (name: string) => string | null;
  which: (bin: string) => string | null;
  now: () => Date;
};

export type Connector = {
  name: SourceName;
  /** Null when the source can run; else the reason it is not configured. A missing reason never fails a run. */
  missing(config: ScoutConfig, deps: ScoutDeps): string | null;
  fetch(config: ScoutConfig, cursor: string | null, deps: ScoutDeps): Promise<FetchResult>;
};

/** A first run looks back this far. Later runs start at the stored cursor. */
export const FIRST_RUN_LOOKBACK_MS = 24 * 60 * 60_000;

export function sinceIso(cursor: string | null, deps: ScoutDeps): string {
  if (cursor && !Number.isNaN(Date.parse(cursor))) return new Date(cursor).toISOString();
  return new Date(deps.now().getTime() - FIRST_RUN_LOOKBACK_MS).toISOString();
}

/** GET a JSON document with a bearer token. A non-2xx status throws with the start of the body. */
export async function getJson<T>(deps: ScoutDeps, url: string, token: string): Promise<T> {
  const res = await deps.fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}: ${text.slice(0, 200)}`);
  return JSON.parse(text) as T;
}

export function clip(text: string | null | undefined, max = 200): string | null {
  if (!text) return null;
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat || null;
}
