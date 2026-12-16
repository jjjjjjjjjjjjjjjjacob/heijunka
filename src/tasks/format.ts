// Task display, and task creation with routing (the router picks the owner's profile and effort).

import { loadPolicy } from "../core/config.ts";
import type { MailContext } from "../mail/mail.ts";
import { routeBrief } from "../router/route.ts";
import { getInstance } from "../store/repo.ts";
import { resolveRecipient } from "../mail/mail.ts";
import { type CreateTaskInput, createTask, type Evidence, type TaskRow } from "./tasks.ts";

export async function createRoutedTask(ctx: MailContext, input: CreateTaskInput & { noRoute?: boolean }) {
  const policy = ctx.policy ?? loadPolicy({ project: ctx.project, env: ctx.env }).value;
  ctx.policy = policy;
  let to = input.to;
  let route = input.route ?? null;
  if (!input.noRoute) {
    const brief = `${input.brief}\nDone when: ${input.doneWhen}`;
    if (to === "auto") {
      route = await routeBrief({ db: ctx.db, project: ctx.project, policy, brief, env: ctx.env, actor: ctx.me.id });
      to = route.instance !== "new" ? route.instance : route.role;
    } else {
      const inst = getInstance(ctx.db, resolveRecipient(ctx, to));
      if (inst && inst.mode !== "adhoc") route = await routeBrief({ db: ctx.db, project: ctx.project, policy, brief, role: inst.role, env: ctx.env, actor: ctx.me.id });
    }
  } else if (to === "auto") {
    throw new Error("`auto` needs the router. Name the owner role.");
  }
  return createTask(ctx, { ...input, to, route });
}

export function formatTasks(tasks: TaskRow[]): string {
  if (!tasks.length) return "No tasks.";
  return tasks
    .map((t) => {
      const kinds = JSON.parse(t.evidence_required) as string[];
      const given = new Set<string>((JSON.parse(t.evidence) as Evidence[]).map((e) => e.kind));
      const ev = kinds.map((k) => `${k}${given.has(k) ? "+" : "-"}`).join(" ");
      return `${t.id.slice(-8).toLowerCase()}  ${t.status.padEnd(21)} ${t.owner_id}${t.verifier_id ? ` -> ${t.verifier_id}` : ""}${t.branch ? `  ${t.branch}` : ""}  [${ev}]  ${t.brief.split("\n")[0]!.slice(0, 60)}`;
    })
    .join("\n");
}

/** `programs`: the task's program memberships (sub-plan 17); a member gets a program line. */
export function formatTask(t: TaskRow, programs: { program_name: string; workstream_name: string | null }[] = []): string {
  const evidence = JSON.parse(t.evidence) as Evidence[];
  return [
    `task ${t.id} (${t.status})`,
    `owner      ${t.owner_id}`,
    `requester  ${t.requester_id ?? "-"}`,
    `verifier   ${t.verifier_id ?? "-"}`,
    `isolation  ${t.isolation}${t.worktree_path ? ` ${t.worktree_path}` : ""}${t.branch ? ` (${t.branch}, base ${t.base_head?.slice(0, 8)})` : ""}`,
    `brief      ${t.brief}`,
    `done when  ${t.completion_condition}`,
    `evidence   required ${(JSON.parse(t.evidence_required) as string[]).join(", ") || "none"}`,
    ...evidence.map((e) => `           - ${e.kind}: ${e.value}`),
    `summary    ${t.summary ?? "-"}`,
    `verdict    ${t.verdict ?? "-"}${t.verified_head ? ` at ${t.verified_head.slice(0, 8)}` : ""}${t.fail_count ? ` (${t.fail_count} fails)` : ""}`,
    ...(programs.length ? [`program    ${programs.map((p) => (p.workstream_name ? `${p.program_name}/${p.workstream_name}` : p.program_name)).join(", ")}`] : []),
  ].join("\n");
}
