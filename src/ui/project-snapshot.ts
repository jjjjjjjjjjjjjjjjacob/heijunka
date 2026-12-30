import { createHash } from "node:crypto";
import type { InstanceRow } from "../store/repo.ts";
import type { TaskRow } from "../tasks/tasks.ts";
import type { FleetHostCard } from "./types.ts";

type Agent = Pick<InstanceRow, "id" | "project_key" | "role" | "harness" | "status" | "model" | "last_seen">;
type Task = Pick<TaskRow, "id" | "project_key" | "owner_id" | "verifier_id" | "status" | "created_at" | "closed_at" | "brief" | "thread_id">;
type Host = Pick<FleetHostCard, "name" | "local" | "reachable" | "cores" | "loadPerCore" | "memAvailGb" | "memTotalGb" | "queued"> & {
  leases: ReadonlyArray<{ task_id: string | null }>;
};
type Update = { project_key: string | null; text: string; at: number };

export type ProjectSelection = { project: string; details: boolean; capacity: boolean };

/** Mask complete credentials before reducing a brief, message or model to a shared excerpt. */
export function maskProjectCredentials(text: string) {
  return text.replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+|\bscr_[A-Za-z0-9_-]{32,}|\bscratchi_(?:session|csrf)=[A-Za-z0-9_-]+/gi, "[redacted]");
}

export function projectReader(rows: {
  at: number;
  instances: Agent[];
  tasks: Task[];
  hosts: Host[];
  alive: ReadonlySet<string>;
  updates: ReadonlyMap<string, Update>;
  title: (brief: string) => string;
}) {
  let privateNames: string[] | undefined;
  function redact(value: string) {
    privateNames ??= [...new Set([...rows.instances.map(i => i.id), ...rows.tasks.map(t => t.id), ...rows.hosts.map(h => h.name)])]
      .filter(Boolean).sort((a, b) => b.length - a.length);
    let result = maskProjectCredentials(value.trim());
    for (const name of privateNames) {
      if (result.includes(name)) result = result.replaceAll(name, "[redacted]");
    }
    return result;
  }
  return ({ project, details, capacity }: ProjectSelection) => {
    const alias = (kind: string, value: string) => kind + createHash("sha256").update(JSON.stringify([project, kind, value])).digest("hex").slice(0, 12);
    const selected = rows.instances.filter(i => i.project_key === project)
      .sort((a, b) => Number(rows.alive.has(b.id)) - Number(rows.alive.has(a.id)) || b.last_seen - a.last_seen).slice(0, 128);
    const agents = new Map(selected.map(i => [i.id, alias("A", i.id)]));
    const projectTasks = rows.tasks.filter(t => t.project_key === project);
    const terminal = (task: Task) => ["closed", "failed", "escalated"].includes(task.status);
    const tasks = projectTasks.sort((a, b) => Number(terminal(a)) - Number(terminal(b)) || b.created_at - a.created_at || b.id.localeCompare(a.id)).slice(0, 256);
    const active = new Map<string, string>();
    for (const t of tasks) {
      if (!["open", "in_progress", "awaiting_verification"].includes(t.status)) continue;
      for (const id of [t.owner_id, t.verifier_id]) if (id && !active.has(id)) active.set(id, alias("T", t.id));
    }
    const taskIds = new Set(projectTasks.map(t => t.id));
    const hasLocalAgent = selected.some(i => rows.alive.has(i.id));
    return {
      project_key: project,
      at: rows.at,
      instances: selected.map(i => ({
        project_key: project, id: agents.get(i.id), status: i.status, last_seen: i.last_seen, alive: rows.alive.has(i.id),
        active_task_id: active.get(i.id) ?? null,
        role: ["architect", "backend", "designer", "frontend", "mobile", "operator", "orchestrator", "researcher", "reviewer", "scout", "worker", "agent", "unknown", "other", "implementer", "coordinator", "engineer", "tester"].includes(i.role) ? i.role : "agent",
        harness: ["agy", "claude", "codex", "opencode", "pi", "custom", "fake", "unknown", "other", "gemini"].includes(i.harness) ? i.harness : "other",
        ...(details && i.model ? { model: redact(i.model).slice(0, 80) } : {}),
      })),
      tasks: tasks.map(t => {
        const update = details ? rows.updates.get(t.thread_id) : undefined;
        return {
          project_key: project, id: alias("T", t.id), status: t.status, created_at: t.created_at,
          closed_at: t.closed_at, updated_at: t.closed_at ?? t.created_at,
          owner_id: agents.get(t.owner_id) ?? null,
          ...(t.verifier_id ? { verifier_id: agents.get(t.verifier_id) ?? null } : {}),
          ...(details ? { title: rows.title(redact(t.brief)).slice(0, 140) } : {}),
          ...(update && update.project_key === project ? { latest_update: { text: redact(update.text).slice(0, 300), at: update.at } } : {}),
        };
      }),
      hosts: capacity ? rows.hosts.filter(h => (h.local && hasLocalAgent) || h.leases.some(l => l.task_id && taskIds.has(l.task_id)))
        .slice(0, 32).map(h => ({
          project_key: project, name: alias("H", h.name), reachable: h.reachable, cores: h.cores, loadPerCore: h.loadPerCore,
          memAvailGb: h.memAvailGb, memTotalGb: h.memTotalGb, queued: h.queued, busy: h.leases.length,
        })) : [],
    };
  };
}

export type ProjectReader = ReturnType<typeof projectReader>;
