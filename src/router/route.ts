// The routing pipeline.
//   1. Jev classifies the brief (context-free): judgment or mechanical, writes, needs a human,
//      urgency, machine control, and an effort level.
//   2. Haiku 5.5 assigns a role, an instance, a profile and an effort, with the roster, the
//      project memory index, the thread and the current load as context.
//   3. The policy clamp enforces effort ranges, the Fable rule, availability and machine control.
//   4. Fallbacks: no Haiku -> keyword match on role jobs plus the Jev verdict; no Jev either ->
//      role defaults. An unclear brief goes to the orchestrator.
// An explicit role skips step 2's assignment but still asks Haiku for the effort.

import { z } from "zod";
import { audit } from "../core/audit.ts";
import { listRoles, loadRole } from "../core/config.ts";
import type { Project } from "../core/paths.ts";
import { EFFORTS, type Effort, type Policy, type Role } from "../core/schema.ts";
import { listMemory, type StoredEntry, writeMemory, type MemoryEntry, MEMORY_TYPES } from "../memory/memory.ts";
import { memoryLayers } from "../runner/prompt.ts";
import type { Db } from "../store/db.ts";
import { getLock, instancesForRole, isPidAlive, listProbes, threadMessages, unreadCounts } from "../store/repo.ts";
import { classifyBrief, type JevVerdict } from "./jev.ts";
import { availabilityFrom, clampProfile, keywordRole, namesFable } from "./policy.ts";
import { askS1 } from "./s1.ts";

type Env = Record<string, string | undefined>;

export type RouteDecision = {
  role: string;
  /** An existing instance id, or "new". */
  instance: string;
  profileIndex: number;
  harness: string;
  model: string;
  modelAlias: string;
  effort: Effort;
  source: "explicit" | "s1" | "fallback" | "defaults";
  rationale: string;
  notes: string[];
  memoryFiles: string[];
  jev: JevVerdict | null;
  ms: number;
  /** Narrow the role's sandbox for this run (a read-only delegation). Never widens it. */
  sandbox?: "read-only";
};

export type RouteInput = {
  db: Db;
  project: Project;
  policy: Policy;
  brief: string;
  /** Skip assignment: route to this role (Haiku still sets the effort). */
  role?: string;
  /** Skip Haiku effort: use this effort (still clamped). */
  effort?: Effort;
  threadId?: string | null;
  env?: Env;
  noJev?: boolean;
  noS1?: boolean;
  actor?: string;
};

type RoleSummary = {
  name: string;
  job: string;
  anti_jobs: string[];
  profiles: { index: number; harness: string; model: string; effort: string; when?: string }[];
};

export function rosterFor(project: Project, env?: Env): { roles: Role[]; summaries: RoleSummary[] } {
  const roles: Role[] = [];
  for (const name of listRoles({ project, env })) {
    try {
      const role = loadRole(name, { project, env }).value;
      if (role.status === "active") roles.push(role);
    } catch {
      // An invalid role file never gets work. `heijunka doctor` reports it.
    }
  }
  const summaries = roles.map((r) => ({
    name: r.name,
    job: r.job,
    anti_jobs: r.anti_jobs,
    profiles: r.profiles.map((p, index) => ({
      index,
      harness: p.harness,
      model: p.model,
      effort: Array.isArray(p.effort) ? p.effort.join("-") : p.effort,
      ...(p.when ? { when: p.when } : {}),
    })),
  }));
  return { roles, summaries };
}

const ASSIGN_SYSTEM = `You are the heijunka router. Pick the one role that owns the task in "brief".
Rules:
- Pick the role whose job matches the task. Never pick a role whose anti_jobs include the task.
- Machine control (shell-heavy operations, simulators, local builds, infrastructure CLIs, computer use) goes to the operator role.
- If no role clearly owns the task, pick orchestrator.
- instance: an existing instance id from "instances" that is idle, or "new". Prefer an idle existing instance of the role.
- profile: the index of the role profile to use. Use profile 0 unless a profile's "when" matches the task.
- effort: low for quick or mechanical work; medium for regular work; high when verification decides success; xhigh for edge-case-dense work; max only for fully autonomous mission-critical work.
- memory_files: names from "project_memory" that the task needs. Use [] when none apply.
- rationale: one short sentence.`;

const EFFORT_SYSTEM = `You are the heijunka router. The role for the task in "brief" is fixed. Pick the profile and the effort.
- profile: the index of the role profile to use. Use profile 0 unless a profile's "when" matches the task.
- effort: low for quick or mechanical work; medium for regular work; high when verification decides success; xhigh for edge-case-dense work; max only for fully autonomous mission-critical work.
- rationale: one short sentence.`;

function threadSummary(db: Db, threadId: string | null | undefined): string[] {
  if (!threadId) return [];
  return threadMessages(db, threadId)
    .slice(-6)
    .map((m) => `${m.from_id} -> ${m.to_id} (${m.kind}): ${m.body.replace(/\s+/g, " ").slice(0, 200)}`);
}

function load(db: Db, project: Project, roles: Role[]) {
  const unread = unreadCounts(db);
  return roles.flatMap((r) =>
    instancesForRole(db, r.name, project.key).map((i) => {
      const lock = getLock(db, i.id);
      return { id: i.id, role: r.name, state: lock && isPidAlive(lock.pid) ? "running" : "idle", unread: unread[i.id] ?? 0 };
    }),
  );
}

export async function routeBrief(input: RouteInput): Promise<RouteDecision> {
  const started = performance.now();
  const { db, project, policy } = input;
  const { roles, summaries } = rosterFor(project, input.env);
  if (roles.length === 0) throw new Error("No active roles. Run `heijunka init` or `heijunka role install`.");
  const availability = availabilityFrom(listProbes(db));
  const jev = input.noJev || !policy.router.jev.enabled ? null : await classifyBrief(input.brief, { timeoutMs: policy.router.jev.timeout_ms });
  const fableNamed = namesFable(input.brief);
  const s1Off = input.noS1 || !policy.router.s1_enabled;
  const notes: string[] = [];

  let roleName: string;
  let instance = "new";
  let profileIndex = 0;
  let effort: Effort | null = input.effort ?? null;
  let source: RouteDecision["source"];
  let rationale = "";
  let memoryFiles: string[] = [];
  const names = roles.map((r) => r.name);

  if (input.role) {
    roleName = input.role;
    source = "explicit";
    const role = roles.find((r) => r.name === roleName);
    if (role && !effort && !s1Off) {
      const schema = z.object({ profile: z.number().int().min(0), effort: z.enum(EFFORTS), rationale: z.string() });
      const answer = await askS1(
        "effort",
        EFFORT_SYSTEM,
        { brief: input.brief, role: summaries.find((s) => s.name === roleName), jev },
        schema,
        { db, policy, actor: input.actor },
      );
      if (answer) {
        profileIndex = answer.value.profile;
        effort = answer.value.effort;
        rationale = answer.value.rationale;
      }
    }
  } else {
    let answer = null;
    if (!s1Off) {
      const schema = z.object({
        role: z.enum(names as [string, ...string[]]),
        instance: z.string(),
        profile: z.number().int().min(0),
        effort: z.enum(EFFORTS),
        memory_files: z.array(z.string()),
        rationale: z.string(),
      });
      const projectIndex = memoryLayers("orchestrator", project, input.env).find((l) => l.name === "project")?.index ?? null;
      answer = await askS1(
        "assign",
        ASSIGN_SYSTEM,
        {
          brief: input.brief,
          jev,
          roles: summaries,
          instances: load(db, project, roles),
          project_memory: projectIndex,
          thread: threadSummary(db, input.threadId),
        },
        schema,
        { db, policy, actor: input.actor },
      );
    }
    if (answer) {
      roleName = answer.value.role;
      instance = answer.value.instance;
      profileIndex = answer.value.profile;
      effort ??= answer.value.effort;
      memoryFiles = answer.value.memory_files;
      rationale = answer.value.rationale;
      source = "s1";
    } else {
      const keyword = keywordRole(input.brief, roles);
      roleName = keyword && keyword.score >= 2 ? keyword.role : names.includes("orchestrator") ? "orchestrator" : names[0]!;
      rationale = keyword && keyword.score >= 2 ? `keyword match (${keyword.score})` : "no clear owner; sent to the orchestrator";
      source = jev ? "fallback" : "defaults";
    }
  }

  // Machine control goes to the operator, whatever the assignment said.
  if (!input.role && jev && jev.machineControl >= 0.7 && names.includes("operator") && roleName !== "operator") {
    notes.push(`machine control (${jev.machineControl.toFixed(2)}): routed to operator instead of ${roleName}`);
    roleName = "operator";
    instance = "new";
    profileIndex = 0;
  }

  const role = roles.find((r) => r.name === roleName) ?? (input.role ? loadRole(roleName, { project, env: input.env }).value : roles[0]!);
  // An instance id from Haiku must belong to the chosen role in this project.
  if (instance !== "new" && !instancesForRole(db, role.name, project.key).some((i) => i.id === instance)) instance = "new";
  effort ??= jev?.effort ?? null;
  const clamped = clampProfile(policy, role, { profileIndex, effort, fableNamed }, availability);
  const decision: RouteDecision = {
    role: role.name,
    instance,
    profileIndex: clamped.profileIndex,
    harness: clamped.harness,
    model: clamped.model,
    modelAlias: clamped.modelAlias,
    effort: clamped.effort,
    source,
    rationale,
    notes: [...notes, ...clamped.notes],
    memoryFiles,
    jev,
    ms: Math.round(performance.now() - started),
  };
  audit(input.actor ?? "router", "router.decision", { role: decision.role, instance: decision.instance }, decision);
  return decision;
}

// ---- Triage for mail to a busy instance ----

export type TriageDecision = { action: "wake_now" | "batch" | "answer_from_memory"; answer: string; memory_file: string; rationale: string };

const TRIAGE_SYSTEM = `You are the heijunka inbox triage. The recipient is busy with other work. Decide what happens to the new message in "message".
- wake_now: the message changes or stops the recipient's current work, or it is urgent. It interrupts between tool calls.
- batch: the message can wait until the recipient's current turn ends. This is the default.
- answer_from_memory: the message asks only for a fact, and one entry in "memory" answers it exactly. Put the answer in "answer", written in Simplified Technical English, and the entry name in "memory_file". Never use this for tasks or decisions.
Use "" for answer and memory_file when the action is not answer_from_memory.`;

export async function triageMessage(input: {
  db: Db;
  policy: Policy;
  project: Project;
  recipientRole: string;
  body: string;
  kind: string;
  env?: Env;
  actor?: string;
}): Promise<TriageDecision | null> {
  if (!input.policy.router.triage) return null;
  const memory = listMemory(input.recipientRole, input.project, input.env)
    .slice(0, 20)
    .map((e) => ({ name: e.name, layer: e.layer, description: e.description, body: e.body.slice(0, 600) }));
  const schema = z.object({
    action: z.enum(["wake_now", "batch", "answer_from_memory"]),
    answer: z.string(),
    memory_file: z.string(),
    rationale: z.string(),
  });
  const answer = await askS1("triage", TRIAGE_SYSTEM, { message: input.body, kind: input.kind, memory }, schema, {
    db: input.db,
    policy: input.policy,
    actor: input.actor,
  });
  if (!answer) return null;
  const value = answer.value;
  // Guard the memory answer: the cited entry must exist, and tasks never get one.
  if (value.action === "answer_from_memory" && (input.kind === "task" || !memory.some((m) => m.name === value.memory_file) || !value.answer.trim())) {
    return { ...value, action: "batch" };
  }
  return value;
}

// ---- Recall: which memory entries a run gets in full ----

const RECALL_SYSTEM = `You are the heijunka memory recall. Pick the memory entries that the agent needs for the mail in "mail".
Return their names in "files", most useful first. Pick at most "max" entries. Return [] when none apply.`;

export async function recallMemory(input: {
  db: Db;
  policy: Policy;
  project: Project;
  role: string;
  mail: string;
  hinted?: string[];
  env?: Env;
  actor?: string;
}): Promise<StoredEntry[]> {
  if (!input.policy.router.recall) return [];
  const entries = listMemory(input.role, input.project, input.env);
  if (entries.length === 0) return [];
  const size = entries.reduce((n, e) => n + e.body.length + e.description.length, 0);
  // Small memory: inline all of it. No model call needed.
  if (size <= input.policy.router.recall_inline_chars) return entries;
  const max = input.policy.router.recall_max_files;
  const schema = z.object({ files: z.array(z.string()).max(max * 2) });
  const answer = await askS1(
    "recall",
    RECALL_SYSTEM,
    { mail: input.mail.slice(0, 6000), max, entries: entries.map((e) => ({ name: e.name, layer: e.layer, description: e.description })), hinted: input.hinted ?? [] },
    schema,
    { db: input.db, policy: input.policy, actor: input.actor },
  );
  const wanted = answer?.value.files ?? input.hinted ?? [];
  const picked: StoredEntry[] = [];
  let budget = 32_000;
  for (const name of wanted) {
    const entry = entries.find((e) => e.name === name);
    if (!entry || picked.includes(entry)) continue;
    budget -= entry.body.length;
    if (budget < 0 || picked.length >= max) break;
    picked.push(entry);
  }
  return picked;
}

// ---- Consolidation: what a finished task teaches the role ----

const CONSOLIDATE_SYSTEM = `You are the heijunka memory consolidator. A heijunka agent finished a task. Decide what later runs must remember.
- Write at most 3 entries. Write none when the result holds nothing durable.
- Keep only facts, lessons, decisions or references that the code and git history do not record.
- layer: role_project for notes about this project; project when every role in the project needs it; role when the role needs it in every project.
- name: lowercase words joined by -. Reuse an existing name to update that entry.
- description: one line that says when the entry is useful.
- body: Simplified Technical English. Short sentences, active voice. Fact first, then why it matters.`;

export async function consolidateMemory(input: {
  db: Db;
  policy: Policy;
  project: Project;
  instanceId: string;
  role: string;
  brief: string;
  result: string;
  sourceMessage: string;
  env?: Env;
}): Promise<{ written: string[]; proposed: string[] }> {
  const out = { written: [] as string[], proposed: [] as string[] };
  if (!input.policy.router.consolidate || !input.result.trim()) return out;
  const existing = listMemory(input.role, input.project, input.env).map((e) => ({ name: e.name, layer: e.layer, description: e.description }));
  const schema = z.object({
    entries: z
      .array(
        z.object({
          layer: z.enum(["role_project", "project", "role"]),
          name: z.string(),
          description: z.string(),
          type: z.enum(MEMORY_TYPES),
          body: z.string(),
        }),
      )
      .max(3),
  });
  const answer = await askS1(
    "consolidate",
    CONSOLIDATE_SYSTEM,
    { role: input.role, brief: input.brief.slice(0, 4000), result: input.result.slice(0, 8000), existing },
    schema,
    { db: input.db, policy: input.policy, actor: input.instanceId, noCache: true },
  );
  for (const entry of answer?.value.entries ?? []) {
    try {
      const res = writeMemory(
        input.db,
        { id: input.instanceId, role: input.role },
        input.project,
        { ...(entry as Omit<MemoryEntry, "source" | "updated">), layer: entry.layer, source: `${input.instanceId}/${input.sourceMessage}`, steMode: "warn" },
        input.env,
      );
      if (res.file) out.written.push(res.file);
      if (res.proposalId) out.proposed.push(res.proposalId);
    } catch (error) {
      audit(input.instanceId, "memory.consolidate_failed", { message: input.sourceMessage }, { error: String(error) });
    }
  }
  return out;
}
