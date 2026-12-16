// Small process helpers shared by adapters.

import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export type ExecResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** True when the process was stopped because it showed no activity for `idleTimeoutMs`. */
  idle?: boolean;
};

export async function run(
  cmd: string[],
  options: {
    cwd?: string;
    input?: string;
    /** The hard cap on the whole run. */
    timeoutMs?: number;
    /**
     * Stop the process only after this long with no activity. Output on stdout or stderr is
     * activity, and so is a newer time from `lastActivityMs`. A process that keeps working is
     * never stopped by this limit.
     */
    idleTimeoutMs?: number;
    /** Another sign of activity, as epoch ms, or null when unknown (for example a transcript's mtime). */
    lastActivityMs?: () => number | null;
    env?: Record<string, string | undefined>;
    /** Use `env` as the whole environment instead of merging it over process.env. */
    replaceEnv?: boolean;
  } = {},
): Promise<ExecResult> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(cmd, {
      cwd: options.cwd,
      env: options.env ? (options.replaceEnv ? options.env : { ...process.env, ...options.env }) : process.env,
      stdin: options.input !== undefined ? new Blob([options.input]) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    return { code: null, stdout: "", stderr: (error as Error).message, timedOut: false };
  }
  let timedOut = false;
  let idle = false;
  const timer = options.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        proc.kill();
      }, options.timeoutMs)
    : null;
  // Output on stdout or stderr counts as activity, as does whatever `lastActivityMs` reports.
  let lastOutput = Date.now();
  const read = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
    const decoder = new TextDecoder();
    let text = "";
    for await (const chunk of stream) {
      lastOutput = Date.now();
      text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
  };
  const idleLimit = options.idleTimeoutMs;
  const lastActivity = options.lastActivityMs;
  const idleCheck = idleLimit
    ? setInterval(
        () => {
          const last = Math.max(lastOutput, lastActivity?.() ?? 0);
          if (Date.now() - last <= idleLimit) return;
          timedOut = true;
          idle = true;
          proc.kill();
        },
        Math.max(50, Math.min(30_000, Math.floor(idleLimit / 4))),
      )
    : null;
  const [stdout, stderr, code] = await Promise.all([
    read(proc.stdout as ReadableStream<Uint8Array>),
    read(proc.stderr as ReadableStream<Uint8Array>),
    proc.exited,
  ]);
  if (timer) clearTimeout(timer);
  if (idleCheck) clearInterval(idleCheck);
  return { code, stdout, stderr, timedOut, ...(idle ? { idle } : {}) };
}

/** Compare two semver-ish strings (e.g. `v24.13.0` vs `v8.9.0`) numerically. */
export function compareSemver(a: string, b: string): number {
  const split = (v: string) => {
    const clean = v.replace(/^v/i, "");
    const dash = clean.indexOf("-");
    const core = (dash >= 0 ? clean.slice(0, dash) : clean).split(".").map((n) => Number.parseInt(n, 10) || 0);
    const pre = dash >= 0 ? clean.slice(dash + 1) : "";
    return { core, pre };
  };
  const pa = split(a);
  const pb = split(b);
  for (let i = 0; i < Math.max(pa.core.length, pb.core.length); i++) {
    const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre < pb.pre ? -1 : pa.pre > pb.pre ? 1 : 0;
}

/** Standard user and system bin dirs searched when PATH is minimal (e.g. non-interactive ssh or launchd). */
export function fallbackBinDirs(home = homedir(), extraPath: readonly string[] = []): string[] {
  const dirs = [
    join(home, ".local", "bin"),
    join(home, ".bun", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, "Library", "pnpm", "bin"),
  ];
  for (const raw of extraPath) {
    const entry = raw.trim();
    if (!entry) continue;
    dirs.push(entry === "~" ? home : entry.startsWith("~/") ? join(home, entry.slice(2)) : entry);
  }
  // nvm is appended at the end as a fallback only, sorted by numeric semver so v24 > v8.
  const nvmDir = join(home, ".nvm", "versions", "node");
  if (existsSync(nvmDir)) {
    try {
      const versions = readdirSync(nvmDir)
        .filter((v) => /^v?\d+\.\d+/.test(v) && existsSync(join(nvmDir, v, "bin")))
        .sort(compareSemver);
      const latest = versions.at(-1);
      if (latest) dirs.push(join(nvmDir, latest, "bin"));
    } catch {
      // Unreadable nvm directory: ignore.
    }
  }
  return dirs;
}

/**
 * Resolve an executable on PATH: searches `env?.PATH` first, then `process.env.PATH`, then standard
 * user bin directories (`~/.local/bin`, `~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, etc.).
 */
export function which(bin: string, env?: Record<string, string | undefined>, extraPath: readonly string[] = []): string | null {
  if (env?.PATH) {
    const inEnv = Bun.which(bin, { PATH: env.PATH });
    if (inEnv) return inEnv;
  }
  const inProcess = Bun.which(bin);
  if (inProcess) return inProcess;
  const home = env?.HOME || homedir();
  const fallback = fallbackBinDirs(home, extraPath).join(delimiter);
  return Bun.which(bin, { PATH: fallback });
}

/** Pull "1.2.3" out of a version banner. */
export function parseVersion(text: string): string | null {
  return /(\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?)/.exec(text)?.[1] ?? null;
}

/** True when the text mentions every flag, e.g. help output. */
export function hasFlags(help: string, flags: string[]): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const flag of flags) out[flag] = help.includes(flag);
  return out;
}
