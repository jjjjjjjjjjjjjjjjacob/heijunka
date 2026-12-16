import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeArgs, claudePermissionArgs, claudeRunSettings } from "../src/adapters/claude/run.ts";
import { codexArgs, parseThreadId, toml } from "../src/adapters/codex/run.ts";
import type { RunSpec } from "../src/adapters/types.ts";
import { USER_ID } from "../src/core/identity.ts";
import { handleHook } from "../src/hooks/hook.ts";
import { type MailContext, send } from "../src/mail/mail.ts";
import { handleRequest, TOOLS } from "../src/mcp/server.ts";
import { openDb } from "../src/store/db.ts";
import { createProgram, upsertWorkstream } from "../src/programs/programs.ts";
import { hostLabel, programsForTask } from "../src/programs/store.ts";
import { ensureInstance, getInstance, instanceBySession, upsertProject } from "../src/store/repo.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
let repo: string;

beforeEach(() => {
  home = tempHome();
  mkdirSync(join(home.dir, "config", "roles"), { recursive: true });
  writeFileSync(
    join(home.dir, "config", "roles", "peer.yaml"),
    "name: peer\njob: Test.\nanti_jobs: []\nsandbox: read-only\nisolation: in-place\nprofiles:\n  - { harness: claude, model: opus, effort: low }\n",
  );
  repo = join(home.dir, "repo");
  mkdirSync(repo, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
});
afterEach(() => home.cleanup());

const db = () => openDb(join(home.dir, "state", "hub.db"));

describe("hooks", () => {
  test("SessionStart registers an adhoc session; UserPromptSubmit drains its mail once", () => {
    const store = db();
    const start = handleHook("SessionStart", "claude", { session_id: "sess-1234abcd", cwd: repo }, home.env, store);
    const note = (start?.hookSpecificOutput as { additionalContext: string }).additionalContext;
    const inst = instanceBySession(store, "claude", "sess-1234abcd")!;
    expect(inst.mode).toBe("adhoc");
    expect(inst.id).toMatch(/^adhoc-claude-sess1234@repo$/);
    expect(note).toContain(inst.id);

    expect(handleHook("UserPromptSubmit", "claude", { session_id: "sess-1234abcd" }, home.env, store)).toBeNull();
    const ctx: MailContext = {
      db: store,
      project: { key: inst.project_key!, slug: "repo", root: repo, dir: join(repo, ".agents", "heijunka") },
      env: home.env,
      me: { id: USER_ID, harness: null, sessionId: null, mode: "user", depth: 0, threadId: null, isolation: null },
    };
    const sent = send(ctx, { to: inst.id, body: "Read the log." });
    const urgent = send(ctx, { to: inst.id, body: "Stop the deploy.", priority: "urgent" });

    const mid = handleHook("PostToolUse", "claude", { session_id: "sess-1234abcd" }, home.env, store);
    const midText = (mid?.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(midText).toContain(urgent.message.id);
    expect(midText).not.toContain(sent.message.id);

    const turn = handleHook("UserPromptSubmit", "claude", { session_id: "sess-1234abcd" }, home.env, store);
    expect((turn?.hookSpecificOutput as { hookEventName: string }).hookEventName).toBe("UserPromptSubmit");
    expect((turn?.hookSpecificOutput as { additionalContext: string }).additionalContext).toContain(sent.message.id);
    expect(handleHook("UserPromptSubmit", "claude", { session_id: "sess-1234abcd" }, home.env, store)).toBeNull();
  });

  test("Stop never blocks an adhoc session but blocks a heijunka run that has mail", () => {
    const store = db();
    handleHook("SessionStart", "codex", { session_id: "t-1", cwd: repo }, home.env, store);
    const adhoc = instanceBySession(store, "codex", "t-1")!;
    const ctx: MailContext = {
      db: store,
      project: { key: adhoc.project_key!, slug: "repo", root: repo, dir: join(repo, ".agents", "heijunka") },
      env: home.env,
      me: { id: USER_ID, harness: null, sessionId: null, mode: "user", depth: 0, threadId: null, isolation: null },
    };
    send(ctx, { to: adhoc.id, body: "Hello." });
    expect(handleHook("Stop", "codex", { session_id: "t-1" }, home.env, store)).toBeNull();

    send(ctx, { to: "peer@repo", body: "Run the tests." });
    const heijunkaEnv = { ...home.env, HEIJUNKA_INSTANCE: "peer@repo", HEIJUNKA_HARNESS: "claude", HEIJUNKA_RUN: "run-1" };
    handleHook("SessionStart", "claude", { session_id: "s-heijunka", cwd: repo }, heijunkaEnv, store);
    expect(getInstance(store, "peer@repo")?.harness_session_id).toBe("s-heijunka");
    // SessionStart already delivered the first message. New mail arrives during the run.
    send(ctx, { to: "peer@repo", body: "Also run the linter." });
    const stop = handleHook("Stop", "claude", { session_id: "s-heijunka", stop_hook_active: false }, heijunkaEnv, store);
    expect(stop?.decision).toBe("block");
    expect(String(stop?.reason)).toContain("Also run the linter.");
    expect(handleHook("Stop", "claude", { session_id: "s-heijunka", stop_hook_active: true }, heijunkaEnv, store)).toBeNull();
  });
});

describe("mcp shim", () => {
  test("initialize, tools/list and a tool call", async () => {
    const lines: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => {
      lines.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    const store = db();
    const ctx: MailContext = {
      db: store,
      project: { key: "repo-1", slug: "repo", root: repo, dir: join(repo, ".agents", "heijunka") },
      env: home.env,
      me: { id: "peer@repo", harness: "claude", sessionId: null, mode: "heijunka", depth: 1, threadId: null, isolation: null },
    };
    try {
      await handleRequest(() => ctx, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
      await handleRequest(() => ctx, { jsonrpc: "2.0", method: "notifications/initialized" });
      await handleRequest(() => ctx, { jsonrpc: "2.0", id: 2, method: "tools/list" });
      await handleRequest(() => ctx, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "send", arguments: { to: "user", body: "The tests pass." } } });
      await handleRequest(() => ctx, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "reply", arguments: { id: "nope", body: "x" } } });
    } finally {
      process.stdout.write = write;
    }
    const responses = lines.map((l) => JSON.parse(l));
    expect(responses).toHaveLength(4);
    expect(responses[0].result.serverInfo.name).toBe("heijunka");
    expect(responses[1].result.tools.map((t: { name: string }) => t.name)).toEqual(TOOLS.map((t) => t.name));
    expect(responses[2].result.content[0].text).toMatch(/^Sent \w+ to user/);
    expect(responses[3].result.isError).toBe(true);
  });
});

describe("mcp program tools", () => {
  test("tools/list holds them; task_create joins a program; program_answer is for the owner or the orchestrator; program_report writes the page", async () => {
    writeFileSync(join(home.dir, "config", "policy.yaml"), "router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\n");
    writeFileSync(
      join(home.dir, "config", "roles", "backend.yaml"),
      "name: backend\njob: Build.\nanti_jobs: []\nsandbox: write\nisolation: in-place\nprofiles:\n  - { harness: fake, model: none, effort: low }\n",
    );
    const store = db();
    const project = { key: "repo-1", slug: "repo", root: repo, dir: join(repo, ".agents", "heijunka") };
    upsertProject(store, project);
    // A live pinned owner: its mail waits for its hooks, so the test starts no runner.
    ensureInstance(store, { id: "backend@repo", role: "backend", project_key: project.key, harness: "fake", mode: "pinned", pid: process.pid, cwd: repo });
    createProgram(store, USER_ID, { name: "p1" });
    upsertWorkstream(store, "p1", { name: "api" });
    const as = (id: string): MailContext => ({
      db: store,
      project,
      env: { ...home.env, HEIJUNKA_NO_NOTIFY: "1" },
      me: { id, harness: "claude", sessionId: null, mode: "heijunka", depth: 0, threadId: null, isolation: null },
    });
    const lines: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => {
      lines.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    let n = 0;
    const call = async (id: string, name: string, args: Record<string, unknown>) => {
      await handleRequest(() => as(id), { jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } });
      return JSON.parse(lines.at(-1)!).result as { content: { text: string }[]; isError?: boolean };
    };
    const page = join(home.dir, "reports", "p1.html");
    let created, decided, refused, answered, report;
    try {
      await handleRequest(() => as("peer@repo"), { jsonrpc: "2.0", id: ++n, method: "tools/list" });
      created = await call("peer@repo", "task_create", { to: "backend", brief: "Add the table.", done_when: "The test passes.", evidence: [], isolation: "in-place", program: "p1", workstream: "api" });
      decided = await call("peer@repo", "program_decide", { program: "p1", question: "Ship on Friday?", recommend: "Yes." });
      const decisionId = /^Decision (\w{8}) \(open\)/.exec(decided.content[0]!.text)![1]!;
      refused = await call("peer@repo", "program_answer", { decision_id: decisionId, answer: "Yes." });
      answered = await call("orchestrator@repo", "program_answer", { decision_id: decisionId, answer: "Yes." });
      report = await call("peer@repo", "program_report", { program: "p1", html: page });
    } finally {
      process.stdout.write = write;
    }
    const tools = JSON.parse(lines[0]!).result.tools as { name: string; inputSchema: { properties: Record<string, unknown> } }[];
    expect(tools.map((t) => t.name).filter((name) => name.startsWith("program_"))).toEqual([
      "program_create",
      "program_list",
      "program_show",
      "program_set",
      "program_workstream",
      "program_add",
      "program_remove",
      "program_land",
      "program_decide",
      "program_answer",
      "program_report",
    ]);
    expect(Object.keys(tools.find((t) => t.name === "task_create")!.inputSchema.properties)).toContain("program");
    expect(Object.keys(tools.find((t) => t.name === "task_create")!.inputSchema.properties)).toContain("workstream");

    expect(created!.content[0]!.text).toMatch(/^Task \w{26} for backend@repo \(in-place\)\. queued: delivered by the pinned session's hooks\.$/);
    const taskId = /^Task (\w{26})/.exec(created!.content[0]!.text)![1]!;
    expect(programsForTask(store, taskId)).toMatchObject([{ program_name: "p1", workstream_name: "api", added_by: "peer@repo" }]);
    expect(refused!).toMatchObject({ isError: true, content: [{ text: "Only the owner or the orchestrator answers a decision. The orchestrator relays the owner's words." }] });
    expect(answered!.content[0]!.text).toMatch(/^Decision \w{8} is answered\.$/);
    expect(report!.content[0]!.text).toBe(`Wrote ${page}.\nHosts: ${hostLabel(home.env)} ok.\nOpen decisions: 0.`);
    expect(readFileSync(page, "utf8")).toContain("Add the table.");
  });
});

const spec = (over: Partial<RunSpec> = {}): RunSpec => ({
  runId: "r1",
  runDir: "/tmp/r1",
  cwd: "/repo",
  instanceId: "peer@repo",
  model: "gpt-6-astra",
  effort: "high",
  sandbox: "read-only",
  systemPrompt: 'Line one.\nSay "hi".',
  prompt: "mail",
  resumeSessionId: null,
  env: {},
  heijunkaCommand: ["/bin/heijunka"],
  mcpEnv: { HEIJUNKA_INSTANCE: "peer@repo" },
  skillsDeny: [],
  timeoutMs: 1000,
  ...over,
});

describe("adapter commands", () => {
  test("claude flags per sandbox tier and session handling", () => {
    expect(claudePermissionArgs("read-only", [])).toEqual(["--permission-mode", "auto", "--disallowedTools", "Edit", "Write", "NotebookEdit", "MultiEdit"]);
    expect(claudePermissionArgs("write", ["deploy"])).toEqual(["--permission-mode", "auto", "--disallowedTools", "Skill(deploy)"]);
    expect(claudePermissionArgs("yolo", [])).toEqual(["--permission-mode", "bypassPermissions"]);
    const fresh = claudeArgs(spec(), { system: "/s", mcp: "/m" }, "uuid-1", false);
    expect(fresh).toContain("--session-id");
    expect(fresh).toContain("mcp__heijunka");
    expect(claudeArgs(spec(), { system: "/s", mcp: "/m" }, "uuid-1", true)).toContain("--resume");
  });

  test("codex exec and exec resume", () => {
    const fresh = codexArgs(spec(), "/tmp/out");
    expect(fresh.slice(0, 2)).toEqual(["exec", "--json"]);
    expect(fresh).toContain("-C");
    expect(fresh).toContain("read-only");
    expect(fresh.at(-1)).toBe("-");
    expect(fresh).toContain(`developer_instructions=${JSON.stringify('Line one.\nSay "hi".')}`);
    expect(fresh).toContain('mcp_servers.heijunka.env={ HEIJUNKA_INSTANCE = "peer@repo" }');
    const resumed = codexArgs(spec({ resumeSessionId: "th-1", sandbox: "write" }), "/tmp/out");
    expect(resumed.slice(0, 3)).toEqual(["exec", "resume", "--json"]);
    expect(resumed).not.toContain("-C");
    expect(resumed).toContain('sandbox_mode="workspace-write"');
    expect(resumed.slice(-2)).toEqual(["th-1", "-"]);
    expect(toml(["a", "mcp"])).toBe('["a","mcp"]');
    expect(parseThreadId('noise\n{"type":"thread.started","thread_id":"abc"}\n{"type":"turn.started"}')).toBe("abc");
  });
});

describe("claude run settings", () => {
  test("session hooks call the same heijunka binary, quoted", () => {
    const settings = JSON.parse(claudeRunSettings(["/opt/my heijunka/bin/heijunka"]));
    expect(settings.hooks.Stop[0].hooks[0].command).toBe("'/opt/my heijunka/bin/heijunka' hook Stop --harness claude");
    expect(Object.keys(settings.hooks)).toEqual(["PostToolUse", "Stop"]);
  });
});
