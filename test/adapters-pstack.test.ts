import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agyArgs, parseAgyOutput } from "../src/adapters/agy/index.ts";
import { createCustomDetector, createCustomRunner, customArgs, parseCustomOutput } from "../src/adapters/custom/index.ts";
import { allDetectors } from "../src/adapters/index.ts";
import { opencodeArgs, parseOpenCodeOutput } from "../src/adapters/opencode/index.ts";
import { parsePiOutput, piArgs } from "../src/adapters/pi/index.ts";
import { allRunners, resolveRunner } from "../src/adapters/runners.ts";
import { loadPolicy } from "../src/core/config.ts";
import { DEFAULT_POLICY } from "../src/core/defaults.ts";
import { adapterDocPath, PSTACK_PIN, pstackSource, runtimeAdapterDoc, syncSheets, vendorDir } from "../src/pstack/pstack.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
beforeEach(() => {
  home = tempHome();
});
afterEach(() => home.cleanup());

describe("built-in modular harness adapters (agy, opencode, pi)", () => {
  test("registry exposes claude, codex, agy, opencode, pi", () => {
    const det = allDetectors(DEFAULT_POLICY);
    const run = allRunners(DEFAULT_POLICY);
    for (const id of ["claude", "codex", "agy", "opencode", "pi"]) {
      expect(det[id]).toBeDefined();
      expect(run[id]).toBeDefined();
    }
  });

  test("agy args & JSON output parser", () => {
    expect(agyArgs({ model: "gemini-4-neon", effort: "xhigh", sandbox: "read-only", resumeSessionId: null })).toEqual([
      "-p",
      "--output-format",
      "json",
      "--mode",
      "plan",
      "--sandbox",
      "--model",
      "gemini-4-neon",
      "--effort",
      "xhigh",
    ]);
    expect(agyArgs({ model: "", effort: "high", sandbox: "yolo", resumeSessionId: "conv-123" })).toEqual([
      "-p",
      "--output-format",
      "json",
      "--dangerously-skip-permissions",
      "--effort",
      "high",
      "--resume",
      "conv-123",
    ]);
    expect(parseAgyOutput(JSON.stringify({ conversation_id: "c-1", result: "done" }))).toEqual({
      sessionId: "c-1",
      text: "done",
      isError: false,
    });
  });

  test("opencode args & NDJSON output parser", () => {
    expect(opencodeArgs({ model: "anthropic/claude-opus-5-5", resumeSessionId: "s-9" }, "hello")).toEqual([
      "run",
      "--format",
      "json",
      "--model",
      "anthropic/claude-opus-5-5",
      "--session",
      "s-9",
      "hello",
    ]);
    const stream = [
      JSON.stringify({ type: "step_start", sessionID: "oc-42" }),
      JSON.stringify({ type: "text", part: { text: "fixed " } }),
      JSON.stringify({ type: "text", part: { text: "the bug" } }),
    ].join("\n");
    expect(parseOpenCodeOutput(stream)).toEqual({ sessionId: "oc-42", text: "fixed the bug", error: null });
  });

  test("pi args & JSON/NDJSON output parser", () => {
    expect(piArgs({ model: "google/gemini-4-neon", effort: "high", resumeSessionId: "pi-7" }, "/tmp/sys.md")).toEqual([
      "-p",
      "--mode",
      "json",
      "--append-system-prompt",
      "/tmp/sys.md",
      "--model",
      "google/gemini-4-neon:high",
      "--session",
      "pi-7",
    ]);
    const stream = [
      JSON.stringify({ type: "session", sessionId: "pi-99" }),
      JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "all green" }] } }),
    ].join("\n");
    expect(parsePiOutput(stream)).toEqual({ sessionId: "pi-99", text: "all green", error: null });
  });
});

describe("generic custom CLI adapter from policy.adapters", () => {
  test("parses policy.adapters, detects, and executes a custom CLI end-to-end", async () => {
    const binDir = join(home.dir, "bin");
    const runDir = join(home.dir, "run");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(runDir, { recursive: true });
    const fakeCli = join(binDir, "my-agent");
    writeFileSync(
      fakeCli,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "my-agent 2.4.0"; exit 0; fi
printf '{"sid":"sess-77","out":{"text":"custom reply ok"}}\n'
`,
    );
    chmodSync(fakeCli, 0o755);

    mkdirSync(join(home.dir, "config"), { recursive: true });
    writeFileSync(
      join(home.dir, "config", "policy.yaml"),
      `adapters:
  mycli:
    command: "${fakeCli}"
    args: ["exec"]
    model_flag: "--model"
    effort_flag: "--effort"
    resume_flag: "--resume"
    system_prompt_flag: "--sys"
    output_format: json
    result_field: "out.text"
    session_id_field: "sid"
`,
    );
    const policy = loadPolicy({ env: home.env }).value;
    expect(policy.adapters.mycli?.command).toBe(fakeCli);

    const det = allDetectors(policy).mycli!;
    const info = await det.detect();
    expect(info.ok).toBe(true);
    expect(info.version).toBe("2.4.0");

    const runner = resolveRunner("mycli", policy)!;
    expect(runner.capabilities.resume).toBe(true);
    const built = customArgs(
      policy.adapters.mycli!,
      { model: "m1", effort: "high", resumeSessionId: null, systemPrompt: "sys", prompt: "hi" },
      "/tmp/s.md",
    );
    expect(built.args).toEqual(["exec", "--model", "m1", "--effort", "high", "--sys", "/tmp/s.md"]);
    expect(built.stdin).toBe("hi");

    const outcome = await runner.run({
      runId: "r1",
      runDir,
      cwd: home.dir,
      instanceId: "worker@demo",
      model: "m1",
      effort: "high",
      sandbox: "write",
      systemPrompt: "Be brief.",
      prompt: "Say ok",
      resumeSessionId: null,
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } as Record<string, string>,
      heijunkaCommand: ["heijunka"],
      mcpEnv: {},
      skillsDeny: [],
      timeoutMs: 10_000,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.sessionId).toBe("sess-77");
    expect(outcome.finalText).toBe("custom reply ok");

    expect(parseCustomOutput('{"sid":"a"}\n{"out":{"text":"part1"}}\n{"out":{"text":"-part2"}}', { output_format: "jsonl", result_field: "out.text", session_id_field: "sid" })).toEqual({
      sessionId: "a",
      text: "part1-part2",
    });
    expect(createCustomDetector("x", policy.adapters.mycli!).id).toBe("x");
    expect(createCustomRunner("x", policy.adapters.mycli!).id).toBe("x");
  });
});

describe("upstream cursor/plugins pstack integration", () => {
  test("defaults to poteto official cursor/plugins and writes per-harness adapter docs when cloned", () => {
    const src = pstackSource(DEFAULT_POLICY);
    expect(src.repo).toBe("https://github.com/cursor/plugins");
    expect(src.ref).toBe(PSTACK_PIN.commit);

    const custom = pstackSource({ pstack: { enabled: true, manage_models_sheet: true, repo: "https://example.com/pstack", ref: "main" } });
    expect(custom.repo).toBe("https://example.com/pstack");
    expect(custom.ref).toBe("main");

    // When vendor clone dir exists, syncSheets writes runtime adapter docs for codex, agy, opencode, pi.
    const vdir = vendorDir(home.env, DEFAULT_POLICY);
    mkdirSync(vdir, { recursive: true });
    const env = {
      ...home.env,
      CLAUDE_CONFIG_DIR: join(home.dir, "claude"),
      CODEX_HOME: join(home.dir, "codex"),
      AGY_CONFIG_DIR: join(home.dir, "agy"),
      OPENCODE_CONFIG_DIR: join(home.dir, "opencode"),
      PI_CONFIG_DIR: join(home.dir, "pi"),
    };
    syncSheets(DEFAULT_POLICY, { env, includeAgy: true, includeOptional: true });
    for (const h of ["codex", "agy", "opencode", "pi"] as const) {
      const content = readFileSync(adapterDocPath(h, env, DEFAULT_POLICY), "utf8");
      expect(content).toBe(runtimeAdapterDoc(h));
      expect(content).toContain("https://github.com/cursor/plugins/tree/main/pstack");
    }
  });
});
