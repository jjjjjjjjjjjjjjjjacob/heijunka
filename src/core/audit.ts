// Append-only audit log: one JSONL file per UTC day. Every message, spawn, routing decision,
// memory write, lock and escalation is recorded here. Writes never throw: the audit must not
// break the action it records.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "./paths.ts";

export type AuditRecord = {
  ts: string;
  actor: string;
  action: string;
  refs?: Record<string, string | null | undefined>;
  data?: unknown;
};

type Env = Record<string, string | undefined>;

export function auditFile(date: Date = new Date(), env: Env = process.env): string {
  return join(paths(env).audit, `${date.toISOString().slice(0, 10)}.jsonl`);
}

export function audit(
  actor: string,
  action: string,
  refs?: AuditRecord["refs"],
  data?: unknown,
  env: Env = process.env,
): void {
  const now = new Date();
  const record: AuditRecord = { ts: now.toISOString(), actor, action };
  if (refs) record.refs = refs;
  if (data !== undefined) record.data = data;
  try {
    mkdirSync(paths(env).audit, { recursive: true });
    appendFileSync(auditFile(now, env), `${JSON.stringify(record)}\n`);
  } catch {
    // Fail open.
  }
}

/** Read audit records, oldest first. `days` limits how many daily files to read. */
export function readAudit(options: { days?: number; env?: Env } = {}): AuditRecord[] {
  const dir = paths(options.env ?? process.env).audit;
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort();
  const selected = options.days ? files.slice(-options.days) : files;
  const records: AuditRecord[] = [];
  for (const file of selected) {
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line) as AuditRecord);
      } catch {
        // Skip a torn line.
      }
    }
  }
  return records;
}
