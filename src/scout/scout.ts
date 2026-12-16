// `heijunka scout`: fetch new signal from the configured sources, store it, and hand one batch to
// the scout role. The scout (a model) drops noise and briefs the orchestrator. Every source runs
// on its own: a source that is not configured, or that fails, never blocks the others.
//
// Order of a run: check the scout role, fetch every source, then in one transaction store the new
// signals, move the cursors and send the batch. The wake comes after the commit. A dry run fetches
// and prints only.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run as exec } from "../adapters/exec.ts";
import { audit } from "../core/audit.ts";
import { ulid } from "../core/ids.ts";
import { paths, type Project } from "../core/paths.ts";
import type { ScoutConfig } from "../core/schema.ts";
import { getSecret } from "../core/secrets.ts";
import { selfCommand } from "../core/self.ts";
import { installAgent, jobEnv, removeAgent, plistPath } from "../launchd/launchd.ts";
import { type MailContext, resolveRecipient, send } from "../mail/mail.ts";
import { performWake } from "../runner/launch.ts";
import { cronToCalendar } from "../schedule/schedule.ts";
import type { Db } from "../store/db.ts";
import { SCOUT_SENDER_PREFIX } from "./address.ts";
import { github } from "./sources/github.ts";
import { posthog } from "./sources/posthog.ts";
import { sentry } from "./sources/sentry.ts";
import { x } from "./sources/x.ts";
import { getCursor, insertSignals, newOnly, setCursor, type SignalRow } from "./store.ts";
import { type Connector, type ScoutDeps, type Signal, SOURCES, type SourceName } from "./types.ts";

type Env = Record<string, string | undefined>;

export class ScoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScoutError";
  }
}

export const CONNECTORS: Record<SourceName, Connector> = { github, sentry, posthog, x };

export const SCOUT_LABEL = "ai.heijunka.scout";

/** The real effects: `gh`, fetch with a timeout, secrets from the env or the keychain. */
export function defaultDeps(env: Env = process.env): ScoutDeps {
  return {
    run: (cmd) => exec(cmd, { timeoutMs: 60_000 }),
    fetch: (url, init) => fetch(url, { headers: init?.headers, signal: AbortSignal.timeout(30_000) }),
    secret: (name) => getSecret(name, { env }),
    which: (bin) => Bun.which(bin),
    now: () => new Date(),
  };
}

export type SourceOutcome = {
  source: SourceName;
  status: "ok" | "not configured" | "error";
  reason?: string;
  fetched: number;
  new: number;
};

export type ScoutRunResult = {
  dryRun: boolean;
  batchId: string | null;
  /** New signals. In a dry run they have no id and nothing is stored. */
  signals: (Signal & { id?: string })[];
  outcomes: SourceOutcome[];
  message: { id: string; to: string } | null;
  wake: string | null;
};

export function scoutAddress(project: Project): string {
  return `scout@${project.slug}`;
}

/** The batch the scout reads. STE: short sentences, one instruction each. Ids and urls are exempt. */
export function batchBody(batchId: string, signals: (Signal & { id?: string })[]): string {
  const sources = [...new Set(signals.map((s) => s.source))].join(", ");
  const lines = [
    `Scout batch ${batchId}: ${signals.length} new signal${signals.length === 1 ? "" : "s"} from ${sources}.`,
    "Read each signal. Drop the noise.",
    "For each signal that needs action, reply to this message with one brief. Heijunka sends each reply to the orchestrator.",
    "Put the signal id and the url in each brief. Put duplicate signals in one brief.",
    'If no signal needs action, do not reply. End the run with "No action."',
    "",
  ];
  signals.forEach((s, i) => {
    lines.push(`${i + 1}. ${s.id ?? "(dry run)"} | ${s.source} | ${s.kind}${s.at ? ` | ${s.at}` : ""}`);
    lines.push(`   Title: ${s.title}`);
    if (s.url) lines.push(`   URL: ${s.url}`);
    if (s.detail) lines.push(`   Detail: ${s.detail}`);
  });
  return lines.join("\n");
}

function lastRunFile(env: Env): string {
  return join(paths(env).state, "scout", "last-run.json");
}

export type LastRun = { at: string; batch: string | null; sources: Partial<Record<SourceName, SourceOutcome>> };

export function readLastRun(env: Env = process.env): LastRun | null {
  try {
    return JSON.parse(readFileSync(lastRunFile(env), "utf8")) as LastRun;
  } catch {
    return null;
  }
}

function writeLastRun(result: ScoutRunResult, env: Env): void {
  const file = lastRunFile(env);
  const before = existsSync(file) ? readLastRun(env) : null;
  const sources = { ...(before?.sources ?? {}) };
  for (const o of result.outcomes) sources[o.source] = o;
  mkdirSync(join(paths(env).state, "scout"), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), batch: result.batchId, sources }, null, 2)}\n`);
}

export async function runScout(input: {
  ctx: MailContext;
  config: ScoutConfig;
  deps?: ScoutDeps;
  sources?: SourceName[];
  dryRun?: boolean;
  noWake?: boolean;
}): Promise<ScoutRunResult> {
  const { ctx, config } = input;
  const env = ctx.env ?? process.env;
  const deps = input.deps ?? defaultDeps(env);
  const wanted = input.sources?.length ? input.sources : [...SOURCES];
  for (const s of wanted) if (!SOURCES.includes(s)) throw new ScoutError(`Unknown source "${s}". Use ${SOURCES.join(", ")}.`);

  // A live run needs the scout role. Check it before any signal is stored, so no signal is lost.
  const to = scoutAddress(ctx.project);
  let recipient: string | null = null;
  if (!input.dryRun) {
    try {
      recipient = resolveRecipient(ctx, to);
    } catch (error) {
      throw new ScoutError(`Cannot address ${to}: ${(error as Error).message} Install the role with: heijunka init --roles scout`);
    }
  }

  const outcomes: SourceOutcome[] = [];
  const fetched: { source: SourceName; signals: Signal[]; cursor: string | null }[] = [];
  for (const name of wanted) {
    const connector = CONNECTORS[name];
    const missing = connector.missing(config, deps);
    if (missing) {
      outcomes.push({ source: name, status: "not configured", reason: missing, fetched: 0, new: 0 });
      continue;
    }
    try {
      const r = await connector.fetch(config, getCursor(ctx.db, name), deps);
      fetched.push({ source: name, signals: r.signals, cursor: r.cursor });
      outcomes.push({ source: name, status: "ok", fetched: r.signals.length, new: 0 });
    } catch (error) {
      outcomes.push({ source: name, status: "error", reason: (error as Error).message.slice(0, 300), fetched: 0, new: 0 });
    }
  }

  const fresh = newOnly(ctx.db, fetched.flatMap((f) => f.signals));
  for (const o of outcomes) o.new = fresh.filter((s) => s.source === o.source).length;
  const result: ScoutRunResult = { dryRun: Boolean(input.dryRun), batchId: null, signals: fresh, outcomes, message: null, wake: null };
  if (input.dryRun) return result;

  const batchId = ulid();
  let stored: SignalRow[] = [];
  const sent = ctx.db.transaction(() => {
    stored = insertSignals(ctx.db, fresh, batchId);
    for (const f of fetched) setCursor(ctx.db, f.source, f.cursor);
    if (stored.length === 0) return null;
    return send(
      // The batch starts its own thread at depth 0, whoever runs the command.
      { ...ctx, me: { ...ctx.me, depth: 0, threadId: null } },
      {
        to: recipient!,
        from: `${SCOUT_SENDER_PREFIX}${batchId.slice(-8).toLowerCase()}`,
        subject: `scout batch ${batchId}`,
        body: batchBody(batchId, stored),
        kind: "message",
        newThread: true,
        skipLint: true,
      },
    );
  })();
  result.signals = stored;
  if (sent) {
    result.batchId = batchId;
    result.message = { id: sent.message.id, to: sent.recipient };
    result.wake = performWake(sent.wake, { env, actor: "scout", noWake: input.noWake });
  }
  audit("scout", "scout.run", { batch: result.batchId, message: result.message?.id }, { outcomes, new: stored.length });
  writeLastRun(result, env);
  return result;
}

export function formatRun(result: ScoutRunResult): string {
  const lines = result.outcomes.map(
    (o) => `${o.source.padEnd(8)} ${o.status.padEnd(15)} ${o.status === "ok" ? `${o.fetched} fetched, ${o.new} new` : (o.reason ?? "")}`,
  );
  if (result.signals.length === 0) {
    lines.push(result.dryRun ? "dry run: no new signals." : "No new signals. Heijunka sent nothing.");
    return lines.join("\n");
  }
  if (result.dryRun) {
    lines.push("", `dry run: ${result.signals.length} new signal(s). Heijunka stored and sent nothing.`, "", batchBody("(dry run)", result.signals));
  } else {
    lines.push("", `sent batch ${result.batchId} (${result.signals.length} signal(s)) as ${result.message?.id} to ${result.message?.to}; ${result.wake}`);
  }
  return lines.join("\n");
}

export type SourceStatus = {
  source: SourceName;
  configured: boolean;
  reason: string | null;
  cursor: string | null;
  lastRun: string | null;
  lastStatus: string | null;
  lastNew: number | null;
};

export function scoutStatus(db: Db, config: ScoutConfig, deps: ScoutDeps, env: Env = process.env): SourceStatus[] {
  const last = readLastRun(env);
  return SOURCES.map((name) => {
    const missing = CONNECTORS[name].missing(config, deps);
    const row = db.query<{ cursor: string | null; updated_at: number }, [string]>("SELECT cursor, updated_at FROM scout_cursors WHERE source = ?1").get(name);
    const o = last?.sources[name];
    return {
      source: name,
      configured: !missing,
      reason: missing,
      cursor: row?.cursor ?? null,
      lastRun: o ? last!.at : row ? new Date(row.updated_at).toISOString() : null,
      lastStatus: o ? `${o.status}${o.reason ? `: ${o.reason}` : ""}` : null,
      lastNew: o ? o.new : null,
    };
  });
}

/**
 * Write the ai.heijunka.scout launchd agent. It runs `heijunka scout run` in the project root
 * on the cron. Secrets stay in the keychain: the plist never holds HEIJUNKA_SECRET_* values.
 */
export async function scheduleScout(project: Project, cron: string, env: Env = process.env): Promise<{ file: string; entries: number }> {
  const calendar = cronToCalendar(cron);
  const log = join(paths(env).state, "scout", "scout.log");
  mkdirSync(join(paths(env).state, "scout"), { recursive: true });
  const file = await installAgent(
    {
      label: SCOUT_LABEL,
      program: [...selfCommand(), "scout", "run", "--dir", project.root],
      workingDirectory: project.root,
      env: jobEnv(env),
      calendar,
      stdout: log,
      stderr: log,
    },
    env,
  );
  audit("user", "scout.schedule", { plist: file }, { cron, project: project.key });
  return { file, entries: calendar.length };
}

export async function unscheduleScout(env: Env = process.env): Promise<boolean> {
  const removed = await removeAgent(SCOUT_LABEL, env);
  audit("user", "scout.unschedule", { plist: plistPath(SCOUT_LABEL, env) }, { removed });
  return removed;
}
