// Pinned agents: the long-lived half of the hybrid lifecycle. Each adapter picks its mechanism.
//
//   Claude  a background session (`claude --bg`). Mail to a busy session arrives through its
//           Stop hook. Mail to an idle one stops the session and resumes it under the same id
//           with the mail as the prompt (resuming a live idle session would start a copy).
//   Codex   an interactive `codex resume <thread>` in a tmux session named heijunka-<instance>.
//           Mail goes in with `codex queue --thread` (verified against a live TUI, 2026-10-12).
//
// pin_handle records the mechanism: "claude-bg:<id>" or "tmux:<session>". heijunka only stops or
// kills what it created.

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeMcpConfig, claudePermissionArgs, claudeRunSettings } from "../adapters/claude/run.ts";
import { toml } from "../adapters/codex/run.ts";
import { run, which } from "../adapters/exec.ts";
import type { Sandbox } from "../adapters/types.ts";
import { audit } from "../core/audit.ts";
import { loadRole } from "../core/config.ts";
import { HARNESS_SESSION_VARS } from "../core/identity.ts";
import { ulid } from "../core/ids.ts";
import { paths, type Project } from "../core/paths.ts";
import { selfCommand } from "../core/self.ts";
import { renderMail } from "../mail/render.ts";
import { buildSystemPrompt } from "../runner/prompt.ts";
import type { Db } from "../store/db.ts";
import { claimUnread, type InstanceRow, markDelivery, updateInstance } from "../store/repo.ts";

type Env = Record<string, string | undefined>;

export class PinError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PinError";
  }
}

const IDLE_PROMPT = (id: string) =>
  `You are ${id}, a pinned heijunka agent. Mail reaches you through heijunka. You have no mail now. Reply with one word: ready. Then stop.`;

export function tmuxName(instanceId: string): string {
  return `heijunka-${instanceId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

/** Set by the owner for a session (sub-plan 17): the program a new task joins, and this hub's label. Same as the runner. */
const PROGRAM_VARS = ["HEIJUNKA_PROGRAM", "HEIJUNKA_WORKSTREAM", "HEIJUNKA_HOST_LABEL"];

function childEnv(inst: InstanceRow, project: Project, env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || HARNESS_SESSION_VARS.includes(k)) continue;
    if (k.startsWith("HEIJUNKA_") && !["HEIJUNKA_HOME", "HEIJUNKA_CONFIG_HOME", "HEIJUNKA_STATE_HOME", "HEIJUNKA_BIN", "HEIJUNKA_NOTIFY_LOG", "HEIJUNKA_NO_NOTIFY", ...PROGRAM_VARS].includes(k)) continue;
    out[k] = v;
  }
  return { ...out, HEIJUNKA_INSTANCE: inst.id, HEIJUNKA_HARNESS: inst.harness, HEIJUNKA_PROJECT_ROOT: project.root, HEIJUNKA_DEPTH: "1" };
}

function mcpEnv(env: Record<string, string>): Record<string, string> {
  const keep = ["HEIJUNKA_INSTANCE", "HEIJUNKA_HARNESS", "HEIJUNKA_PROJECT_ROOT", "HEIJUNKA_DEPTH", "HEIJUNKA_HOME", "HEIJUNKA_CONFIG_HOME", "HEIJUNKA_STATE_HOME", "HEIJUNKA_BIN", "HEIJUNKA_NOTIFY_LOG", "HEIJUNKA_NO_NOTIFY", ...PROGRAM_VARS, "PATH", "HOME"];
  return Object.fromEntries(Object.entries(env).filter(([k]) => keep.includes(k)));
}

type ClaudeAgent = { id: string; sessionId: string; pid?: number; status?: string; state?: string; cwd?: string };

export async function claudeAgents(): Promise<ClaudeAgent[]> {
  const r = await run(["claude", "agents", "--json", "--all"], { timeoutMs: 30_000 });
  try {
    return JSON.parse(r.stdout) as ClaudeAgent[];
  } catch {
    return [];
  }
}

function claudeFiles(inst: InstanceRow, project: Project, env: Env, runDir: string) {
  const role = loadRole(inst.role, { project, env }).value;
  const system = join(runDir, "system.md");
  const mcp = join(runDir, "mcp.json");
  const settings = join(runDir, "settings.json");
  const cEnv = childEnv(inst, project, env);
  writeFileSync(system, buildSystemPrompt({ role, instanceId: inst.id, project, sandbox: role.sandbox, env }));
  writeFileSync(mcp, claudeMcpConfig({ heijunkaCommand: selfCommand(), mcpEnv: mcpEnv(cEnv) }));
  writeFileSync(settings, claudeRunSettings(selfCommand()));
  return { role, system, mcp, settings, env: cEnv };
}

/** Start or resume the pinned Claude background session with a prompt. Returns its bg id. */
async function claudeBg(db: Db, inst: InstanceRow, project: Project, env: Env, prompt: string): Promise<string> {
  const runDir = paths(env).run(ulid());
  mkdirSync(runDir, { recursive: true });
  const f = claudeFiles(inst, project, env, runDir);
  // Variadic flags use the `=` form, so the trailing prompt is not swallowed.
  const perm = claudePermissionArgs(f.role.sandbox as Sandbox, f.role.skills.deny);
  const permArgs: string[] = [];
  for (let i = 0; i < perm.length; i++) {
    if (perm[i] === "--disallowedTools") {
      const list: string[] = [];
      while (i + 1 < perm.length && !perm[i + 1]!.startsWith("--")) list.push(perm[++i]!);
      permArgs.push(`--disallowedTools=${list.join(",")}`);
    } else permArgs.push(perm[i]!);
  }
  const args = [
    "--bg",
    ...(inst.harness_session_id ? ["--resume", inst.harness_session_id] : []),
    "--model",
    inst.model ?? "claude-opus-5-5",
    "--effort",
    inst.effort ?? "high",
    "--append-system-prompt-file",
    f.system,
    "--mcp-config",
    f.mcp,
    "--settings",
    f.settings,
    "--allowedTools=mcp__heijunka",
    ...permArgs,
    "--",
    prompt,
  ];
  writeFileSync(join(runDir, "command.json"), JSON.stringify(["claude", ...args]));
  const r = await run(["claude", ...args], { cwd: inst.cwd ?? project.root, env: f.env, replaceEnv: true, timeoutMs: 60_000 });
  const text = r.stdout + r.stderr;
  if (/Workspace not trusted/i.test(text)) throw new PinError(`Claude does not trust ${inst.cwd ?? project.root}. Run \`claude\` there once and accept the trust prompt.`);
  const id = /backgrounded · (\w+)/.exec(text)?.[1];
  if (!id) throw new PinError(`claude --bg failed: ${text.trim().slice(0, 300)}`);
  const agent = (await claudeAgents()).find((a) => a.id === id);
  updateInstance(db, inst.id, {
    harness_session_id: agent?.sessionId ?? inst.harness_session_id,
    pid: agent?.pid ?? null,
    pin_handle: `claude-bg:${id}`,
    mode: "pinned",
  });
  return id;
}

async function ensureCodexThread(db: Db, inst: InstanceRow, project: Project, env: Env): Promise<string> {
  if (inst.harness_session_id) return inst.harness_session_id;
  // A pinned TUI resumes a thread. Make one with a short headless run.
  const r = await run(
    ["codex", "exec", "--json", "--skip-git-repo-check", "-C", inst.cwd ?? project.root, "-m", inst.model ?? "gpt-6-astra", "-c", 'model_reasoning_effort="low"', IDLE_PROMPT(inst.id)],
    { env: childEnv(inst, project, env), replaceEnv: true, timeoutMs: 180_000 },
  );
  const thread = /"type":"thread\.started","thread_id":"([^"]+)"/.exec(r.stdout)?.[1];
  if (!thread) throw new PinError(`codex exec did not start a thread: ${(r.stderr || r.stdout).trim().slice(-300)}`);
  updateInstance(db, inst.id, { harness_session_id: thread });
  return thread;
}

export async function pinInstance(db: Db, inst: InstanceRow, project: Project, env: Env = process.env): Promise<string> {
  if (inst.mode === "adhoc") throw new PinError("Only heijunka roles can be pinned.");
  if (inst.pin_handle) return inst.pin_handle;
  if (inst.harness === "claude") {
    const mail = takeMail(db, inst);
    const id = await claudeBg(db, inst, project, env, mail ? mail : IDLE_PROMPT(inst.id));
    audit("heijunka", "pin.start", { instance: inst.id }, { handle: `claude-bg:${id}` });
    return `claude-bg:${id}`;
  }
  if (inst.harness === "codex") {
    if (!which("tmux")) throw new PinError("Pinning a Codex agent needs tmux.");
    const thread = await ensureCodexThread(db, inst, project, env);
    const role = loadRole(inst.role, { project, env }).value;
    const cEnv = childEnv(inst, project, env);
    const [command, ...heijunkaArgs] = selfCommand();
    const sandbox = role.sandbox === "read-only" ? "read-only" : role.sandbox === "yolo" ? "danger-full-access" : "workspace-write";
    const codexArgs = [
      "codex",
      "resume",
      thread,
      "-m",
      inst.model ?? "gpt-6-astra",
      "-c",
      `model_reasoning_effort=${toml(inst.effort ?? "high")}`,
      "-c",
      `sandbox_mode=${toml(sandbox)}`,
      "-c",
      "check_for_update_on_startup=false",
      "-c",
      `developer_instructions=${toml(buildSystemPrompt({ role, instanceId: inst.id, project, sandbox: role.sandbox, env }))}`,
      "-c",
      `mcp_servers.heijunka.command=${toml(command!)}`,
      "-c",
      `mcp_servers.heijunka.args=${toml([...heijunkaArgs, "mcp"])}`,
      "-c",
      `mcp_servers.heijunka.env=${toml(mcpEnv(cEnv))}`,
      "-c",
      'mcp_servers.heijunka.default_tools_approval_mode="approve"',
    ];
    const name = tmuxName(inst.id);
    const envFlags = Object.entries(cEnv)
      .filter(([k]) => k.startsWith("HEIJUNKA_"))
      .flatMap(([k, v]) => ["-e", `${k}=${v}`]);
    const r = spawnSync("tmux", ["new-session", "-d", "-s", name, "-x", "200", "-y", "50", "-c", inst.cwd ?? project.root, ...envFlags, ...codexArgs], {
      encoding: "utf8",
    });
    if (r.status !== 0) throw new PinError(`tmux failed: ${(r.stderr || r.stdout).trim()}`);
    updateInstance(db, inst.id, { pin_handle: `tmux:${name}`, mode: "pinned" });
    audit("heijunka", "pin.start", { instance: inst.id }, { handle: `tmux:${name}`, thread });
    const mail = takeMail(db, inst);
    if (mail) await run(["codex", "queue", "--thread", thread, "--message", mail], { timeoutMs: 30_000 });
    return `tmux:${name}`;
  }
  throw new PinError(`No pin mechanism for harness ${inst.harness}.`);
}

function takeMail(db: Db, inst: InstanceRow): string | null {
  const mail = claimUnread(db, inst.id, `pin:${inst.id}`);
  for (const m of mail) markDelivery(db, m.id, inst.id, "read");
  return mail.length ? renderMail(mail) : null;
}

/** Deliver unread mail to a pinned instance. A busy Claude session gets it through its Stop hook. */
export async function deliverPinned(db: Db, inst: InstanceRow, project: Project, env: Env = process.env): Promise<string> {
  const handle = inst.pin_handle ?? "";
  if (handle.startsWith("claude-bg:")) {
    const id = handle.slice("claude-bg:".length);
    const agent = (await claudeAgents()).find((a) => a.id === id);
    if (agent?.status === "busy") return "busy: the Stop hook delivers the mail";
    const mail = takeMail(db, inst);
    if (!mail) return "no mail";
    // An idle session process is still live: stop it, then resume under the same id.
    if (agent) await run(["claude", "stop", id], { timeoutMs: 30_000 });
    const next = await claudeBg(db, { ...inst, harness_session_id: agent?.sessionId ?? inst.harness_session_id }, project, env, mail);
    audit("heijunka", "pin.deliver", { instance: inst.id }, { handle: `claude-bg:${next}` });
    return `resumed claude-bg:${next}`;
  }
  if (handle.startsWith("tmux:")) {
    const name = handle.slice("tmux:".length);
    const alive = spawnSync("tmux", ["has-session", "-t", name]).status === 0;
    if (!alive) {
      updateInstance(db, inst.id, { pin_handle: null });
      await pinInstance(db, { ...inst, pin_handle: null }, project, env);
      return "re-pinned: the tmux session was gone";
    }
    const mail = takeMail(db, inst);
    if (!mail || !inst.harness_session_id) return "no mail";
    const r = await run(["codex", "queue", "--thread", inst.harness_session_id, "--message", mail], { timeoutMs: 30_000 });
    audit("heijunka", "pin.deliver", { instance: inst.id }, { handle, ok: r.code === 0 });
    return r.code === 0 ? "queued into the codex session" : `codex queue failed: ${r.stderr.trim()}`;
  }
  return "not pinned";
}

export async function unpinInstance(db: Db, inst: InstanceRow): Promise<string> {
  const handle = inst.pin_handle ?? "";
  if (handle.startsWith("claude-bg:")) await run(["claude", "stop", handle.slice("claude-bg:".length)], { timeoutMs: 30_000 });
  else if (handle.startsWith("tmux:heijunka-")) spawnSync("tmux", ["kill-session", "-t", handle.slice("tmux:".length)]);
  else if (handle) throw new PinError(`heijunka did not create ${handle}; it stops only its own sessions.`);
  updateInstance(db, inst.id, { pin_handle: null, mode: "ephemeral", pid: null, status: "idle" });
  audit("heijunka", "pin.stop", { instance: inst.id }, { handle });
  return handle || "not pinned";
}

export function attachCommandFor(inst: InstanceRow): string[] | null {
  const handle = inst.pin_handle ?? "";
  if (handle.startsWith("claude-bg:")) return ["claude", "attach", handle.slice("claude-bg:".length)];
  if (handle.startsWith("tmux:heijunka-")) return ["tmux", "attach", "-t", handle.slice("tmux:".length)];
  return null;
}
