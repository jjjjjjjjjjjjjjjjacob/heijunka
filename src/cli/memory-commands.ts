// `heijunka memory ls|read|write|forget|promote|proposals|approve|reject`.

import { loadPolicy } from "../core/config.ts";
import { formatFindings } from "../core/ste-lint.ts";
import { openContext } from "../mail/context.ts";
import {
  actorFor,
  decideProposal,
  forgetMemory,
  type Layer,
  LAYERS,
  layerDir,
  listMemory,
  listProposals,
  MEMORY_TYPES,
  type MemoryType,
  promoteMemory,
  readMemory,
  writeMemory,
} from "../memory/memory.ts";
import { flagString, parseArgs } from "./args.ts";

const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);

const USAGE = `usage:
  heijunka memory ls [--role r]
  heijunka memory read <name> [--layer role_project|project|role] [--role r]
  heijunka memory write <name> --description "..." [--type fact|lesson|decision|reference] [--layer ...] [--role r] "<body>"
  heijunka memory forget <name> [--role r]
  heijunka memory promote <name> --to project|role [--role r]
  heijunka memory proposals [--all]
  heijunka memory approve <proposal-id>
  heijunka memory reject <proposal-id>

A heijunka agent writes as its own role. In a plain terminal, name the role with --role.
Writes to role_project apply at once. Writes to project or role become proposals.
`;

export async function memoryCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["role", "layer", "type", "description", "to", "dir", "source"]);
  const [sub, name, ...rest] = args.positional;
  const ctx = openContext({ cwd: flagString(args, "dir") });
  const role = flagString(args, "role");
  const layer = flagString(args, "layer") as Layer | undefined;
  if (layer && !(LAYERS as readonly string[]).includes(layer)) {
    process.stderr.write(`--layer is one of ${LAYERS.join(", ")}\n`);
    return 2;
  }
  switch (sub) {
    case "ls": {
      const actor = actorFor(ctx.me.id, role);
      for (const l of LAYERS) {
        out(`# ${l}  ${layerDir(l, actor.role, ctx.project)}`);
        const entries = listMemory(actor.role, ctx.project).filter((e) => e.layer === l);
        out(entries.length ? entries.map((e) => `- ${e.name} (${e.type}): ${e.description}`).join("\n") : "(empty)");
      }
      return 0;
    }
    case "read": {
      if (!name) break;
      const actor = actorFor(ctx.me.id, role);
      const entry = readMemory(actor.role, ctx.project, name, layer);
      if (!entry) {
        process.stderr.write(`No memory "${name}".\n`);
        return 1;
      }
      out(args.flags.json ? JSON.stringify(entry, null, 2) : `# ${entry.name} [${entry.layer}, ${entry.type}, ${entry.updated}]\n${entry.description}\n\n${entry.body}`);
      return 0;
    }
    case "write": {
      const description = flagString(args, "description");
      const body = rest.length ? rest.join(" ") : !process.stdin.isTTY ? (await Bun.stdin.text()).trim() : "";
      if (!name || !description || !body) break;
      const type = (flagString(args, "type") ?? "fact") as MemoryType;
      if (!(MEMORY_TYPES as readonly string[]).includes(type)) {
        process.stderr.write(`--type is one of ${MEMORY_TYPES.join(", ")}\n`);
        return 2;
      }
      const policy = loadPolicy({ project: ctx.project }).value;
      const result = writeMemory(ctx.db, actorFor(ctx.me.id, role), ctx.project, {
        layer,
        name,
        description,
        type,
        body,
        source: flagString(args, "source"),
        steMode: policy.messaging.ste,
      });
      out(result.file ? `wrote ${result.file}` : `proposed ${result.proposalId} for the ${result.layer} layer (needs approval)`);
      if (result.findings.length) process.stderr.write(`STE findings:\n${formatFindings(result.findings)}\n`);
      return 0;
    }
    case "forget": {
      if (!name) break;
      const removed = forgetMemory(actorFor(ctx.me.id, role), ctx.project, name);
      out(removed ? `forgot ${name}` : `No memory "${name}" in your role-project layer.`);
      return removed ? 0 : 1;
    }
    case "promote": {
      const to = flagString(args, "to");
      if (!name || (to !== "project" && to !== "role")) break;
      out(`proposed ${promoteMemory(ctx.db, actorFor(ctx.me.id, role), ctx.project, name, to)} for the ${to} layer`);
      return 0;
    }
    case "proposals": {
      const rows = listProposals(ctx.db, args.flags.all ? "all" : "pending");
      if (args.flags.json) out(JSON.stringify(rows, null, 2));
      else if (rows.length === 0) out("No pending proposals.");
      else for (const r of rows) out(`--- ${r.id} [${r.status}] ${r.layer} from ${r.proposed_by}\n${r.target_path}\n${r.content.trim()}`);
      return 0;
    }
    case "approve":
    case "reject": {
      if (!name) break;
      const row = decideProposal(ctx.db, name, ctx.me.id, sub === "approve");
      out(`${row.status} ${row.id}: ${row.target_path}`);
      return 0;
    }
  }
  process.stderr.write(USAGE);
  return 2;
}
