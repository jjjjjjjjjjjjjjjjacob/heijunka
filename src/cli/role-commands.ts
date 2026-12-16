// `heijunka role ls|show|set|new|rm|approve|install`.

import { explain, listRoles, loadRole } from "../core/config.ts";
import { currentIdentity } from "../core/identity.ts";
import { resolveProject } from "../core/paths.ts";
import { approveRole, installStarterRoles, newRole, parseAssignments, removeRole, setRole } from "../roles/roles.ts";
import { STARTER_ROLE_NAMES } from "../assets.ts";
import { type Args, flagString, parseArgs } from "./args.ts";

const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);

const USAGE = `usage:
  heijunka role ls
  heijunka role show <name> [--project]
  heijunka role set <name> key=value... [--project]     keys: model harness effort sandbox isolation mode job voice status
                                                    anti_jobs consumers primary deny (lists are comma-separated)
  heijunka role new <name> [--job "..."] [--anti-jobs a,b] [--consumers orchestrator] [--harness claude] [--model opus]
                       [--effort high] [--sandbox read-only|write] [--isolation in-place|worktree] [--primary s1,s2]
  heijunka role rm <name> [--project]
  heijunka role approve <name>
  heijunka role install [<name>...] [--overwrite]       copy starter roles into ~/.config/heijunka/roles
`;

function projectFor(args: Args) {
  const dir = flagString(args, "dir");
  return resolveProject(dir ?? process.cwd());
}

export async function roleCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, [
    "dir", "job", "anti-jobs", "consumers", "harness", "model", "effort", "sandbox", "isolation", "primary", "voice", "instructions",
  ]);
  const [sub, name, ...rest] = args.positional;
  const project = projectFor(args);
  switch (sub) {
    case "ls":
    case undefined: {
      const names = listRoles({ project });
      if (names.length === 0) {
        out("No roles yet. Run `heijunka init` or `heijunka role install`.");
        return 0;
      }
      const rows = names.map((n) => {
        try {
          const r = loadRole(n, { project }).value;
          const p = r.profiles[0]!;
          const effort = Array.isArray(p.effort) ? p.effort.join("-") : p.effort;
          return [n, r.status, `${p.harness}/${p.model}@${effort}`, `${r.sandbox}/${r.isolation}`, r.job];
        } catch (error) {
          return [n, "INVALID", "-", "-", (error as Error).message.split("\n")[0]!];
        }
      });
      const widths = [0, 1, 2, 3].map((i) => Math.max(...rows.map((r) => r[i]!.length)));
      for (const r of rows) out(`${r.slice(0, 4).map((c, i) => c.padEnd(widths[i]!)).join("  ")}  ${r[4]}`);
      return 0;
    }
    case "show": {
      if (!name) break;
      const resolved = loadRole(name, { project: args.flags.project ? project : null });
      out(args.flags.json ? JSON.stringify(resolved, null, 2) : explain(resolved).join("\n"));
      return 0;
    }
    case "set": {
      if (!name || rest.length === 0) break;
      const file = setRole(name, parseAssignments(rest), { project: args.flags.project ? project : null });
      out(`updated ${file}`);
      return 0;
    }
    case "new": {
      if (!name && !process.stdin.isTTY) break;
      const me = currentIdentity(project);
      const input = await gatherNewRole(name, args);
      if (!input) return 1;
      const result = newRole(input, { createdBy: me.id });
      out(`created ${result.file} (${result.status})`);
      if (result.status === "pending") out("The owner must approve it: heijunka role approve " + input.name);
      return 0;
    }
    case "rm": {
      if (!name) break;
      out(`removed ${removeRole(name, { project: args.flags.project ? project : null })}`);
      return 0;
    }
    case "approve": {
      if (!name) break;
      approveRole(name, currentIdentity(project).id);
      out(`approved ${name}`);
      return 0;
    }
    case "install": {
      const names = [name, ...rest].filter(Boolean) as string[];
      for (const r of installStarterRoles(names.length ? names : STARTER_ROLE_NAMES, { overwrite: Boolean(args.flags.overwrite) })) {
        out(`${r.action.padEnd(9)} ${r.name}`);
      }
      return 0;
    }
  }
  process.stderr.write(USAGE);
  return 2;
}

const csv = (value: string | undefined) => (value ? value.split(",").map((v) => v.trim()).filter(Boolean) : []);

async function gatherNewRole(name: string | undefined, args: Args) {
  const given = {
    name,
    job: flagString(args, "job"),
    anti_jobs: csv(flagString(args, "anti-jobs")),
    consumers: csv(flagString(args, "consumers")),
  };
  const complete = given.name && given.job && given.anti_jobs.length && given.consumers.length;
  if (!complete && process.stdin.isTTY && !args.flags.yes) {
    const p = await import("@clack/prompts");
    p.intro("heijunka role new");
    const ask = async (message: string, initial?: string, placeholder?: string) => {
      const value = await p.text({ message, initialValue: initial, placeholder, validate: (v) => (v?.trim() ? undefined : "Required.") });
      if (p.isCancel(value)) return null;
      return String(value).trim();
    };
    given.name ??= (await ask("Role name", undefined, "lowercase, for example qa")) ?? undefined;
    if (!given.name) return null;
    given.job ??= (await ask("One job (one sentence)")) ?? undefined;
    if (!given.job) return null;
    if (!given.anti_jobs.length) {
      const v = await ask("Anti-jobs (comma-separated)", undefined, "change code, merge branches");
      if (!v) return null;
      given.anti_jobs = csv(v);
    }
    if (!given.consumers.length) {
      const v = await ask("Who consumes its output (comma-separated roles, or user)", "orchestrator");
      if (!v) return null;
      given.consumers = csv(v);
    }
    p.outro("Writing the role.");
  }
  if (!given.name || !given.job) {
    process.stderr.write("heijunka role new: give --job, --anti-jobs and --consumers, or run it in a terminal.\n");
    return null;
  }
  return {
    name: given.name,
    job: given.job,
    anti_jobs: given.anti_jobs,
    consumers: given.consumers,
    voice: flagString(args, "voice"),
    harness: flagString(args, "harness"),
    model: flagString(args, "model"),
    effort: flagString(args, "effort"),
    sandbox: flagString(args, "sandbox") as "read-only" | "write" | "yolo" | undefined,
    isolation: flagString(args, "isolation") as "worktree" | "in-place" | undefined,
    primary: csv(flagString(args, "primary")),
    instructions: flagString(args, "instructions"),
  };
}
