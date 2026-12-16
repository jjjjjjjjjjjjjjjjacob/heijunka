// launchd user agents for `heijunka watch --install` and `heijunka schedule`. Plists live in
// ~/Library/LaunchAgents (HEIJUNKA_LAUNCH_AGENTS_DIR overrides it in tests); labels start with
// ai.heijunka. so heijunka never touches another agent. HEIJUNKA_NO_LAUNCHCTL skips load and unload.

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { run } from "../adapters/exec.ts";

type Env = Record<string, string | undefined>;

export type CalendarInterval = Partial<Record<"Minute" | "Hour" | "Day" | "Month" | "Weekday", number>>;

export type AgentSpec = {
  label: string;
  program: string[];
  workingDirectory?: string;
  env?: Record<string, string>;
  keepAlive?: boolean;
  /** Keep the job's child processes alive after the job exits (a short job that starts detached runs). */
  abandonProcessGroup?: boolean;
  calendar?: CalendarInterval[];
  stdout?: string;
  stderr?: string;
};

export function agentsDir(env: Env = process.env): string {
  return env.HEIJUNKA_LAUNCH_AGENTS_DIR || join(homedir(), "Library", "LaunchAgents");
}

export function plistPath(label: string, env: Env = process.env): string {
  if (!label.startsWith("ai.heijunka.")) throw new Error(`heijunka manages only ai.heijunka.* agents, not ${label}`);
  return join(agentsDir(env), `${label}.plist`);
}

function xml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function renderPlist(spec: AgentSpec): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key><string>${xml(spec.label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...spec.program.map((a) => `    <string>${xml(a)}</string>`),
    "  </array>",
  ];
  if (spec.workingDirectory) lines.push(`  <key>WorkingDirectory</key><string>${xml(spec.workingDirectory)}</string>`);
  if (spec.env && Object.keys(spec.env).length) {
    lines.push("  <key>EnvironmentVariables</key>", "  <dict>");
    for (const [k, v] of Object.entries(spec.env)) lines.push(`    <key>${xml(k)}</key><string>${xml(v)}</string>`);
    lines.push("  </dict>");
  }
  if (spec.keepAlive) lines.push("  <key>KeepAlive</key><true/>", "  <key>RunAtLoad</key><true/>");
  if (spec.abandonProcessGroup) lines.push("  <key>AbandonProcessGroup</key><true/>");
  if (spec.calendar?.length) {
    lines.push("  <key>StartCalendarInterval</key>", "  <array>");
    for (const c of spec.calendar) {
      lines.push("    <dict>");
      for (const [k, v] of Object.entries(c)) lines.push(`      <key>${k}</key><integer>${v}</integer>`);
      lines.push("    </dict>");
    }
    lines.push("  </array>");
  }
  if (spec.stdout) lines.push(`  <key>StandardOutPath</key><string>${xml(spec.stdout)}</string>`);
  if (spec.stderr) lines.push(`  <key>StandardErrorPath</key><string>${xml(spec.stderr)}</string>`);
  lines.push("</dict>", "</plist>", "");
  return lines.join("\n");
}

function domain(): string {
  return `gui/${userInfo().uid}`;
}

/**
 * bootout returns before launchd has removed the job. A bootstrap in that window fails with
 * "5: Input/output error", so wait until `launchctl print` no longer finds the job (at most 10 s).
 */
async function waitUnloaded(label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const r = await run(["launchctl", "print", `${domain()}/${label}`], { timeoutMs: 5_000 });
    if (r.code !== 0) return;
    await Bun.sleep(100);
  }
}

export async function installAgent(spec: AgentSpec, env: Env = process.env): Promise<string> {
  const file = plistPath(spec.label, env);
  mkdirSync(agentsDir(env), { recursive: true });
  if (existsSync(file) && !env.HEIJUNKA_NO_LAUNCHCTL) {
    await run(["launchctl", "bootout", `${domain()}/${spec.label}`], { timeoutMs: 15_000 });
    await waitUnloaded(spec.label);
  }
  writeFileSync(file, renderPlist(spec));
  if (!env.HEIJUNKA_NO_LAUNCHCTL) {
    const r = await run(["launchctl", "bootstrap", domain(), file], { timeoutMs: 15_000 });
    if (r.code !== 0) throw new Error(`launchctl bootstrap failed: ${(r.stderr || r.stdout).trim()}`);
  }
  return file;
}

export async function removeAgent(label: string, env: Env = process.env): Promise<boolean> {
  const file = plistPath(label, env);
  if (!env.HEIJUNKA_NO_LAUNCHCTL) await run(["launchctl", "bootout", `${domain()}/${label}`], { timeoutMs: 15_000 });
  if (!existsSync(file)) return false;
  rmSync(file);
  return true;
}

/** The env a launchd job needs to find heijunka, the harnesses and the same heijunka home. */
export function jobEnv(env: Env = process.env): Record<string, string> {
  const out: Record<string, string> = { PATH: env.PATH ?? "/usr/bin:/bin", HOME: env.HOME ?? homedir() };
  for (const key of ["HEIJUNKA_HOME", "HEIJUNKA_CONFIG_HOME", "HEIJUNKA_STATE_HOME", "HEIJUNKA_BIN", "HEIJUNKA_NOTIFY_LOG"]) if (env[key]) out[key] = env[key]!;
  return out;
}

/** Start a loaded agent now. launchd starts it, so the job is its own responsible process. */
export async function kickstartAgent(label: string, env: Env = process.env): Promise<boolean> {
  plistPath(label, env);
  if (env.HEIJUNKA_NO_LAUNCHCTL) return false;
  const r = await run(["launchctl", "kickstart", `${domain()}/${label}`], { timeoutMs: 15_000 });
  return r.code === 0;
}
