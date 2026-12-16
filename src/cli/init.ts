// `heijunka init`: set up heijunka on this machine and in the current repo. Safe to run again: it keeps
// existing files, shows what it would install, and asks before it changes ~/.claude or ~/.codex.
//
//   1. Detect Claude Code and Codex.
//   2. Write ~/.config/heijunka/policy.yaml (only the values you change from the defaults).
//   3. Install starter roles (existing role files are kept).
//   4. Scaffold <repo>/.agents/heijunka/ (heijunka.yaml and the project memory index).
//   5. Install the heijunka plugins and skills (asks first; --install with --yes).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMap, parseDocument } from "yaml";
import { DETECTORS } from "../adapters/index.ts";
import { STARTER_ROLE_NAMES } from "../assets.ts";
import { audit } from "../core/audit.ts";
import { paths, type Project, resolveProject } from "../core/paths.ts";
import { heijunkaRoot, installSteps, runInstall } from "../install/install.ts";
import { installStarterRoles } from "../roles/roles.ts";
import { flagString, parseArgs } from "./args.ts";

const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);

const POLICY_HEADER = `# heijunka policy. Only the values you change from the built-in defaults belong here.
# Run \`heijunka config show\` to see every value and the layer that set it.
`;

const PROJECT_FILE = `# heijunka project config. Overrides for this repo only.
# policy:            # any policy.yaml key, for example:
#   messaging: { ste: block }
# roles:             # role overrides, for example:
#   reviewer:
#     profiles: [{ harness: codex, model: astra, effort: high }]
`;

export type InitOptions = {
  yes: boolean;
  install: boolean;
  roles: string[];
  defaultModel?: string;
  escalation?: { inbox: boolean; macos_notify: boolean; push: boolean };
  project: Project | null;
};

export function writePolicyChanges(changes: Record<string, unknown>, env: Record<string, string | undefined> = process.env): string | null {
  const file = paths(env).policy;
  const before = existsSync(file) ? readFileSync(file, "utf8") : POLICY_HEADER;
  const doc = parseDocument(before);
  let changed = !existsSync(file);
  if (Object.keys(changes).length && !isMap(doc.contents)) (doc as { contents: unknown }).contents = doc.createNode({});
  for (const [dotted, value] of Object.entries(changes)) {
    const path = dotted.split(".");
    if (JSON.stringify(doc.getIn(path)) === JSON.stringify(value)) continue;
    doc.setIn(path, value);
    changed = true;
  }
  if (!changed) return null;
  mkdirSync(paths(env).config, { recursive: true });
  writeFileSync(file, String(doc));
  return file;
}

export function scaffoldProject(project: Project): string[] {
  const created: string[] = [];
  const heijunkaYaml = join(project.dir, "heijunka.yaml");
  if (!existsSync(heijunkaYaml)) {
    mkdirSync(project.dir, { recursive: true });
    writeFileSync(heijunkaYaml, PROJECT_FILE);
    created.push(heijunkaYaml);
  }
  const index = join(project.dir, "memory", "MEMORY.md");
  if (!existsSync(index)) {
    mkdirSync(join(project.dir, "memory"), { recursive: true });
    writeFileSync(index, `# ${project.slug} project memory\n`);
    created.push(index);
  }
  return created;
}

export async function initCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["roles", "model", "dir"]);
  const yes = Boolean(args.flags.yes) || !process.stdin.isTTY;
  const inGit = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd: flagString(args, "dir") ?? process.cwd(), stdout: "pipe", stderr: "ignore" }).exitCode === 0;
  const options: InitOptions = {
    yes,
    install: Boolean(args.flags.install),
    roles: flagString(args, "roles")?.split(",").map((r) => r.trim()).filter(Boolean) ?? STARTER_ROLE_NAMES,
    defaultModel: flagString(args, "model"),
    project: inGit && !args.flags["no-project"] ? resolveProject(flagString(args, "dir") ?? process.cwd()) : null,
  };

  const p = yes ? null : await import("@clack/prompts");
  p?.intro("heijunka init");

  // 1. Harnesses.
  const detections = await Promise.all(Object.values(DETECTORS).map((d) => d.detect()));
  for (const d of detections) out(`${d.ok ? "found" : "missing"}  ${d.id}${d.version ? ` ${d.version}` : ""}${d.error ? ` (${d.error})` : ""}`);
  const foundHarnesses = detections.filter((d) => d.ok).map((d) => d.id);

  // 2. Policy.
  const policyChanges: Record<string, unknown> = {};
  if (p) {
    if (foundHarnesses.length > 0) {
      const primaryHarness = await p.select({
        message: "Default harness for agents",
        options: foundHarnesses.map((id) => ({ value: id, label: id })),
        initialValue: foundHarnesses[0],
      });
      if (p.isCancel(primaryHarness)) return 1;
      if (String(primaryHarness) !== "claude") policyChanges["models.default.harness"] = String(primaryHarness);
    }
    const model = await p.text({
      message: "Default model alias or ID (leave empty for harness default)",
      placeholder: "opus",
      defaultValue: options.defaultModel ?? "opus",
    });
    if (p.isCancel(model)) return 1;
    options.defaultModel = String(model).trim() || "opus";
    const channelOptions = [
      { value: "inbox", label: "Orchestrator inbox" },
      ...(process.platform === "darwin" ? [{ value: "macos_notify", label: "macOS notification" }] : []),
      { value: "push", label: "Phone push (when supported by harness)" },
    ];
    const channels = await p.multiselect({
      message: "Where should questions for you go?",
      options: channelOptions,
      initialValues: channelOptions.map((c) => c.value),
      required: false,
    });
    if (p.isCancel(channels)) return 1;
    const chosen = channels as string[];
    options.escalation = { inbox: chosen.includes("inbox"), macos_notify: chosen.includes("macos_notify"), push: chosen.includes("push") };
  }
  if (options.defaultModel && options.defaultModel !== "opus") {
    policyChanges["models.default.model"] = options.defaultModel;
    if (options.defaultModel === "fable") policyChanges["models.fable"] = "allowed";
  }
  if (options.escalation) policyChanges.escalation = options.escalation;
  const policyFile = writePolicyChanges(policyChanges);
  out(policyFile ? `wrote    ${policyFile}` : `kept     ${paths().policy}`);

  // 3. Roles.
  if (p) {
    const picked = await p.multiselect({
      message: "Starter roles to install (existing role files are kept)",
      options: STARTER_ROLE_NAMES.map((r) => ({ value: r, label: r })),
      initialValues: options.roles,
      required: false,
    });
    if (p.isCancel(picked)) return 1;
    options.roles = picked as string[];
  }
  for (const r of installStarterRoles(options.roles)) out(`${r.action.padEnd(9)} role ${r.name}`);

  // 4. Project.
  if (options.project) {
    const created = scaffoldProject(options.project);
    out(created.length ? created.map((f) => `wrote    ${f}`).join("\n") : `kept     ${options.project.dir}`);
  } else {
    out("skipped  project scaffold (not in a git repo)");
  }

  // 5. Plugins and skills.
  const root = heijunkaRoot();
  if (!root) {
    out("skipped  plugins and skills: heijunka cannot find its source tree (set HEIJUNKA_REPO)");
  } else if (/[\\/]_npx[\\/]/.test(root)) {
    // The npx cache is temporary. Plugin marketplaces must point at a lasting install.
    let pkg = "heijunka";
    try {
      pkg = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name?: string }).name ?? pkg;
    } catch {
      // Keep the default name.
    }
    out(`skipped  plugins and skills: heijunka runs from the npx cache. Install it first: npm i -g ${pkg} (or bun add -g ${pkg}), then run heijunka init.`);
  } else {
    const steps = installSteps(root);
    const pending = [];
    for (const step of steps) if (!(await step.done())) pending.push(step);
    if (pending.length === 0) {
      out("kept     plugins and skills (already installed)");
    } else {
      out("\nThese steps change ~/.claude and ~/.codex. They add heijunka's entries only:");
      for (const step of pending) out(`  - ${step.title}\n      ${step.command.join(" ")}\n      touches: ${step.touches.join(", ")}`);
      let go = options.install;
      if (p) {
        const answer = await p.confirm({ message: "Run these steps now?", initialValue: false });
        if (p.isCancel(answer)) return 1;
        go = Boolean(answer);
      }
      if (go) {
        const { results, diff } = await runInstall(pending, { log: out });
        out(`\nChanges:\n${diff}`);
        if (results.some((r) => r.status === "failed")) out("\nSome steps failed. Run `heijunka init` again after you fix them.");
        if (results.some((r) => r.id === "codex-plugin" && r.status === "ran")) out("\nCodex: open a Codex session and run /hooks once to trust the heijunka hooks.");
      } else {
        out(yes ? "skipped  plugins and skills (pass --install to run them)" : "skipped  plugins and skills");
      }
    }
  }

  // 6. Optional upstream pstack (poteto's official cursor/plugins).
  if (p) {
    const wantPstack = await p.confirm({
      message: "Install poteto's official pstack playbooks from cursor/plugins (unified into /orchestrate)?",
      initialValue: false,
    });
    if (!p.isCancel(wantPstack) && wantPstack) {
      const { pstackCommand } = await import("./pstack-commands.ts");
      await pstackCommand(["install", "--yes"]);
    }
  }

  audit("heijunka", "init", {}, { roles: options.roles, project: options.project?.key ?? null });
  p?.outro("Ready. Next: run `doctor --probe`, `pstack install --yes` (optional), or `chat`.");
  if (!p) out("\nReady. Next: run `doctor --probe`, `pstack install --yes` (optional), or `chat`.");
  return 0;
}
