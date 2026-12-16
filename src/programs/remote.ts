// Read another Mac's snapshot of a program over ssh (sub-plan 17, §6a). The other Mac runs its own
// heijunka on its own schema and prints `report --json`; it opens its hub read-only. Nothing here
// writes to the other Mac. HEIJUNKA_SSH replaces `ssh` in tests.

import { run } from "../adapters/exec.ts";
import { type ProgramSnapshot, SNAPSHOT_VERSION } from "./snapshot.ts";
import { PROGRAM_NAME, SSH_HOST, ULID } from "./store.ts";

type Env = Record<string, string | undefined>;

export type HostStatus = { host: string; ok: boolean; error?: string; generated_at?: number; schema_version?: number };

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * The command the other Mac runs. Non-interactive ssh does not read .zshrc, so the default looks
 * first at the path `bun run link` writes.
 */
export function remoteCommand(program: string, options: { bin?: string; includeTasks?: string[] } = {}): string {
  // The name and the ids pass these patterns, so the command needs no other quoting.
  if (!PROGRAM_NAME.test(program)) throw new Error(`Bad program name "${program}".`);
  const ids = options.includeTasks ?? [];
  for (const id of ids) if (!ULID.test(id)) throw new Error(`Bad task id "${id}". Give full task ids.`);
  const lookup = options.bin ? `b=${quote(options.bin)}` : 'b=$HOME/.local/bin/heijunka; [ -x "$b" ] || b=heijunka';
  return `${lookup}; exec "$b" report --program ${program} --json${ids.length ? ` --include-tasks ${ids.join(",")}` : ""}`;
}

export async function fetchRemoteSnapshot(
  sshHost: string,
  program: string,
  options: { bin?: string; includeTasks?: string[]; timeoutMs?: number; env?: Env } = {},
): Promise<{ status: HostStatus; snapshot?: ProgramSnapshot }> {
  const fail = (error: string) => ({ status: { host: sshHost, ok: false, error } });
  if (!SSH_HOST.test(sshHost)) return fail("bad ssh host name");
  const ssh = (options.env ?? process.env).HEIJUNKA_SSH || "ssh";
  const command = remoteCommand(program, options);
  const r = await run([ssh, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", sshHost, command], { timeoutMs: options.timeoutMs ?? 30_000, env: options.env });
  const stderr = r.stderr.trim();
  if (r.timedOut) return fail("timeout");
  if (r.code === 255) return fail("unreachable (ssh exit 255)");
  if (r.code === 127) return fail("heijunka not found");
  if (/unknown command "report"/.test(stderr)) return fail("the heijunka there has no report command; update it");
  if (r.code !== 0) return fail(`exit ${r.code}${stderr ? `: ${stderr.split("\n")[0]}` : ""}`);
  let snapshot: ProgramSnapshot;
  try {
    snapshot = JSON.parse(r.stdout) as ProgramSnapshot;
  } catch {
    return fail("the output is not a snapshot (not JSON)");
  }
  if (snapshot?.version !== SNAPSHOT_VERSION) return fail(`snapshot version ${String(snapshot?.version)} is not supported`);
  return { status: { host: sshHost, ok: true, generated_at: snapshot.generated_at, schema_version: snapshot.schema_version }, snapshot };
}
