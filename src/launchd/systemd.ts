// Linux systemd --user service management for `heijunka watch --install` / `--uninstall`.
// Unit files live in ~/.config/systemd/user (HEIJUNKA_SYSTEMD_USER_DIR overrides in tests).
// HEIJUNKA_NO_SYSTEMCTL skips systemctl calls in tests.

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { run, which } from "../adapters/exec.ts";
import type { AgentSpec } from "./launchd.ts";

type Env = Record<string, string | undefined>;

export function systemdUserDir(env: Env = process.env): string {
  if (env.HEIJUNKA_SYSTEMD_USER_DIR) return env.HEIJUNKA_SYSTEMD_USER_DIR;
  const cfg = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(cfg, "systemd", "user");
}

/** Map an ai.heijunka.* label (e.g. `ai.heijunka.watch`) to a systemd unit filename (`heijunka-watch.service`). */
export function unitName(label: string): string {
  if (!label.startsWith("ai.heijunka.")) throw new Error(`heijunka manages only ai.heijunka.* units, not ${label}`);
  const suffix = label.slice("ai.heijunka.".length).replace(/[^a-zA-Z0-9_.-]+/g, "-");
  return `heijunka-${suffix}.service`;
}

export function unitPath(label: string, env: Env = process.env): string {
  return join(systemdUserDir(env), unitName(label));
}

function systemdQuote(arg: string): string {
  if (!/[\s"'\\]/.test(arg)) return arg;
  return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function renderSystemdUnit(spec: AgentSpec): string {
  const lines = [
    "[Unit]",
    `Description=heijunka agent (${spec.label})`,
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${spec.program.map(systemdQuote).join(" ")}`,
  ];
  if (spec.workingDirectory) lines.push(`WorkingDirectory=${spec.workingDirectory}`);
  if (spec.env) {
    for (const [k, v] of Object.entries(spec.env)) {
      lines.push(`Environment=${systemdQuote(`${k}=${v}`)}`);
    }
  }
  if (spec.keepAlive) {
    lines.push("Restart=always", "RestartSec=5");
  }
  if (spec.stdout) lines.push(`StandardOutput=append:${spec.stdout}`);
  if (spec.stderr) lines.push(`StandardError=append:${spec.stderr}`);
  lines.push("", "[Install]", "WantedBy=default.target", "");
  return lines.join("\n");
}

export async function installSystemdService(spec: AgentSpec, env: Env = process.env): Promise<string> {
  const dir = systemdUserDir(env);
  const file = unitPath(spec.label, env);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, renderSystemdUnit(spec));
  if (!env.HEIJUNKA_NO_SYSTEMCTL) {
    const unit = unitName(spec.label);
    const reload = await run(["systemctl", "--user", "daemon-reload"], { timeoutMs: 15_000, env });
    if (reload.code !== 0) throw new Error(`systemctl --user daemon-reload failed: ${(reload.stderr || reload.stdout).trim()}`);
    const enable = await run(["systemctl", "--user", "enable", "--now", unit], { timeoutMs: 15_000, env });
    if (enable.code !== 0) throw new Error(`systemctl --user enable --now ${unit} failed: ${(enable.stderr || enable.stdout).trim()}`);
  }
  return file;
}

export async function removeSystemdService(label: string, env: Env = process.env): Promise<boolean> {
  const file = unitPath(label, env);
  const unit = unitName(label);
  if (!env.HEIJUNKA_NO_SYSTEMCTL) {
    await run(["systemctl", "--user", "disable", "--now", unit], { timeoutMs: 15_000, env });
  }
  if (!existsSync(file)) return false;
  rmSync(file);
  if (!env.HEIJUNKA_NO_SYSTEMCTL) {
    await run(["systemctl", "--user", "daemon-reload"], { timeoutMs: 15_000, env });
  }
  return true;
}

export type LingerStatus = "yes" | "no" | "unknown";

function currentUser(env: Env): string {
  const fromEnv = env.USER?.trim();
  if (fromEnv) return fromEnv;
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

/** Check systemd-logind linger status via `loginctl show-user <user> -p Linger`. */
export async function checkLinuxLinger(env: Env = process.env, user = currentUser(env)): Promise<LingerStatus> {
  const loginctl = which("loginctl", env);
  if (!loginctl || !user) return "unknown";
  const r = await run([loginctl, "show-user", user, "-p", "Linger"], { timeoutMs: 5_000, env });
  if (r.code !== 0) return "unknown";
  const text = r.stdout.trim();
  if (/(?:^|\n)Linger=yes(?:\n|$)/.test(text)) return "yes";
  if (/(?:^|\n)Linger=no(?:\n|$)/.test(text)) return "no";
  return "unknown";
}

export type LingerEnsureResult = {
  status: "already-enabled" | "enabled" | "unavailable" | "failed";
  warning?: string;
};

/**
 * Ensure systemd user lingering is enabled so `systemd --user` services survive SSH logout.
 * Checks `loginctl show-user <user> -p Linger` and attempts `loginctl enable-linger <user>`.
 */
export async function ensureLinuxLinger(env: Env = process.env, user = currentUser(env)): Promise<LingerEnsureResult> {
  const loginctl = which("loginctl", env);
  if (!loginctl || !user) return { status: "unavailable" };
  const current = await checkLinuxLinger(env, user);
  if (current === "yes") return { status: "already-enabled" };
  const enable = await run([loginctl, "enable-linger", user], { timeoutMs: 10_000, env });
  if (enable.code === 0) return { status: "enabled" };
  const detail = (enable.stderr || enable.stdout).trim();
  return {
    status: "failed",
    warning: `systemd user linger is disabled for ${user} and \`loginctl enable-linger ${user}\` failed${detail ? ` (${detail})` : ""}. Your watch service will stop after SSH logout; run \`sudo loginctl enable-linger ${user}\` to keep it running.`,
  };
}
