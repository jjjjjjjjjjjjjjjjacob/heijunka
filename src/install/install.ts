// Global integrations: the heijunka plugin for Claude Code and Codex, and heijunka's skills through
// `npx skills`. These change ~/.claude and ~/.codex, so heijunka always shows the plan first, asks,
// snapshots the touched config files, runs the steps, and prints a diff. It never edits the
// owner's existing hooks, skills or plugins: every step only adds heijunka's own entries.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { run, which } from "../adapters/exec.ts";
import { audit } from "../core/audit.ts";

export const HEIJUNKA_SKILLS = ["heijunka-mail", "ste100", "heijunka-memory", "heijunka-handoff", "orchestrate"];

/** The heijunka source tree (plugins/, skills/). HEIJUNKA_REPO wins; else the tree that holds this binary. */
export function heijunkaRoot(env: Record<string, string | undefined> = process.env): string | null {
  // HEIJUNKA_REPO; the compiled binary's tree (dist/heijunka); the npm bundle's tree (dist/heijunka.js);
  // the source tree (src/install).
  const candidates = [env.HEIJUNKA_REPO, dirname(dirname(process.execPath)), resolve(import.meta.dir, ".."), resolve(import.meta.dir, "..", "..")];
  for (const dir of candidates) {
    if (dir && existsSync(join(dir, "plugins", "claude-heijunka")) && existsSync(join(dir, "skills"))) return dir;
  }
  return null;
}

export type InstallStep = {
  id: string;
  title: string;
  command: string[];
  touches: string[];
  /** Returns true when the step is already done. */
  done: () => Promise<boolean>;
};

export function installSteps(root: string): InstallStep[] {
  const home = homedir();
  const skills = HEIJUNKA_SKILLS.filter((s) => existsSync(join(root, "skills", s, "SKILL.md")));
  const contains = async (cmd: string[], needle: RegExp) => {
    if (!which(cmd[0]!)) return false;
    const r = await run(cmd, { timeoutMs: 30_000 });
    return needle.test(r.stdout + r.stderr);
  };
  return [
    {
      id: "claude-marketplace",
      title: "Add the heijunka marketplace to Claude Code",
      command: ["claude", "plugin", "marketplace", "add", root],
      touches: [join(home, ".claude", "plugins", "known_marketplaces.json"), join(home, ".claude", "settings.json")],
      done: () => contains(["claude", "plugin", "marketplace", "list"], /\bheijunka\b/),
    },
    {
      id: "claude-plugin",
      title: "Install the heijunka plugin in Claude Code (hooks + MCP)",
      command: ["claude", "plugin", "install", "heijunka@heijunka"],
      touches: [join(home, ".claude", "settings.json"), join(home, ".claude", "plugins", "installed_plugins.json")],
      done: () => contains(["claude", "plugin", "list"], /heijunka@heijunka/),
    },
    {
      id: "codex-marketplace",
      title: "Add the heijunka marketplace to Codex",
      command: ["codex", "plugin", "marketplace", "add", root],
      touches: [join(home, ".codex", "config.toml")],
      done: () => contains(["codex", "plugin", "marketplace", "list"], /\bheijunka\b/),
    },
    {
      id: "codex-plugin",
      title: "Install the heijunka plugin in Codex (hooks + MCP; trust the hooks once with /hooks)",
      command: ["codex", "plugin", "add", "heijunka@heijunka"],
      touches: [join(home, ".codex", "config.toml")],
      done: async () => existsSync(join(home, ".codex", "config.toml")) && readFileSync(join(home, ".codex", "config.toml"), "utf8").includes('[plugins."heijunka@heijunka"]'),
    },
    {
      id: "skills",
      title: `Install heijunka skills for Claude Code and Codex (${skills.join(", ")})`,
      command: ["npx", "-y", "skills", "add", root, "-g", "-y", "--agent", "claude-code", "codex", "--skill", ...skills],
      touches: [join(home, ".agents", "skills"), join(home, ".claude", "skills"), join(home, ".codex", "skills")],
      // npx skills puts Codex skills in ~/.agents/skills, which Codex reads.
      done: async () =>
        skills.every(
          (s) => existsSync(join(home, ".claude", "skills", s)) && (existsSync(join(home, ".agents", "skills", s)) || existsSync(join(home, ".codex", "skills", s))),
        ),
    },
  ];
}

type Snapshot = Map<string, string | string[] | null>;

function snapshot(paths: string[]): Snapshot {
  const snap: Snapshot = new Map();
  for (const p of paths) {
    if (!existsSync(p)) snap.set(p, null);
    else if (statSync(p).isFile()) snap.set(p, readFileSync(p, "utf8"));
    else snap.set(p, readdirSync(p).sort());
  }
  return snap;
}

/** A unified diff of each touched file, and the new entries of each touched directory. */
export async function diffSnapshots(before: Snapshot, after: Snapshot): Promise<string> {
  const parts: string[] = [];
  const tmp = mkdtempSync(join(tmpdir(), "heijunka-diff-"));
  try {
    for (const [path, old] of before) {
      const now = after.get(path) ?? null;
      if (Array.isArray(old) || Array.isArray(now)) {
        const added = ((now as string[] | null) ?? []).filter((e) => !((old as string[] | null) ?? []).includes(e));
        if (added.length) parts.push(`${path}/\n${added.map((e) => `+ ${e}`).join("\n")}`);
        continue;
      }
      if (old === now) continue;
      const a = join(tmp, "before");
      const b = join(tmp, "after");
      writeFileSync(a, old ?? "");
      writeFileSync(b, now ?? "");
      const r = await run(["diff", "-u", "--label", `${path} (before)`, "--label", `${path} (after)`, a, b]);
      parts.push(r.stdout.trimEnd());
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return parts.join("\n\n") || "(no changes)";
}

export type StepResult = { id: string; status: "done-already" | "ran" | "failed" | "skipped"; output?: string };

export async function runInstall(steps: InstallStep[], options: { log?: (line: string) => void } = {}): Promise<{ results: StepResult[]; diff: string }> {
  const log = options.log ?? (() => {});
  const touched = [...new Set(steps.flatMap((s) => s.touches))];
  const before = snapshot(touched);
  const results: StepResult[] = [];
  for (const step of steps) {
    if (await step.done()) {
      results.push({ id: step.id, status: "done-already" });
      log(`= ${step.title}: already done`);
      continue;
    }
    if (!which(step.command[0]!)) {
      results.push({ id: step.id, status: "skipped", output: `${step.command[0]} not on PATH` });
      log(`- ${step.title}: skipped (${step.command[0]} not on PATH)`);
      continue;
    }
    log(`> ${step.command.join(" ")}`);
    const r = await run(step.command, { timeoutMs: 180_000 });
    const ok = r.code === 0;
    results.push({ id: step.id, status: ok ? "ran" : "failed", output: (r.stdout + r.stderr).trim().slice(-800) });
    audit("heijunka", "install.step", { step: step.id }, { ok, code: r.code });
    log(`${ok ? "+" : "!"} ${step.title}${ok ? "" : `: failed (exit ${r.code})\n${(r.stderr || r.stdout).trim().slice(-400)}`}`);
  }
  return { results, diff: await diffSnapshots(before, snapshot(touched)) };
}
