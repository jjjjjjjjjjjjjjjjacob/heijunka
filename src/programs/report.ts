// `heijunka report` and the program_report MCP tool share this: build this hub's snapshot, ask
// each other Mac for its snapshot (with the ids of its tasks that this hub references), merge.

import type { Db } from "../store/db.ts";
import { mergeSnapshots, type ProgramView } from "./merge.ts";
import { createProgram, ProgramError, upsertWorkstream } from "./programs.ts";
import { fetchRemoteSnapshot, type HostStatus } from "./remote.ts";
import { buildSnapshot, type ProgramSnapshot } from "./snapshot.ts";
import { PROGRAM_NAME, type ProgramRow, type WorkstreamRow } from "./store.ts";

type Env = Record<string, string | undefined>;

export type CollectedProgram = {
  local: ProgramSnapshot;
  remotes: { status: HostStatus; snapshot?: ProgramSnapshot }[];
  /** Null: no reachable hub holds the program. */
  view: ProgramView | null;
};

export async function collectProgram(
  db: Db | null,
  name: string,
  options: { host: string; remotes?: string[]; remoteBin?: string; includeTasks?: string[]; env?: Env; now?: number },
): Promise<CollectedProgram> {
  const local = await buildSnapshot(db, name, { host: options.host, includeTasks: options.includeTasks, now: options.now });
  const remotes = await Promise.all(
    [...new Set(options.remotes ?? [])].map((host) =>
      fetchRemoteSnapshot(host, name, {
        bin: options.remoteBin,
        includeTasks: local.members.filter((m) => m.task_host === host).map((m) => m.task_id),
        env: options.env,
      }),
    ),
  );
  const held = [local, ...remotes.map((r) => r.snapshot)].some((s) => s?.program);
  return { local, remotes, view: held ? mergeSnapshots(local, remotes) : null };
}

/**
 * `program create --from <host>`: the second Mac copies the program id, title, goal, integration
 * ref and workstreams from the first, so both hubs hold one program. Fields given here win.
 */
export async function createProgramFrom(
  db: Db,
  actor: string,
  input: { name: string; title?: string; goal?: string; integration?: string },
  from: { host: string; bin?: string; env?: Env },
): Promise<{ program: ProgramRow; workstreams: WorkstreamRow[] }> {
  if (!PROGRAM_NAME.test(input.name)) throw new ProgramError(`Bad program name "${input.name}".`);
  const remote = await fetchRemoteSnapshot(from.host, input.name, { bin: from.bin, env: from.env });
  if (!remote.snapshot) throw new ProgramError(`${from.host}: ${remote.status.error}`);
  const source = remote.snapshot.program;
  if (!source) throw new ProgramError(`${from.host} has no program "${input.name}".`);
  const program = createProgram(db, actor, {
    name: input.name,
    id: source.id,
    title: input.title ?? source.title ?? undefined,
    goal: input.goal ?? source.goal ?? undefined,
    integration: input.integration ?? source.integration_branch ?? undefined,
  });
  const workstreams = remote.snapshot.workstreams.map((w) =>
    upsertWorkstream(db, input.name, { name: w.name, title: w.title ?? undefined, position: w.position, integration: w.integration_branch ?? undefined }),
  );
  return { program, workstreams };
}
