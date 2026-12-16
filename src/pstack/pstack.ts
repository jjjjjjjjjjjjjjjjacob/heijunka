// Optional pstack layer sourced directly from Lauren Tan's (@poteto) official maintained upstream:
//   https://github.com/cursor/plugins (pstack/ and harness/pstack/claude-code/).
//
// The orchestrator never strictly depends on pstack. When enabled:
//   - sparse-clones the reviewed, pinned commit of cursor/plugins into <state>/vendor/ (or a
//     user-configured policy.pstack.repo / policy.pstack.ref);
//   - for Claude Code, installs poteto's official `pstack@cursor-plugins` plugin tree and writes
//     `~/.claude/rules/pstack-models.md` in poteto's native rule format (no competing SessionStart hook);
//   - for Codex, Antigravity (agy), OpenCode, and Pi, pairs upstream `pstack/skills/` with a compact
//     per-harness runtime adapter doc (same mapping pattern as upstream `docs/harness/claude-code.md`)
//     and writes policy-aligned model sheets.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { run, which } from "../adapters/exec.ts";
import { audit } from "../core/audit.ts";
import { paths } from "../core/paths.ts";
import { resolveModel } from "../core/profile.ts";
import type { Policy } from "../core/schema.ts";
import type { InstallStep } from "../install/install.ts";

type Env = Record<string, string | undefined>;

export const PSTACK_PIN = {
  repo: "https://github.com/cursor/plugins",
  commit: "c6a1d764ee9eb0308ee099e17c04e566c76128b9",
  version: "0.15.51",
  marketplace: "cursor-plugins",
  plugin: "pstack",
  upstreamUrl: "https://github.com/cursor/plugins/tree/main/pstack",
};

export function pstackSource(policy?: Pick<Policy, "pstack"> | null): { repo: string; ref: string; version: string } {
  const repo = policy?.pstack?.repo?.trim() || PSTACK_PIN.repo;
  const ref = policy?.pstack?.ref?.trim() || PSTACK_PIN.commit;
  const version = ref === PSTACK_PIN.commit ? PSTACK_PIN.version : ref.slice(0, 12);
  return { repo, ref, version };
}

export function vendorDir(env: Env = process.env, policy?: Pick<Policy, "pstack"> | null): string {
  const { ref } = pstackSource(policy);
  const tag = ref.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 12);
  return join(paths(env).state, "vendor", `cursor-plugins-${tag}`);
}

/** Path to upstream pstack skills (`pstack/skills/`), or null if not cloned yet. */
export function pstackSkillsDir(env: Env = process.env, policy?: Pick<Policy, "pstack"> | null): string | null {
  const dir = join(vendorDir(env, policy), "pstack", "skills");
  return existsSync(join(dir, "poteto-mode", "SKILL.md")) ? dir : null;
}

/** Path to the runtime adapter doc translating Cursor primitives in pstack skills to a given harness. */
export function adapterDocPath(harness: string, env: Env = process.env, policy?: Pick<Policy, "pstack"> | null): string {
  const root = vendorDir(env, policy);
  if (harness === "claude") return join(root, "pstack", "docs", "harness", "claude-code.md");
  return join(root, "harness-adapters", `${harness}.md`);
}

export type SheetHarness = "claude" | "codex" | "agy" | "opencode" | "pi";

export function sheetPaths(env: Env = process.env): Record<SheetHarness, string> {
  const home = homedir();
  const xdg = env.XDG_CONFIG_HOME || join(home, ".config");
  return {
    // Poteto's official Claude Code adapter reads ~/.claude/rules/pstack-models.md automatically.
    claude: join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "rules", "pstack-models.md"),
    codex: join(env.CODEX_HOME || join(home, ".codex"), "pstack-models.md"),
    agy: join(env.AGY_CONFIG_DIR || join(home, ".gemini", "config"), "pstack-models.md"),
    opencode: join(env.OPENCODE_CONFIG_DIR || join(xdg, "opencode"), "pstack-models.md"),
    pi: join(env.PI_CONFIG_DIR || join(home, ".pi", "agent"), "pstack-models.md"),
  };
}

const ROWS = [
  ["feature, refactoring", "default"],
  ["bug-fix", "strongest"],
  ["perf-issue", "strongest"],
  ["hillclimb", "strongest"],
  ["judgment and prose", "default"],
  ["strongest judgment", "strongest"],
  ["arena runners", "panel"],
  ["arena cross-judge pool", "panel"],
  ["swarm workers", "default"],
  ["interrogate reviewers", "panel"],
  ["thermos reviewers", "default"],
  ["no-comments reviewer", "default"],
] as const;

const HEADER = `# pstack model configuration
# budget: policy
# defaults: 3
# Source: poteto's official pstack (https://github.com/cursor/plugins/tree/main/pstack)
# Generated from policy.yaml. Edit policy.yaml and run \`pstack sync\` to update.
`;

/**
 * Policy-aligned model sheet for each runtime.
 * Claude rows use poteto's official `<model> <effort>` format (`~/.claude/rules/pstack-models.md`).
 * Fable appears only when policy allows it; Haiku is reserved for routing only.
 */
export function sheetFor(harness: SheetHarness, policy: Policy, options: { solAvailable?: boolean } = {}): string {
  let tiers: Record<"default" | "strongest" | "panel", string>;
  if (harness === "claude") {
    const fable = policy.models.fable === "allowed";
    tiers = {
      default: "opus xhigh",
      strongest: fable ? "fable high" : "opus xhigh",
      panel: fable ? "opus xhigh, fable high" : "opus xhigh, opus high",
    };
  } else if (harness === "agy") {
    tiers = {
      default: "inherit",
      strongest: "pro",
      panel: "inherit, pro",
    };
  } else if (harness === "codex") {
    const main = resolveModel(policy, policy.models.machine_control.model);
    const sol = resolveModel(policy, "sol");
    tiers = { default: main, strongest: main, panel: options.solAvailable === false || sol === main ? main : `${main}, ${sol}` };
  } else {
    tiers = {
      default: "inherit-parent",
      strongest: "inherit-parent",
      panel: "inherit-parent",
    };
  }
  const rows = ROWS.map(([role, tier]) => `${role}: ${tiers[tier]}`);
  return `${HEADER}\n${rows.join("\n")}\n`;
}

/**
 * Compact runtime adapter tables for non-Claude/non-Cursor harnesses, mirroring poteto's official
 * `pstack/docs/harness/claude-code.md`. Written beside the sparse clone during sync/install.
 */
export function runtimeAdapterDoc(harness: Exclude<SheetHarness, "claude">): string {
  const rows: Record<Exclude<SheetHarness, "claude">, { title: string; sheet: string; tools: [string, string][] }> = {
    codex: {
      title: "pstack in Codex",
      sheet: "~/.codex/pstack-models.md",
      tools: [
        ["`Task` / `poteto-agent`", "Codex `spawn_agent` or orchestrator `task_create` (cross-provider)"],
        ["`AskQuestion`", "Ask concisely in plain text or use `ask_user`"],
        ["Todolist (`TodoWrite`)", "Track in an uncommitted `.audit/<slug>.todo.md` checklist"],
        ["Run another pstack skill", "Read `<pstack>/skills/<name>/SKILL.md` directly"],
        ["`environment: \"cloud\"`", "Isolated git worktree via orchestrator `task_create`"],
      ],
    },
    agy: {
      title: "pstack in Antigravity (agy)",
      sheet: "~/.gemini/config/pstack-models.md",
      tools: [
        ["`Task` / `poteto-agent`", "`invoke_subagent` (same provider) or T3 `delegate_task` (cross-provider / worktree)"],
        ["`AskQuestion`", "`ask_question`"],
        ["Todolist (`TodoWrite`)", "`update_steps`"],
        ["Run another pstack skill", "`read_file` on `<pstack>/skills/<name>/SKILL.md`"],
        ["`Grep`, `Glob`", "`run_command` with `rg` / `fd`"],
      ],
    },
    opencode: {
      title: "pstack in OpenCode",
      sheet: "~/.config/opencode/pstack-models.md",
      tools: [
        ["`Task` / `poteto-agent`", "OpenCode subagent or orchestrator `task_create`"],
        ["`AskQuestion`", "Ask concisely in plain text"],
        ["Todolist (`TodoWrite`)", "OpenCode todo tool or `.audit/<slug>.todo.md`"],
        ["Run another pstack skill", "Read `<pstack>/skills/<name>/SKILL.md` directly"],
      ],
    },
    pi: {
      title: "pstack in Pi",
      sheet: "~/.pi/agent/pstack-models.md",
      tools: [
        ["`Task` / `poteto-agent`", "Pi subagent extension or orchestrator `task_create`"],
        ["`AskQuestion`", "Ask concisely in plain text"],
        ["Todolist (`TodoWrite`)", "Track in `.audit/<slug>.todo.md`"],
        ["Run another pstack skill", "Read `<pstack>/skills/<name>/SKILL.md` directly"],
      ],
    },
  };
  const spec = rows[harness];
  const table = spec.tools.map(([from, to]) => `| ${from} | ${to} |`).join("\n");
  return `# ${spec.title}\n\nUpstream pstack skills (https://github.com/cursor/plugins/tree/main/pstack) use Cursor tool names. Map each Cursor primitive with this table and read model overrides from \`${spec.sheet}\`.\n\n| Cursor | ${spec.title.replace("pstack in ", "")} |\n| --- | --- |\n${table}\n`;
}

const CODEX_BLOCK_START = "<!-- heijunka:pstack-models start -->";
const CODEX_BLOCK_END = "<!-- heijunka:pstack-models end -->";

/** Codex has no @include: the model rows go into AGENTS.md inside a managed block. */
export function codexAgentsBlock(sheet: string): string {
  const rows = sheet.split("\n").filter((l) => /^[a-z].*: /.test(l));
  return `${CODEX_BLOCK_START}\n## pstack models (managed)\n\n${rows.join("\n")}\n${CODEX_BLOCK_END}`;
}

export function upsertBlock(text: string, block: string): string {
  const start = text.indexOf(CODEX_BLOCK_START);
  const end = text.indexOf(CODEX_BLOCK_END);
  if (start >= 0 && end > start) return `${text.slice(0, start)}${block}${text.slice(end + CODEX_BLOCK_END.length)}`;
  return `${text.trimEnd()}${text.trim() ? "\n\n" : ""}${block}\n`;
}

export type SyncResult = { file: string; changed: boolean }[];

/** Write model sheets for detected/configured harnesses, the Codex AGENTS.md block, and runtime adapter docs. */
export function syncSheets(
  policy: Policy,
  options: { env?: Env; solAvailable?: boolean; dryRun?: boolean; includeAgy?: boolean; includeOptional?: boolean } = {},
): SyncResult {
  const env = options.env ?? process.env;
  const sheets = sheetPaths(env);
  const results: SyncResult = [];
  const write = (file: string, text: string) => {
    const before = existsSync(file) ? readFileSync(file, "utf8") : null;
    const changed = before !== text;
    if (changed && !options.dryRun) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    results.push({ file, changed });
  };
  const claudeSheet = sheetFor("claude", policy);
  const codexSheet = sheetFor("codex", policy, { solAvailable: options.solAvailable });
  write(sheets.claude, claudeSheet);
  write(sheets.codex, codexSheet);
  const agents = join(dirname(sheets.codex), "AGENTS.md");
  const current = existsSync(agents) ? readFileSync(agents, "utf8") : "";
  write(agents, upsertBlock(current, codexAgentsBlock(codexSheet)));
  const syncAgy = options.includeAgy ?? (Boolean(env.AGY_CONFIG_DIR) || Boolean(which("agy")));
  if (syncAgy) write(sheets.agy, sheetFor("agy", policy));
  if (options.includeOptional || env.OPENCODE_CONFIG_DIR || which("opencode")) write(sheets.opencode, sheetFor("opencode", policy));
  if (options.includeOptional || env.PI_CONFIG_DIR || which("pi")) write(sheets.pi, sheetFor("pi", policy));
  if (!options.dryRun && existsSync(vendorDir(env, policy))) {
    for (const h of ["codex", "agy", "opencode", "pi"] as const) {
      write(adapterDocPath(h, env, policy), runtimeAdapterDoc(h));
    }
  }
  if (!options.dryRun) audit("heijunka", "pstack.sync", {}, results);
  return results;
}

export function installSteps(env: Env = process.env, policy?: Pick<Policy, "pstack"> | null): InstallStep[] {
  const src = pstackSource(policy);
  const dir = vendorDir(env, policy);
  const home = homedir();
  const contains = async (cmd: string[], needle: RegExp) => {
    if (!which(cmd[0]!)) return false;
    const r = await run(cmd, { timeoutMs: 30_000 });
    return needle.test(r.stdout + r.stderr);
  };
  const id = `${PSTACK_PIN.plugin}@${PSTACK_PIN.marketplace}`;
  const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const replace = (drop: string[], add: string[]) => ["sh", "-c", `${drop.join(" ")} >/dev/null 2>&1; ${add.map((a) => `'${a}'`).join(" ")}`];
  const sparseClone = [
    "sh",
    "-c",
    [
      `rm -rf '${dir}'`,
      `mkdir -p '${dirname(dir)}'`,
      `git clone --filter=blob:none --no-checkout --sparse -q '${src.repo}' '${dir}'`,
      `git -C '${dir}' sparse-checkout set --cone .claude-plugin pstack harness/pstack/claude-code`,
      `git -C '${dir}' checkout -q '${src.ref}'`,
    ].join(" && "),
  ];
  return [
    {
      id: "pstack-clone",
      title: `Sparse-clone poteto's official pstack (${src.repo} @ ${src.ref.slice(0, 8)}, v${src.version})`,
      command: sparseClone,
      touches: [dirname(dir)],
      done: async () =>
        existsSync(join(dir, "pstack", "skills", "poteto-mode", "SKILL.md")) &&
        (await run(["git", "-C", dir, "rev-parse", "HEAD"])).stdout.trim().startsWith(src.ref.slice(0, 8)),
    },
    ...(which("claude")
      ? [
          {
            id: "pstack-claude-marketplace",
            title: "Add poteto's pinned cursor/plugins marketplace to Claude Code",
            command: replace(["claude", "plugin", "marketplace", "remove", PSTACK_PIN.marketplace], ["claude", "plugin", "marketplace", "add", dir]),
            touches: [join(home, ".claude", "plugins", "known_marketplaces.json"), join(home, ".claude", "settings.json")],
            done: () => contains(["claude", "plugin", "marketplace", "list"], new RegExp(literal(dir))),
          },
          {
            id: "pstack-claude-plugin",
            title: `Install official pstack (${src.version}) in Claude Code`,
            command: replace(["claude", "plugin", "uninstall", id], ["claude", "plugin", "install", id]),
            touches: [join(home, ".claude", "settings.json"), join(home, ".claude", "plugins", "installed_plugins.json")],
            done: () => contains(["claude", "plugin", "list"], new RegExp(literal(id))),
          },
        ]
      : []),
  ];
}

export type PstackStatus = {
  source: string;
  pinned: string;
  cloned: boolean;
  skillsDir: string | null;
  claudePlugin: boolean | null;
  enabled: boolean;
  sheets: SyncResult;
};

export async function pstackStatus(policy: Policy, env: Env = process.env): Promise<PstackStatus> {
  const src = pstackSource(policy);
  const steps = Object.fromEntries(installSteps(env, policy).map((s) => [s.id, s]));
  return {
    source: src.repo,
    pinned: `${src.ref.slice(0, 8)} (v${src.version})`,
    cloned: await steps["pstack-clone"]!.done(),
    skillsDir: pstackSkillsDir(env, policy),
    claudePlugin: steps["pstack-claude-plugin"] ? await steps["pstack-claude-plugin"].done() : null,
    enabled: policy.pstack.enabled,
    sheets: syncSheets(policy, { env, dryRun: true }),
  };
}

/** Skills a starter role highlights while pstack is enabled. */
export const PSTACK_PRIMARY: Record<string, string[]> = {
  orchestrator: ["poteto-mode", "swarm", "what-did-i-get-done"],
  architect: ["architect", "how", "why"],
  reviewer: ["interrogate", "thermo-nuclear-code-quality-review"],
  backend: ["poteto-mode", "tdd", "reflect"],
  frontend: ["poteto-mode", "tdd", "reflect"],
  mobile: ["poteto-mode", "reflect"],
  researcher: ["why", "how"],
  designer: ["poteto-mode"],
};
