import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeSessionActivity } from "../src/adapters/claude/run.ts";
import { run } from "../src/adapters/exec.ts";

describe("run: idle limit, no wall clock", () => {
  test("a process that keeps printing runs past the idle limit", async () => {
    const r = await run(["sh", "-c", "for i in 1 2 3 4 5 6; do echo tick; sleep 0.1; done"], { idleTimeoutMs: 300 });
    expect(r.timedOut).toBe(false);
    expect(r.idle).toBeUndefined();
    expect(r.code).toBe(0);
    expect(r.stdout.trim().split("\n")).toHaveLength(6);
  });

  test("a silent process is stopped after the idle limit", async () => {
    const started = Date.now();
    const r = await run(["sleep", "5"], { idleTimeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(r.idle).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("a silent process with fresh outside activity keeps running", async () => {
    const r = await run(["sleep", "0.8"], { idleTimeoutMs: 300, lastActivityMs: () => Date.now() });
    expect(r.timedOut).toBe(false);
    expect(r.code).toBe(0);
  });

  test("no idle limit and no cap: the process runs to the end", async () => {
    const r = await run(["sleep", "0.5"], {});
    expect(r.timedOut).toBe(false);
    expect(r.code).toBe(0);
  });

  test("the hard cap still applies when one is set", async () => {
    const r = await run(["sh", "-c", "while true; do echo tick; sleep 0.05; done"], { timeoutMs: 300, idleTimeoutMs: 10_000 });
    expect(r.timedOut).toBe(true);
    expect(r.idle).toBeUndefined();
  });
});

describe("claudeSessionActivity", () => {
  test("reads the newest mtime of the transcript and the session folder", () => {
    const config = mkdtempSync(join(tmpdir(), "rp-claude-"));
    const project = join(config, "projects", "-Users-x-repo");
    mkdirSync(join(project, "sess-1", "subagents"), { recursive: true });
    writeFileSync(join(project, "sess-1.jsonl"), "{}\n");
    writeFileSync(join(project, "sess-1", "subagents", "agent-a.jsonl"), "{}\n");
    utimesSync(join(project, "sess-1.jsonl"), 1_000, 1_000);
    utimesSync(join(project, "sess-1", "subagents", "agent-a.jsonl"), 5_000, 5_000);
    utimesSync(join(project, "sess-1", "subagents"), 2_000, 2_000);
    utimesSync(join(project, "sess-1"), 2_000, 2_000);
    const activity = claudeSessionActivity(config, () => "sess-1");
    expect(activity()).toBe(5_000_000);
  });

  test("returns null before the transcript exists", () => {
    const config = mkdtempSync(join(tmpdir(), "rp-claude-"));
    mkdirSync(join(config, "projects", "-Users-x-repo"), { recursive: true });
    expect(claudeSessionActivity(config, () => "missing")()).toBeNull();
  });
});
