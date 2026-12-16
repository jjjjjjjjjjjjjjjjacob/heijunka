import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configHome, paths, resolveProject, stateHome } from "../src/core/paths.ts";

describe("paths", () => {
  test("HEIJUNKA_HOME sets both roots", () => {
    expect(configHome({ HEIJUNKA_HOME: "/x" })).toBe("/x/config");
    expect(stateHome({ HEIJUNKA_HOME: "/x" })).toBe("/x/state");
  });
  test("specific roots win over HEIJUNKA_HOME", () => {
    expect(configHome({ HEIJUNKA_HOME: "/x", HEIJUNKA_CONFIG_HOME: "/c" })).toBe("/c");
    expect(stateHome({ HEIJUNKA_HOME: "/x", HEIJUNKA_STATE_HOME: "/s" })).toBe("/s");
  });
  test("XDG defaults", () => {
    expect(configHome({ XDG_CONFIG_HOME: "/xdg" })).toBe("/xdg/heijunka");
    expect(paths({ HEIJUNKA_HOME: "/x" }).db).toBe("/x/state/hub.db");
  });
});

describe("resolveProject", () => {
  test("uses the git toplevel and a stable key", () => {
    const root = mkdtempSync(join(tmpdir(), "heijunka-proj-"));
    try {
      const repo = join(root, "My Repo");
      mkdirSync(join(repo, "sub", "dir"), { recursive: true });
      Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
      const a = resolveProject(join(repo, "sub", "dir"));
      const b = resolveProject(repo);
      expect(a.key).toBe(b.key);
      expect(a.slug).toBe("my-repo");
      expect(a.key).toMatch(/^my-repo-[0-9a-f]{8}$/);
      expect(a.dir).toBe(join(a.root, ".agents", "heijunka"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("linked worktrees share key and slug with the primary repo while keeping their own root and dir", () => {
    const root = mkdtempSync(join(tmpdir(), "heijunka-wt-proj-"));
    try {
      const repo = join(root, "Acme App");
      mkdirSync(repo, { recursive: true });
      const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
      git(repo, "init", "-q");
      git(repo, "config", "user.email", "test@example.com");
      git(repo, "config", "user.name", "test");
      writeFileSync(join(repo, "a.txt"), "hi\n");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "init");
      const wt = join(root, "wt-feature-branch");
      expect(git(repo, "worktree", "add", "-q", "-b", "feat/x", wt, "HEAD").exitCode).toBe(0);
      const primary = resolveProject(repo);
      const linked = resolveProject(wt);
      expect(linked.key).toBe(primary.key);
      expect(linked.slug).toBe(primary.slug);
      expect(linked.root).toBe(realpathSync(wt));
      expect(linked.dir).toBe(join(realpathSync(wt), ".agents", "heijunka"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("falls back to the directory outside git", () => {
    const dir = mkdtempSync(join(tmpdir(), "heijunka-nogit-"));
    try {
      expect(resolveProject(dir).root.endsWith(dir.split("/").pop()!)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
