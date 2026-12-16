// Three memory layers, all markdown files with a MEMORY.md index:
//   role          ~/.config/heijunka/memory/roles/<role>/                      global, one role
//   project       <repo>/.agents/heijunka/memory/                               shared, in the repo
//   role_project  ~/.config/heijunka/memory/projects/<key>/roles/<role>/        private, one role in one project
//
// An agent writes its own role_project layer directly. A write to the project or role layer
// becomes a proposal: the orchestrator (or the owner) approves project proposals, and only the
// owner approves role proposals. Entries are written in STE and linted like mail.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { audit } from "../core/audit.ts";
import { USER_ID } from "../core/identity.ts";
import { parseInstanceId, ulid } from "../core/ids.ts";
import { paths, type Project, slugify } from "../core/paths.ts";
import { lintSte, type SteFinding } from "../core/ste-lint.ts";
import type { Db } from "../store/db.ts";

type Env = Record<string, string | undefined>;

export const LAYERS = ["role_project", "project", "role"] as const;
export type Layer = (typeof LAYERS)[number];
export const MEMORY_TYPES = ["fact", "lesson", "decision", "reference"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export type MemoryEntry = {
  name: string;
  description: string;
  type: MemoryType;
  source: string;
  updated: string;
  body: string;
};

export type StoredEntry = MemoryEntry & { layer: Layer; file: string };

export class MemoryError extends Error {
  constructor(
    message: string,
    readonly findings: SteFinding[] = [],
  ) {
    super(message);
    this.name = "MemoryError";
  }
}

export function layerDir(layer: Layer, role: string, project: Project, env: Env = process.env): string {
  const p = paths(env);
  if (layer === "role") return p.roleMemory(role);
  if (layer === "project") return join(project.dir, "memory");
  return p.roleProjectMemory(project.key, role);
}

export function formatEntry(entry: MemoryEntry): string {
  const front = stringifyYaml({
    name: entry.name,
    description: entry.description,
    type: entry.type,
    source: entry.source,
    updated: entry.updated,
  }).trimEnd();
  return `---\n${front}\n---\n\n${entry.body.trim()}\n`;
}

export function parseEntry(text: string): MemoryEntry | null {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!match) return null;
  const front = (parseYaml(match[1]!) ?? {}) as Record<string, unknown>;
  return {
    name: String(front.name ?? ""),
    description: String(front.description ?? ""),
    type: (MEMORY_TYPES as readonly string[]).includes(String(front.type)) ? (front.type as MemoryType) : "fact",
    source: String(front.source ?? ""),
    updated: String(front.updated ?? ""),
    body: match[2]!.trim(),
  };
}

/** A directory lock: mkdir is atomic. A lock older than 30s is stale. */
function withDirLock<T>(dir: string, fn: () => T): T {
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, ".lock");
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30_000) rmSync(lock, { recursive: true, force: true });
      } catch {
        // Gone already.
      }
      if (Date.now() > deadline) throw new MemoryError(`Memory directory is locked: ${dir}`);
      Bun.sleepSync(15);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function atomicWrite(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

function indexLine(entry: MemoryEntry): string {
  return `- [${entry.name}](${entry.name}.md) — ${entry.description}`;
}

/** Write one entry and update the layer index, under the directory lock. */
export function writeEntryFile(dir: string, entry: MemoryEntry): string {
  return withDirLock(dir, () => {
    const file = join(dir, `${entry.name}.md`);
    atomicWrite(file, formatEntry(entry));
    const indexFile = join(dir, "MEMORY.md");
    const lines = existsSync(indexFile) ? readFileSync(indexFile, "utf8").split("\n").filter((l) => l.trim()) : [];
    const kept = lines.filter((l) => !l.includes(`](${entry.name}.md)`));
    kept.push(indexLine(entry));
    atomicWrite(indexFile, `${kept.join("\n")}\n`);
    return file;
  });
}

function removeEntryFile(dir: string, name: string): boolean {
  return withDirLock(dir, () => {
    const file = join(dir, `${name}.md`);
    if (!existsSync(file)) return false;
    rmSync(file);
    const indexFile = join(dir, "MEMORY.md");
    if (existsSync(indexFile)) {
      const kept = readFileSync(indexFile, "utf8")
        .split("\n")
        .filter((l) => l.trim() && !l.includes(`](${name}.md)`));
      atomicWrite(indexFile, kept.length ? `${kept.join("\n")}\n` : "");
    }
    return true;
  });
}

export type MemoryActor = { id: string; role: string };

/** Who writes: a heijunka instance writes as its role. The owner must name a role. */
export function actorFor(id: string, role?: string): MemoryActor {
  if (role) return { id, role };
  const parsed = parseInstanceId(id);
  if (!parsed || parsed.role.startsWith("adhoc-")) throw new MemoryError("Name the role for this memory with --role <name>.");
  return { id, role: parsed.role };
}

export type WriteInput = {
  layer?: Layer;
  name: string;
  description: string;
  type?: MemoryType;
  body: string;
  source?: string;
  steMode?: "warn" | "block" | "off";
};

export type WriteResult = { layer: Layer; file?: string; proposalId?: string; findings: SteFinding[] };

export function writeMemory(db: Db, actor: MemoryActor, project: Project, input: WriteInput, env: Env = process.env): WriteResult {
  const layer = input.layer ?? "role_project";
  const name = slugify(input.name);
  if (!name) throw new MemoryError("A memory needs a name: lowercase words joined by -.");
  if (!input.description.trim()) throw new MemoryError("A memory needs a one-line description.");
  const findings = input.steMode === "off" ? [] : lintSte(`${input.description}\n${input.body}`);
  if (findings.length && input.steMode === "block") throw new MemoryError("The memory breaks STE rules. Rewrite it.", findings);
  const entry: MemoryEntry = {
    name,
    description: input.description.trim(),
    type: input.type ?? "fact",
    source: input.source ?? actor.id,
    updated: new Date().toISOString().slice(0, 10),
    body: input.body,
  };
  const dir = layerDir(layer, actor.role, project, env);
  if (layer === "role_project") {
    const file = writeEntryFile(dir, entry);
    audit(actor.id, "memory.write", { layer, file }, { name, findings: findings.length });
    return { layer, file, findings };
  }
  const proposalId = propose(db, actor, layer, join(dir, `${name}.md`), formatEntry(entry), input.source ?? null);
  return { layer, proposalId, findings };
}

function propose(db: Db, actor: MemoryActor, layer: Layer, target: string, content: string, sourceTask: string | null): string {
  const id = ulid();
  db.query(
    `INSERT INTO memory_proposals (id, layer, target_path, content, source_task, proposed_by, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
  ).run(id, layer, target, content, sourceTask, actor.id, Date.now());
  audit(actor.id, "memory.propose", { proposal: id, layer, target }, {});
  return id;
}

/** Promote one of the actor's role_project entries to the project or role layer (a proposal). */
export function promoteMemory(db: Db, actor: MemoryActor, project: Project, name: string, to: "project" | "role", env: Env = process.env): string {
  const from = join(layerDir("role_project", actor.role, project, env), `${slugify(name)}.md`);
  if (!existsSync(from)) throw new MemoryError(`No entry "${name}" in your role-project memory.`);
  const text = readFileSync(from, "utf8");
  const entry = parseEntry(text);
  if (!entry) throw new MemoryError(`Entry "${name}" has no frontmatter.`);
  return propose(db, actor, to, join(layerDir(to, actor.role, project, env), `${entry.name}.md`), text, null);
}

export type ProposalRow = {
  id: string;
  layer: Layer;
  target_path: string;
  content: string;
  source_task: string | null;
  proposed_by: string;
  status: "pending" | "approved" | "rejected";
  decided_by: string | null;
  created_at: number;
};

export function listProposals(db: Db, status: ProposalRow["status"] | "all" = "pending"): ProposalRow[] {
  return status === "all"
    ? db.query<ProposalRow, []>("SELECT * FROM memory_proposals ORDER BY id").all()
    : db.query<ProposalRow, [string]>("SELECT * FROM memory_proposals WHERE status = ?1 ORDER BY id").all(status);
}

/** The orchestrator or the owner decides project proposals. Only the owner decides role proposals. */
export function canDecide(deciderId: string, layer: Layer): boolean {
  if (deciderId === USER_ID) return true;
  if (layer !== "project") return false;
  return parseInstanceId(deciderId)?.role === "orchestrator";
}

export function decideProposal(db: Db, id: string, deciderId: string, approve: boolean): ProposalRow {
  const row = db.query<ProposalRow, [string]>("SELECT * FROM memory_proposals WHERE id = ?1").get(id);
  if (!row) throw new MemoryError(`No proposal ${id}.`);
  if (row.status !== "pending") throw new MemoryError(`Proposal ${id} is already ${row.status}.`);
  if (!canDecide(deciderId, row.layer)) {
    throw new MemoryError(
      row.layer === "role" ? "Only the owner approves role memory." : "Only the orchestrator or the owner approves project memory.",
    );
  }
  if (approve) {
    const entry = parseEntry(row.content);
    if (!entry) throw new MemoryError(`Proposal ${id} has no valid entry.`);
    const dir = row.target_path.slice(0, row.target_path.lastIndexOf("/"));
    writeEntryFile(dir, { ...entry, updated: new Date().toISOString().slice(0, 10) });
  }
  db.query("UPDATE memory_proposals SET status = ?2, decided_by = ?3 WHERE id = ?1").run(id, approve ? "approved" : "rejected", deciderId);
  audit(deciderId, approve ? "memory.approve" : "memory.reject", { proposal: id, layer: row.layer, target: row.target_path }, {});
  return { ...row, status: approve ? "approved" : "rejected", decided_by: deciderId };
}

export function listLayer(dir: string, layer: Layer): StoredEntry[] {
  if (!existsSync(dir)) return [];
  const entries: StoredEntry[] = [];
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".md") || file === "MEMORY.md") continue;
    const entry = parseEntry(readFileSync(join(dir, file), "utf8"));
    if (entry) entries.push({ ...entry, layer, file: join(dir, file) });
  }
  return entries;
}

export function listMemory(role: string, project: Project, env: Env = process.env): StoredEntry[] {
  return LAYERS.flatMap((layer) => listLayer(layerDir(layer, role, project, env), layer));
}

/** Read one entry by name. The most specific layer wins: role_project, then project, then role. */
export function readMemory(role: string, project: Project, name: string, layer?: Layer, env: Env = process.env): StoredEntry | null {
  const layers = layer ? [layer] : LAYERS;
  for (const l of layers) {
    const file = join(layerDir(l, role, project, env), `${slugify(name)}.md`);
    if (!existsSync(file)) continue;
    const entry = parseEntry(readFileSync(file, "utf8"));
    if (entry) return { ...entry, layer: l, file };
  }
  return null;
}

export function forgetMemory(actor: MemoryActor, project: Project, name: string, env: Env = process.env): boolean {
  const removed = removeEntryFile(layerDir("role_project", actor.role, project, env), slugify(name));
  if (removed) audit(actor.id, "memory.forget", { layer: "role_project", name }, {});
  return removed;
}
