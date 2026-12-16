// Role registry edits: install starter roles, set fields with one-liners, create, remove and
// approve roles. Global edits change ~/.config/heijunka/roles/<role>.yaml. Project edits change
// <repo>/.agents/heijunka/heijunka.yaml under roles.<role>. YAML comments survive edits.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseDocument, stringify as stringifyYaml } from "yaml";
import { STARTER_ROLES } from "../assets.ts";
import { audit } from "../core/audit.ts";
import { ConfigError, loadRole, roleFile } from "../core/config.ts";
import { isValidName } from "../core/ids.ts";
import { paths, type Project } from "../core/paths.ts";
import { EFFORTS, RoleSchema } from "../core/schema.ts";

type Env = Record<string, string | undefined>;

export class RoleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RoleError";
  }
}

export type InstallResult = { name: string; action: "installed" | "kept" | "replaced" };

export function installStarterRoles(names: string[], options: { env?: Env; overwrite?: boolean } = {}): InstallResult[] {
  const env = options.env ?? process.env;
  const dir = paths(env).roles;
  mkdirSync(dir, { recursive: true });
  const results: InstallResult[] = [];
  for (const name of names) {
    const starter = STARTER_ROLES[name];
    if (!starter) throw new RoleError(`No starter role "${name}".`);
    const yamlFile = join(dir, `${name}.yaml`);
    const exists = existsSync(yamlFile);
    if (exists && !options.overwrite) {
      results.push({ name, action: "kept" });
      continue;
    }
    if (exists) backup(yamlFile);
    writeFileSync(yamlFile, starter.yaml);
    const mdFile = join(dir, `${name}.md`);
    if (!existsSync(mdFile) || options.overwrite) {
      if (existsSync(mdFile)) backup(mdFile);
      writeFileSync(mdFile, starter.md);
    }
    results.push({ name, action: exists ? "replaced" : "installed" });
    audit("heijunka", "role.install", { role: name }, { action: exists ? "replaced" : "installed" });
  }
  return results;
}

function backup(file: string): void {
  const trash = join(dirname(file), ".trash");
  mkdirSync(trash, { recursive: true });
  const base = file.slice(file.lastIndexOf("/") + 1);
  renameSync(file, join(trash, `${Date.now()}-${base}`));
}

const PROFILE_KEYS = new Set(["model", "harness", "effort"]);
const TOP_KEYS = new Set(["job", "voice", "sandbox", "isolation", "mode", "status", "instructions"]);
const LIST_KEYS = new Set(["anti_jobs", "consumers"]);
const SKILL_KEYS: Record<string, string> = { primary: "primary", deny: "deny", "skills.primary": "primary", "skills.deny": "deny" };

export function parseAssignments(pairs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new RoleError(`Use key=value, not "${pair}".`);
    out[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return out;
}

function parseEffort(value: string): string | [string, string] {
  const parts = value.replace(/[[\]\s]/g, "").split(/[,-]/).filter(Boolean);
  for (const p of parts) if (!(EFFORTS as readonly string[]).includes(p)) throw new RoleError(`Effort must be one of ${EFFORTS.join(", ")}.`);
  if (parts.length === 1) return parts[0]!;
  if (parts.length === 2) return [parts[0]!, parts[1]!];
  throw new RoleError("Effort is one level or a range: high, or medium-xhigh.");
}

function list(value: string): string[] {
  return value
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

/**
 * Apply one-line edits. Profile keys (model, harness, effort) change the first profile.
 * Example: heijunka role set reviewer model=astra harness=codex --project
 */
export function setRole(name: string, assignments: Record<string, string>, options: { project?: Project | null; env?: Env } = {}): string {
  const env = options.env ?? process.env;
  for (const key of Object.keys(assignments)) {
    if (!PROFILE_KEYS.has(key) && !TOP_KEYS.has(key) && !LIST_KEYS.has(key) && !SKILL_KEYS[key]) {
      throw new RoleError(`Unknown key "${key}". Keys: ${[...PROFILE_KEYS, ...TOP_KEYS, ...LIST_KEYS, "primary", "deny"].join(", ")}.`);
    }
  }
  const current = loadRole(name, { project: options.project ?? null, env }).value;
  const file = options.project ? join(options.project.dir, "heijunka.yaml") : roleFile(name, env);
  const before = existsSync(file) ? readFileSync(file, "utf8") : "";
  const doc = parseDocument(before || "{}");
  const base = options.project ? ["roles", name] : [];

  const profileEdits = Object.entries(assignments).filter(([k]) => PROFILE_KEYS.has(k));
  if (profileEdits.length) {
    const profiles = current.profiles.map((p) => ({ ...p }));
    const first = profiles[0]! as Record<string, unknown>;
    for (const [k, v] of profileEdits) first[k] = k === "effort" ? parseEffort(v) : v;
    doc.setIn([...base, "profiles"], profiles.map((p) => Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined))));
  }
  for (const [k, v] of Object.entries(assignments)) {
    if (TOP_KEYS.has(k)) doc.setIn([...base, k], v);
    else if (LIST_KEYS.has(k)) doc.setIn([...base, k], list(v));
    else if (SKILL_KEYS[k]) doc.setIn([...base, "skills", SKILL_KEYS[k]], list(v));
  }

  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, String(doc));
  try {
    loadRole(name, { project: options.project ?? null, env });
  } catch (error) {
    writeFileSync(file, before);
    throw error instanceof ConfigError ? new RoleError(error.message) : error;
  }
  audit("heijunka", "role.set", { role: name, file }, assignments);
  return file;
}

export type NewRoleInput = {
  name: string;
  job: string;
  anti_jobs: string[];
  consumers: string[];
  voice?: string;
  harness?: string;
  model?: string;
  effort?: string;
  sandbox?: "read-only" | "write" | "yolo";
  isolation?: "worktree" | "in-place";
  primary?: string[];
  instructions?: string;
};

/** Lean roster: a new role needs a job, anti-jobs and a consumer. A role made by an agent waits for the owner. */
export function newRole(input: NewRoleInput, options: { createdBy: string; env?: Env }): { file: string; status: "active" | "pending" } {
  const env = options.env ?? process.env;
  if (!isValidName(input.name)) throw new RoleError("A role name uses lowercase letters, digits, - or _.");
  if (input.name.startsWith("adhoc-")) throw new RoleError('Role names cannot start with "adhoc-".');
  const file = roleFile(input.name, env);
  if (existsSync(file)) throw new RoleError(`Role "${input.name}" exists. Use \`heijunka role set\`.`);
  if (!input.job.trim()) throw new RoleError("A role needs a job.");
  if (input.anti_jobs.length === 0) throw new RoleError("A role needs at least one anti-job.");
  if (input.consumers.length === 0) throw new RoleError("A role needs a consumer: a role or the owner that uses its output.");
  const status = options.createdBy === "user" ? "active" : "pending";
  const role = {
    name: input.name,
    job: input.job.trim(),
    ...(input.voice ? { voice: input.voice } : {}),
    anti_jobs: input.anti_jobs,
    instructions: `${input.name}.md`,
    sandbox: input.sandbox ?? "read-only",
    isolation: input.isolation ?? "in-place",
    mode: "ephemeral",
    profiles: [{ harness: input.harness ?? "claude", model: input.model ?? "opus", effort: input.effort ? parseEffort(input.effort) : "high" }],
    skills: { primary: input.primary ?? [], deny: [] },
    consumers: input.consumers,
    status,
  };
  const parsed = RoleSchema.safeParse(role);
  if (!parsed.success) throw new RoleError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, stringifyYaml(role));
  const md = join(dirname(file), `${input.name}.md`);
  if (!existsSync(md)) writeFileSync(md, input.instructions?.trim() ? `${input.instructions.trim()}\n` : `You are the ${input.name}. ${input.job.trim()}\n`);
  audit(options.createdBy, "role.new", { role: input.name }, { status });
  return { file, status };
}

export function approveRole(name: string, approver: string, env: Env = process.env): void {
  if (approver !== "user") throw new RoleError("Only the owner approves a new role.");
  setRole(name, { status: "active" }, { env });
  audit(approver, "role.approve", { role: name }, {});
}

/** Remove a global role (moved to roles/.trash) or a project override. */
export function removeRole(name: string, options: { project?: Project | null; env?: Env } = {}): string {
  const env = options.env ?? process.env;
  if (options.project) {
    const file = join(options.project.dir, "heijunka.yaml");
    if (!existsSync(file)) throw new RoleError(`No project override for "${name}".`);
    const doc = parseDocument(readFileSync(file, "utf8"));
    if (!doc.hasIn(["roles", name])) throw new RoleError(`No project override for "${name}".`);
    doc.deleteIn(["roles", name]);
    writeFileSync(file, String(doc));
    audit("heijunka", "role.rm", { role: name, file }, { scope: "project" });
    return file;
  }
  const file = roleFile(name, env);
  if (!existsSync(file)) throw new RoleError(`No role "${name}".`);
  backup(file);
  const md = join(dirname(file), `${name}.md`);
  if (existsSync(md)) backup(md);
  audit("heijunka", "role.rm", { role: name, file }, { scope: "global" });
  return file;
}
