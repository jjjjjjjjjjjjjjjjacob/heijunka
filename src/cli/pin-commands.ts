// `heijunka pin <instance>`, `heijunka unpin <instance>`, `heijunka attach <instance>`.

import { spawn } from "node:child_process";
import { openContext } from "../mail/context.ts";
import { resolveRecipient } from "../mail/mail.ts";
import { attachCommandFor, pinInstance, unpinInstance } from "../pin/pin.ts";
import { getInstance, getProject } from "../store/repo.ts";
import { flagString, parseArgs } from "./args.ts";

const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);

export async function pinCommand(sub: "pin" | "unpin" | "attach", argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["dir"]);
  const target = args.positional[0];
  if (!target) {
    process.stderr.write(`usage: heijunka ${sub} <role|instance>\n`);
    return 2;
  }
  const ctx = openContext({ cwd: flagString(args, "dir") });
  const id = resolveRecipient(ctx, target);
  const inst = getInstance(ctx.db, id);
  if (!inst) throw new Error(`No instance ${id}.`);
  const row = inst.project_key ? getProject(ctx.db, inst.project_key) : null;
  const project = row ? { key: row.key, slug: row.slug, root: row.root, dir: `${row.root}/.agents/heijunka` } : ctx.project;
  if (sub === "pin") {
    out(`${id} pinned: ${await pinInstance(ctx.db, inst, project)}`);
    out(`Attach with: heijunka attach ${id}`);
    return 0;
  }
  if (sub === "unpin") {
    out(`${id} unpinned (${await unpinInstance(ctx.db, inst)})`);
    return 0;
  }
  const cmd = attachCommandFor(inst);
  if (!cmd) {
    process.stderr.write(`${id} is not pinned. Run heijunka pin ${id}.\n`);
    return 1;
  }
  return new Promise((resolve) => {
    const child = spawn(cmd[0]!, cmd.slice(1), { stdio: "inherit" });
    child.on("exit", (code) => resolve(code ?? 0));
    child.on("error", () => resolve(1));
  });
}
