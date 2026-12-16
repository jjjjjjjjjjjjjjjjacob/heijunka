// Filesystem layout. Every path resolves from env first so tests and alternate installs
// never touch the real ~/.config/heijunka or ~/.local/state/heijunka.
//
// HEIJUNKA_HOME sets both roots at once (<HEIJUNKA_HOME>/config, <HEIJUNKA_HOME>/state).
// HEIJUNKA_CONFIG_HOME and HEIJUNKA_STATE_HOME override each root on its own.

import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

type Env = Record<string, string | undefined>;

export function configHome(env: Env = process.env): string {
  if (env.HEIJUNKA_CONFIG_HOME) return resolve(env.HEIJUNKA_CONFIG_HOME);
  if (env.HEIJUNKA_HOME) return join(resolve(env.HEIJUNKA_HOME), "config");
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "heijunka");
}

export function stateHome(env: Env = process.env): string {
  if (env.HEIJUNKA_STATE_HOME) return resolve(env.HEIJUNKA_STATE_HOME);
  if (env.HEIJUNKA_HOME) return join(resolve(env.HEIJUNKA_HOME), "state");
  return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "heijunka");
}

/**
 * Default task worktree root. For isolated hubs (HEIJUNKA_HOME, HEIJUNKA_STATE_HOME, XDG_STATE_HOME)
 * keep worktrees inside that hub's state dir. For the default hub, use the same non-dot roots as
 * `run-trees` (`~/Library/Caches/heijunka/worktrees` on macOS, `/var/tmp/heijunka-<uid>/worktrees`
 * on Linux) so linters like Biome (`!**\/.local/**`) never skip files inside task worktrees.
 */
export function defaultWorktreeRoot(env: Env = process.env, home = homedir(), platform: NodeJS.Platform = process.platform): string {
  const state = stateHome(env);
  if (resolve(state) !== resolve(stateHome({}))) return join(state, "worktrees");
  if (platform === "darwin") return join(home, "Library", "Caches", "heijunka", "worktrees");
  if (platform === "linux") return join("/var/tmp", `heijunka-${process.getuid?.() ?? 0}`, "worktrees");
  return join(home, "heijunka-worktrees");
}

export function paths(env: Env = process.env) {
  const config = configHome(env);
  const state = stateHome(env);
  return {
    config,
    state,
    fleet: join(config, "fleet.yaml"),
    policy: join(config, "policy.yaml"),
    local: join(config, "local.yaml"),
    roles: join(config, "roles"),
    roleMemory: (role: string) => join(config, "memory", "roles", role),
    roleProjectMemory: (projectKey: string, role: string) =>
      join(config, "memory", "projects", projectKey, "roles", role),
    db: join(state, "hub.db"),
    audit: join(state, "audit"),
    runs: join(state, "runs"),
    run: (runId: string) => join(state, "runs", runId),
    worktrees: defaultWorktreeRoot(env),
  };
}

export type Project = {
  key: string;
  slug: string;
  root: string;
  /** <root>/.agents/heijunka */
  dir: string;
};

/**
 * Resolve the project for a directory: `root` is the active git toplevel (so branch-local
 * `.agents/heijunka` edits apply), while `key` and `slug` are derived from the repository's
 * common git root (`--git-common-dir`) so linked worktrees share one project identity and
 * memory namespace with the primary checkout.
 */
export function resolveProject(cwd: string = process.cwd()): Project {
  const top = gitToplevel(cwd);
  const root = canonical(top ?? cwd);
  const identityRoot = canonical((top ? gitCommonRoot(cwd) : null) ?? root);
  const slug = slugify(basename(identityRoot)) || "root";
  const hash = createHash("sha256").update(identityRoot).digest("hex").slice(0, 8);
  return { key: `${slug}-${hash}`, slug, root, dir: join(root, ".agents", "heijunka") };
}

function gitToplevel(cwd: string): string | null {
  if (!existsSync(cwd)) return null;
  const result = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd, stdout: "pipe", stderr: "ignore" });
  if (result.exitCode !== 0) return null;
  const out = result.stdout.toString().trim();
  return out || null;
}

function gitCommonRoot(cwd: string): string | null {
  if (!existsSync(cwd)) return null;
  const result = Bun.spawnSync(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, stdout: "pipe", stderr: "ignore" });
  if (result.exitCode !== 0) return null;
  const commonDir = result.stdout.toString().trim();
  if (!commonDir) return null;
  return basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
