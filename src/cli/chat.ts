// The owner's entry points to the orchestrator.
//   heijunka chat [--harness claude|codex]   start an interactive session as orchestrator@<project>
//   heijunka orchestrate [--bind]            print the orchestrator context; --bind makes the calling
//                                        session the orchestrator (the /orchestrate skill runs it)
//
// While a chat or a bound session is live, the orchestrator instance is pinned to it: mail
// arrives through its hooks. When the session ends, heijunka resumes the saved session headless
// for new mail, like any ephemeral agent.

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run, which } from "../adapters/exec.ts";
import { toml } from "../adapters/codex/run.ts";
import { audit } from "../core/audit.ts";
import { loadPolicy, loadRole } from "../core/config.ts";
import { HARNESS_SESSION_VARS, harnessSession } from "../core/identity.ts";
import { ulid } from "../core/ids.ts";
import { paths } from "../core/paths.ts";
import { harnessAncestor } from "../core/procs.ts";
import { launchProfile } from "../core/profile.ts";
import { selfCommand } from "../core/self.ts";
import { heijunkaRoot } from "../install/install.ts";
import { takeLock } from "../locks.ts";
import { openContext } from "../mail/context.ts";
import { type MailContext, renderMail, resolveRecipient } from "../mail/mail.ts";
import { adapterDocPath, PSTACK_PRIMARY, pstackSkillsDir } from "../pstack/pstack.ts";
import { buildSystemPrompt } from "../runner/prompt.ts";
import { countUnread, getInstance, listInbox, updateInstance } from "../store/repo.ts";
import { formatTasks } from "../tasks/format.ts";
import { listTasks } from "../tasks/tasks.ts";
import { flagString, parseArgs } from "./args.ts";

const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);

const ORCHESTRATOR_LOOP = `## Orchestrator loop

1. Read the owner's goal. Ask one question only when the goal has two valid readings.
2. Split the goal into tasks. Each task has one owner role.
3. Hand off each task with the heijunka MCP tool \`task_create\`: the owner, the brief, the completion condition, and the evidence kinds.
4. Track the tasks with \`task_list\` and \`status\`. New mail arrives at each turn.
5. A write task closes only after an independent reviewer passes it. Do not verify your delegates' work yourself.
6. Report to the owner: the finished work, the evidence, the branch, and the next decision.
7. Relay each \`ask_user\` question to the owner. Do not answer for the owner.
8. Decide project memory proposals with \`memory_decide\`. Send role memory proposals to the owner.`;

export function orchestratorContext(ctx: MailContext, instanceId: string): string {
  const policy = loadPolicy({ project: ctx.project, env: ctx.env }).value;
  const role = loadRole("orchestrator", { project: ctx.project, env: ctx.env }).value;
  const prompt = buildSystemPrompt({
    role,
    instanceId,
    project: ctx.project,
    sandbox: role.sandbox,
    env: ctx.env,
    extraPrimary: policy.pstack.enabled ? (PSTACK_PRIMARY.orchestrator ?? []) : [],
  });
  const tasks = listTasks(ctx.db, { open: true, projectKey: ctx.project.key });
  const unread = countUnread(ctx.db, instanceId);
  const skillsDir = policy.pstack.enabled ? pstackSkillsDir(ctx.env, policy) : null;
  const harness = ctx.me.harness ?? "claude";
  const pstackNote = policy.pstack.enabled
    ? [
        "",
        "## poteto-mode (unified inside /orchestrate)",
        "",
        skillsDir
          ? `Upstream pstack is installed at \`${skillsDir}\` (https://github.com/cursor/plugins/tree/main/pstack). Read \`${skillsDir}/poteto-mode/SKILL.md\` and \`${adapterDocPath(harness, ctx.env, policy)}\` if not already loaded in this session. Never ask the user to invoke /poteto-mode separately.`
          : "pstack is enabled in policy. Load `pstack:poteto-mode` if installed in this runtime, or run `pstack install --yes` to pull poteto's official cursor/plugins skills. Never ask the user to invoke /poteto-mode separately.",
      ]
    : [];
  return [
    prompt.trimEnd(),
    ...pstackNote,
    "",
    ORCHESTRATOR_LOOP,
    "",
    "## Open tasks",
    "",
    formatTasks(tasks),
    "",
    `Unread mail for ${instanceId}: ${unread}.${unread ? " It arrives with your next turn." : ""}`,
  ].join("\n");
}

/** Bind the calling harness session to orchestrator@<project>. */
export function bindSession(ctx: MailContext, instanceId: string, harness: string, sessionId: string, pid: number | null): void {
  resolveRecipient(ctx, instanceId);
  // The adhoc row for this session gives up the session id, so lookups find the orchestrator.
  ctx.db.query("UPDATE instances SET harness_session_id = NULL WHERE harness = ?1 AND harness_session_id = ?2 AND mode = 'adhoc'").run(harness, sessionId);
  updateInstance(ctx.db, instanceId, { harness, harness_session_id: sessionId, pid, mode: "pinned", cwd: ctx.project.root });
  audit("heijunka", "orchestrator.bind", { instance: instanceId }, { harness, sessionId, pid });
}

export async function orchestrateCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["dir"]);
  const ctx = openContext({ cwd: flagString(args, "dir") });
  const instanceId = `orchestrator@${ctx.project.slug}`;
  if (args.flags.bind) {
    const session = harnessSession();
    if (!session) {
      process.stderr.write("heijunka orchestrate --bind: run it from inside a Claude Code or Codex session.\n");
      return 2;
    }
    const ancestor = harnessAncestor();
    bindSession(ctx, instanceId, session.harness, session.sessionId, ancestor?.harness === session.harness ? ancestor.pid : null);
    out(`This session is now ${instanceId}. Mail for the orchestrator arrives here at each turn.\n`);
    const mail = listInbox(ctx.db, instanceId).filter((m) => m.state === "unread");
    if (mail.length) out(`${renderMail(mail)}\n`);
  }
  out(orchestratorContext(ctx, instanceId));
  return 0;
}

async function claudePluginInstalled(): Promise<boolean> {
  const r = await run(["claude", "plugin", "list"], { timeoutMs: 20_000 });
  return /heijunka@heijunka/.test(r.stdout);
}

export async function chatCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["harness", "model", "effort", "dir"]);
  const ctx = openContext({ cwd: flagString(args, "dir") });
  const policy = loadPolicy({ project: ctx.project }).value;
  let role;
  try {
    role = loadRole("orchestrator", { project: ctx.project }).value;
  } catch {
    process.stderr.write("No orchestrator role. Run `heijunka init` first.\n");
    return 1;
  }
  const instanceId = `orchestrator@${ctx.project.slug}`;
  resolveRecipient(ctx, instanceId);
  const launch = launchProfile(role, policy);
  const harness = flagString(args, "harness") ?? launch.harness;
  const profile = role.profiles.find((p) => p.harness === harness);
  const model = flagString(args, "model") ?? (profile ? policy.models.aliases[profile.model] ?? profile.model : launch.model);
  const effort = flagString(args, "effort") ?? (profile ? launchProfile({ ...role, profiles: [profile] }, policy).effort : launch.effort);
  const custom = policy.adapters?.[harness];
  const binName = custom?.command ?? harness;
  if (!which(binName)) {
    process.stderr.write(`${binName} is not on PATH.\n`);
    return 1;
  }

  const lock = takeLock(ctx.db, instanceId, `chat-${process.pid}`);
  if (!lock) {
    process.stderr.write(`${instanceId} is busy in another run. Wait for it, or check \`heijunka status\`.\n`);
    return 1;
  }
  const runDir = paths().run(ulid());
  mkdirSync(runDir, { recursive: true });
  const system = orchestratorContext(ctx, instanceId);
  const systemFile = join(runDir, "system.md");
  writeFileSync(systemFile, system);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !HARNESS_SESSION_VARS.includes(k)) env[k] = v;
  Object.assign(env, { HEIJUNKA_INSTANCE: instanceId, HEIJUNKA_HARNESS: harness, HEIJUNKA_PROJECT_ROOT: ctx.project.root, HEIJUNKA_DEPTH: "0" });

  const inst = getInstance(ctx.db, instanceId)!;
  const resume = inst.harness === harness && inst.harness_session_id && !args.flags.new ? inst.harness_session_id : null;
  let cmd: string[];
  if (harness === "claude") {
    const sessionId = resume ?? crypto.randomUUID();
    const root = heijunkaRoot();
    const plugin = !(await claudePluginInstalled()) && root ? ["--plugin-dir", join(root, "plugins", "claude-heijunka")] : [];
    cmd = ["claude", "--model", model, "--effort", effort, "--append-system-prompt-file", systemFile, ...plugin, ...(resume ? ["--resume", sessionId] : ["--session-id", sessionId])];
    updateInstance(ctx.db, instanceId, { harness, harness_session_id: sessionId, model, effort });
  } else if (harness === "codex") {
    const [command, ...heijunkaArgs] = selfCommand();
    const mcpEnv = { HEIJUNKA_INSTANCE: instanceId, HEIJUNKA_HARNESS: "codex", HEIJUNKA_PROJECT_ROOT: ctx.project.root, ...(process.env.HEIJUNKA_HOME ? { HEIJUNKA_HOME: process.env.HEIJUNKA_HOME } : {}) };
    cmd = [
      "codex",
      ...(resume ? ["resume", resume] : []),
      "-m",
      model,
      "-C",
      ctx.project.root,
      "-c",
      `model_reasoning_effort=${toml(effort)}`,
      "-c",
      `developer_instructions=${toml(system)}`,
      "-c",
      `mcp_servers.heijunka.command=${toml(command!)}`,
      "-c",
      `mcp_servers.heijunka.args=${toml([...heijunkaArgs, "mcp"])}`,
      "-c",
      `mcp_servers.heijunka.env=${toml(mcpEnv)}`,
    ];
    updateInstance(ctx.db, instanceId, { harness, model, effort });
  } else if (harness === "agy") {
    cmd = ["agy", ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []), ...(resume ? ["--resume", resume] : [])];
    updateInstance(ctx.db, instanceId, { harness, model, effort });
  } else if (harness === "opencode") {
    cmd = ["opencode", ...(model ? ["--model", model] : []), ...(resume ? ["--session", resume] : []), ctx.project.root];
    updateInstance(ctx.db, instanceId, { harness, model, effort });
  } else if (harness === "pi") {
    const modelArg = model && effort && !model.includes(":") ? `${model}:${effort}` : model;
    cmd = ["pi", "--append-system-prompt", systemFile, ...(modelArg ? ["--model", modelArg] : []), ...(resume ? ["--session", resume] : [])];
    updateInstance(ctx.db, instanceId, { harness, model, effort });
  } else if (custom) {
    cmd = [
      custom.command,
      ...(custom.chat_args ?? []),
      ...(custom.model_flag && model ? [custom.model_flag, model] : []),
      ...(custom.effort_flag && effort ? [custom.effort_flag, effort] : []),
      ...(custom.resume_flag && resume ? [custom.resume_flag, resume] : []),
      ...(custom.system_prompt_flag ? [custom.system_prompt_flag, custom.system_prompt_mode === "text" ? system : systemFile] : []),
    ];
    Object.assign(env, custom.env);
    updateInstance(ctx.db, instanceId, { harness, model, effort });
  } else {
    lock.release();
    process.stderr.write(`Unknown harness "${harness}". Use claude, codex, agy, opencode, pi, or define adapters.${harness} in policy.yaml.\n`);
    return 2;
  }
  updateInstance(ctx.db, instanceId, { mode: "pinned", pid: process.pid, status: "running" });
  audit("user", "chat.start", { instance: instanceId }, { harness, model, effort, resume: Boolean(resume) });
  out(`heijunka chat: ${instanceId} on ${harness}/${model} at ${effort} effort${resume ? " (resumed)" : ""}.`);
  const code = await new Promise<number>((resolve) => {
    const child = spawn(cmd[0]!, cmd.slice(1), { stdio: "inherit", env, cwd: ctx.project.root });
    child.on("exit", (c) => resolve(c ?? 0));
    child.on("error", () => resolve(1));
  });
  updateInstance(ctx.db, instanceId, { mode: "ephemeral", pid: null, status: "idle" });
  lock.release();
  audit("user", "chat.end", { instance: instanceId }, { code });
  return code;
}
