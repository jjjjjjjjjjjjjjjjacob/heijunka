// Prompt assembly for a heijunka run. The system part carries the role, the three memory indexes
// and the mail protocol. The user part carries the claimed mail.
// Sub-plan 02 loads only the memory indexes; sub-plan 04 adds recall of individual files.

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { paths, type Project } from "../core/paths.ts";
import type { Role } from "../core/schema.ts";

type Env = Record<string, string | undefined>;

export type MemoryLayer = { name: "role" | "project" | "role_project"; label: string; dir: string; index: string | null };

/** Hard ceiling for each injected MEMORY.md index so prompt size stays bounded. */
export const MAX_MEMORY_INDEX_BYTES = 8 * 1024;
const MEMORY_TRUNCATION_NOTICE = "\n... (truncated to 8 KB; use memory_read for full entries)";

/** Trim a MEMORY.md index cleanly on a UTF-8 line boundary when it exceeds `maxBytes`. */
export function capMemoryIndex(text: string, maxBytes: number = MAX_MEMORY_INDEX_BYTES): string {
  const trimmed = text.trim();
  if (Buffer.byteLength(trimmed, "utf8") <= maxBytes) return trimmed;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(MEMORY_TRUNCATION_NOTICE, "utf8"));
  const sliced = Buffer.from(trimmed, "utf8").subarray(0, budget).toString("utf8").replace(/\uFFFD+$/, "");
  const lastNewline = sliced.lastIndexOf("\n");
  const head = (lastNewline > 0 ? sliced.slice(0, lastNewline) : sliced).trimEnd();
  return `${head}${MEMORY_TRUNCATION_NOTICE}`;
}

export function memoryLayers(role: string, project: Project, env: Env = process.env): MemoryLayer[] {
  const p = paths(env);
  const layers: Omit<MemoryLayer, "index">[] = [
    { name: "role", label: `Role memory (${role}, every project)`, dir: p.roleMemory(role) },
    { name: "project", label: `Project memory (${project.slug}, every role)`, dir: join(project.dir, "memory") },
    { name: "role_project", label: `Your notes (${role} in ${project.slug})`, dir: p.roleProjectMemory(project.key, role) },
  ];
  return layers.map((layer) => {
    const file = join(layer.dir, "MEMORY.md");
    return { ...layer, index: existsSync(file) ? capMemoryIndex(readFileSync(file, "utf8")) : null };
  });
}

export function roleInstructions(role: Role, env: Env = process.env): string | null {
  const name = role.instructions ?? `${role.name}.md`;
  const file = isAbsolute(name) ? name : join(paths(env).roles, name);
  return existsSync(file) ? readFileSync(file, "utf8").trim() : null;
}

export const PROTOCOL = `## heijunka protocol

- Mail reaches you in the prompt. Every message has an id.
- Answer each message with the heijunka MCP tool \`reply\` (id, body). In a shell, \`heijunka reply <id> "<text>"\` does the same.
- To message another agent, use the heijunka MCP tool \`send\`. Address an agent as \`<role>\` or \`<role>@<project>\`.
- Write every message in ASD-STE100 (Simplified Technical English):
  - Use one verb for one action. Do not rotate synonyms.
  - Use the active voice and simple tenses.
  - Put one idea in each sentence.
  - Keep an instruction to 20 words or fewer. Keep a description to 25 words or fewer.
  - Use one hedge at most.
  - Code, logs, paths and ids are exempt.
- To save a fact, a lesson or a decision for later runs of your role, use the heijunka MCP tool \`memory_write\`.
- When the work is done, reply, then stop. Heijunka posts your final answer to any sender that got no reply.
- Do not reply to a reply, a result or an acknowledgement unless it asks you a question. Do not send "received" or "noted" messages.
- Do only your job. If the work belongs to another role, say so in your reply.`;

export function buildSystemPrompt(input: {
  role: Role;
  instanceId: string;
  project: Project;
  sandbox: string;
  env?: Env;
  /** Extra skills to highlight (pstack skills while pstack is enabled). */
  extraPrimary?: string[];
  /** Entries that recall chose for this run, shown in full. */
  recalled?: { name: string; layer: string; type: string; description: string; body: string }[];
}): string {
  const { role, instanceId, project } = input;
  const env = input.env ?? process.env;
  const lines: string[] = [];
  lines.push(`# heijunka agent: ${instanceId}`);
  lines.push("");
  lines.push(`You are ${instanceId}, an instance of the heijunka role "${role.name}" in project ${project.slug} (${project.root}).`);
  lines.push(`Job: ${role.job}`);
  if (role.voice) lines.push(`Voice: ${role.voice}`);
  if (role.anti_jobs.length) lines.push(`Not your job: ${role.anti_jobs.join("; ")}.`);
  lines.push(`Sandbox: ${input.sandbox}.${input.sandbox === "read-only" ? " Do not change files." : ""}`);
  const primary = [...new Set([...role.skills.primary, ...(input.extraPrimary ?? [])])];
  if (primary.length) lines.push(`Use these skills first: ${primary.join(", ")}.`);
  if (role.skills.deny.length) lines.push(`Do not use these skills: ${role.skills.deny.join(", ")}.`);
  const instructions = roleInstructions(role, env);
  if (instructions) {
    lines.push("");
    lines.push("## Role instructions");
    lines.push("");
    lines.push(instructions);
  }
  lines.push("");
  lines.push("## Memory");
  lines.push("");
  lines.push("These are indexes. Each line names one entry and says when it is useful.");
  lines.push("If an index line matches the task, read that entry with the heijunka MCP tool `memory_read` before you answer.");
  lines.push("Do not guess a fact that your memory holds.");
  for (const layer of memoryLayers(role.name, project, env)) {
    lines.push("");
    lines.push(`### ${layer.label}`);
    lines.push(`Directory: ${layer.dir}`);
    lines.push(layer.index ?? "(empty)");
  }
  if (input.recalled?.length) {
    lines.push("");
    lines.push("## Recalled memory");
    lines.push("");
    lines.push("Heijunka picked these entries for this mail. They are current.");
    for (const e of input.recalled) {
      lines.push("");
      lines.push(`### ${e.name} (${e.layer}, ${e.type})`);
      lines.push(e.description);
      lines.push("");
      lines.push(e.body.trim());
    }
  }
  lines.push("");
  lines.push(PROTOCOL);
  return `${lines.join("\n")}\n`;
}
