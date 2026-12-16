// Where a task runs: in place, or in its own git worktree.
//
// Precedence:
//   1. the caller's explicit choice (--in-place or --worktree);
//   2. in place, when the caller itself was asked to work in place (HEIJUNKA_ISOLATION=in-place);
//   3. the owner role's default.
//
// A worktree gets a new branch from the caller's HEAD: heijunka/<task-short>. Heijunka never runs
// `git checkout` or `git switch` in a shared checkout.

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { run } from "../adapters/exec.ts";
import { audit } from "../core/audit.ts";

export type Isolation = "worktree" | "in-place";

export function resolveIsolation(input: { explicit?: Isolation | null; callerIsolation?: string | null; roleDefault: Isolation }): {
  isolation: Isolation;
  reason: string;
} {
  if (input.explicit) return { isolation: input.explicit, reason: "the caller chose it" };
  if (input.callerIsolation === "in-place") return { isolation: "in-place", reason: "the caller works in place" };
  return { isolation: input.roleDefault, reason: "the role default" };
}

export async function gitHead(dir: string, ref = "HEAD"): Promise<string | null> {
  const r = await run(["git", "-C", dir, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { timeoutMs: 10_000 });
  return r.code === 0 ? r.stdout.trim() : null;
}

export function taskShort(taskId: string): string {
  return taskId.slice(-8).toLowerCase();
}

export type Worktree = { path: string; branch: string; base: string };

export async function createWorktree(input: { repoRoot: string; worktreeRoot: string; projectSlug: string; taskId: string }): Promise<Worktree> {
  const base = await gitHead(input.repoRoot);
  if (!base) throw new Error(`Cannot make a worktree: ${input.repoRoot} has no commit yet.`);
  const short = taskShort(input.taskId);
  const branch = `heijunka/${short}`;
  const path = join(input.worktreeRoot, input.projectSlug, short);
  mkdirSync(join(input.worktreeRoot, input.projectSlug), { recursive: true });
  if (existsSync(path)) return { path, branch, base };
  const r = await run(["git", "-C", input.repoRoot, "worktree", "add", "-b", branch, path, base], { timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(`git worktree add failed: ${(r.stderr || r.stdout).trim()}`);
  audit("heijunka", "worktree.create", { task: input.taskId, path, branch }, { base });
  return { path, branch, base };
}

/** Remove a closed task's worktree. A dirty worktree stays; the branch always stays. */
export async function removeWorktree(repoRoot: string, path: string): Promise<{ removed: boolean; reason?: string }> {
  if (!existsSync(path)) {
    await run(["git", "-C", repoRoot, "worktree", "prune"], { timeoutMs: 30_000 });
    return { removed: true };
  }
  const status = await run(["git", "-C", path, "status", "--porcelain"], { timeoutMs: 30_000 });
  if (status.stdout.trim()) return { removed: false, reason: "uncommitted changes" };
  const r = await run(["git", "-C", repoRoot, "worktree", "remove", path], { timeoutMs: 60_000 });
  if (r.code !== 0) return { removed: false, reason: (r.stderr || r.stdout).trim() };
  audit("heijunka", "worktree.remove", { path }, {});
  return { removed: true };
}

/** The change a task made: committed and uncommitted work since its base commit. */
export async function worktreeDiff(path: string, base: string): Promise<string> {
  const committed = await run(["git", "-C", path, "diff", "--stat", "--patch", base], { timeoutMs: 60_000 });
  const untracked = await run(["git", "-C", path, "ls-files", "--others", "--exclude-standard"], { timeoutMs: 30_000 });
  const extra = untracked.stdout.trim() ? `\n# untracked files\n${untracked.stdout.trim()}\n` : "";
  return `${committed.stdout}${extra}`;
}
