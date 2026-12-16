// The program state as one Linear markdown block (`heijunka report --linear-md`). The orchestrator
// puts it in the program's Linear issue with its own Linear tools, in place of the Artifact page.
// The block starts at "### heijunka state: <program>" and ends at "heijunka state end: <program>":
// plain-text bounds, because Linear can drop HTML comments. An update replaces that span.
// Pure: the same view and `now` always give the same block.

import { refusalLine } from "../hosts/refusals.ts";
import type { BoardColumn, ProgramView, TaskView } from "./merge.ts";

const COLUMN_STATE: Record<BoardColumn, string> = {
  queued: "Queued",
  working: "Working",
  in_review: "In review",
  blocked: "Blocked",
  done: "Done",
  dropped: "Dropped",
  unknown: "Unknown",
};

const short = (id: string) => id.slice(-8).toLowerCase();
const firstLine = (text: string | null | undefined) => (text ?? "").trim().split("\n")[0] ?? "";
const stamp = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const shortRef = (ref: string | null | undefined) => (ref && /^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 8) : (ref ?? ""));
/** A table cell: one line, no column break. */
const cell = (text: string) => text.replace(/\s+/g, " ").replace(/\|/g, "\\|").trim() || "—";

/** The first line of the block. An update replaces from here to `linearBlockEnd`. */
export const linearBlockStart = (program: string) => `### heijunka state: ${program}`;
export const linearBlockEnd = (program: string) => `heijunka state end: ${program}`;

/** What the owner can see now: live, live on dev, not live yet (and what still has to happen), or in progress. */
export function ownerSees(t: TaskView): string {
  const { live, dev, merged } = t.landing;
  if (live?.on) return `live (${live.target ?? "no target"})`;
  if (dev?.on) return `live on dev (${dev.target ?? "no target"})`;
  switch (t.column) {
    case "queued":
      return "in progress: not started";
    case "working":
      return "in progress";
    case "in_review":
      return "not live yet: waits for review";
    case "blocked":
      return "in progress: blocked on an owner decision";
    case "done":
      if (t.task?.sandbox === "read-only") return "done: nothing to ship";
      return merged?.on ? `not live yet: merged into ${merged.target ?? "the integration branch"}, waits for deploy` : "not live yet: waits for merge";
    case "dropped":
      return "dropped";
    case "unknown":
      return "unknown: no reachable hub holds it";
  }
}

function branchCell(t: TaskView): string {
  const sha = shortRef(t.task?.verified_head ?? t.landing.built?.ref ?? null);
  const branch = t.task?.branch ?? "";
  return [branch, sha].filter(Boolean).join(" @ ");
}

function taskRow(t: TaskView): string {
  const fix = t.task && t.task.fail_count > 0 && t.column !== "done" ? ` (fix ${t.task.fail_count})` : "";
  const brief = t.task ? firstLine(t.task.brief) : "";
  return `| \`${short(t.id)}\` ${cell(brief)} | ${cell(t.linear ?? "")} | ${cell(t.workstream ?? "")} | ${cell(t.task?.owner_id ?? "")} | ${COLUMN_STATE[t.column]}${fix} | ${cell(branchCell(t))} | ${cell(ownerSees(t))} |`;
}

export function renderProgramLinear(view: ProgramView, options: { now: number }): string {
  const p = view.program;
  const hosts = view.hosts.map((h) => (h.ok ? `${h.host} ok` : `${h.host} failed (${h.error ?? "?"})`)).join(", ");
  const open = view.decisions.filter((d) => d.status === "open");
  const lines = [linearBlockStart(p.name), `Updated ${stamp(options.now)} · hosts: ${hosts}`];
  if (p.title || p.goal) lines.push("", [p.title ? `**${p.title}**` : "", p.goal ?? ""].filter(Boolean).join(": "));

  lines.push("", "**Open owner decisions**");
  if (!open.length) lines.push("No open owner decisions.");
  for (const d of open) {
    const facts = [
      d.recommended ? `Recommended: ${firstLine(d.recommended)}` : "No recommendation yet.",
      d.workstream ? `workstream ${d.workstream}` : "",
      d.task_id ? `task \`${short(d.task_id)}\`` : "",
      `answer: \`heijunka program answer ${short(d.id)} "<answer>"\``,
    ].filter(Boolean);
    lines.push(`- [ ] ${firstLine(d.question)} · ${facts.join(" · ")}`);
  }

  lines.push("", "**Tasks**");
  if (!view.tasks.length) lines.push("No tasks yet.");
  else {
    lines.push("| Task | Linear | Workstream | Owner | State | Branch / sha | Owner sees now |", "| --- | --- | --- | --- | --- | --- | --- |");
    for (const t of view.tasks) lines.push(taskRow(t));
  }

  const warnings = [...view.hosts.filter((h) => !h.ok).map((h) => `${h.host} did not answer; its tasks show as Unknown.`), ...view.warnings];
  if (warnings.length) lines.push("", ...warnings.map((w) => `⚠ ${w}`));
  if (view.refusals.length) lines.push("", "**Placement refusals in the last hour**", ...view.refusals.map((r) => `- ${refusalLine(r)} (${r.hub})`));
  lines.push("", linearBlockEnd(p.name));
  return `${lines.join("\n")}\n`;
}
