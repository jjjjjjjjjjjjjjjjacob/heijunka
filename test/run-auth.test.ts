// Claude sign-in for woken runs. Claude Code starts MCP servers and hooks without
// CLAUDE_CODE_OAUTH_TOKEN, and a run's own MCP server gets only heijunka's shared settings. A wake
// from there must still give the run the owner's sign-in, and the token must never reach a file.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULT_POLICY } from "../src/core/defaults.ts";
import { CLAUDE_AUTH_VAR, harnessEnv, readEnvFileVar, withClaudeAuth } from "../src/runner/auth.ts";
import { s1Env } from "../src/router/s1.ts";
import { type MailContext } from "../src/mail/mail.ts";
import { handleRequest } from "../src/mcp/server.ts";
import { openDb } from "../src/store/db.ts";
import { ensureInstance, upsertProject } from "../src/store/repo.ts";
import { tempHome } from "./helpers.ts";

const MAIN = resolve(import.meta.dir, "..", "src", "cli", "main.ts");
const FAKE_HARNESSES = resolve(import.meta.dir, "fixtures", "fake-harnesses.ts");
const TOKEN = "sk-ant-oat01-test-token-0123456789";
const SECRET_TOKEN = "sk-ant-oat01-secret-token-9876543210";

let home: ReturnType<typeof tempHome>;
beforeEach(() => {
  home = tempHome();
});
afterEach(() => home.cleanup());

const policyWith = (file: string) => ({ ...DEFAULT_POLICY, runs: { ...DEFAULT_POLICY.runs, auth_env_file: file } });

describe("claude sign-in lookup", () => {
  test("the waker's env wins; then the env file; then the keychain secret; else nothing", () => {
    const envrc = join(home.dir, "envrc");
    writeFileSync(envrc, `# owner file\nexport ANTHROPIC_API_KEY=api-key\nexport ${CLAUDE_AUTH_VAR}=${TOKEN}\n`);
    const keychain = (cmd: string[]) => ({ code: 0, stdout: `${cmd.at(-2) === "claude-code-oauth-token" ? "from-keychain" : ""}\n`, stderr: "" });
    const none = () => ({ code: 44, stdout: "", stderr: "not found" });

    expect(withClaudeAuth({ [CLAUDE_AUTH_VAR]: "from-env", PATH: "/bin" }, policyWith(envrc), { run: keychain })).toEqual({ [CLAUDE_AUTH_VAR]: "from-env", PATH: "/bin" });
    expect(withClaudeAuth({ PATH: "/bin" }, policyWith(envrc), { run: keychain })).toEqual({ PATH: "/bin", [CLAUDE_AUTH_VAR]: TOKEN });
    expect(withClaudeAuth({ PATH: "/bin" }, policyWith(""), { run: keychain })).toEqual({ PATH: "/bin", [CLAUDE_AUTH_VAR]: "from-keychain" });
    expect(withClaudeAuth({ PATH: "/bin" }, policyWith(join(home.dir, "missing")), { run: none })).toEqual({ PATH: "/bin" });
    // ANTHROPIC_API_KEY never comes along: it would move Claude runs to API billing.
    expect(withClaudeAuth({}, policyWith(envrc), { run: none })).not.toHaveProperty("ANTHROPIC_API_KEY");
    // HEIJUNKA_NO_KEYCHAIN keeps the keychain out (tests); HEIJUNKA_SECRET_<NAME> still works.
    expect(withClaudeAuth({ HEIJUNKA_NO_KEYCHAIN: "1" }, policyWith(""), { run: keychain })).toEqual({ HEIJUNKA_NO_KEYCHAIN: "1" });
    expect(withClaudeAuth({ HEIJUNKA_NO_KEYCHAIN: "1", HEIJUNKA_SECRET_CLAUDE_CODE_OAUTH_TOKEN: "s" }, policyWith(""))[CLAUDE_AUTH_VAR]).toBe("s");
  });

  test("only a claude run gets the sign-in; another harness keeps the waker's env as it is", () => {
    const envrc = join(home.dir, "envrc");
    writeFileSync(envrc, `export ${CLAUDE_AUTH_VAR}=${TOKEN}\n`);
    const calls: string[][] = [];
    const keychain = (cmd: string[]) => {
      calls.push(cmd);
      return { code: 0, stdout: "from-keychain\n", stderr: "" };
    };
    const waker = { PATH: "/bin" };
    expect(harnessEnv("claude", waker, policyWith(envrc), { run: keychain })).toEqual({ PATH: "/bin", [CLAUDE_AUTH_VAR]: TOKEN });
    expect(harnessEnv("claude", waker, policyWith(""), { run: keychain })).toEqual({ PATH: "/bin", [CLAUDE_AUTH_VAR]: "from-keychain" });
    calls.length = 0;
    // Neither the env file nor the keychain for codex or fake: the keychain is not even asked.
    for (const harness of ["codex", "fake"]) {
      expect(harnessEnv(harness, waker, policyWith(envrc), { run: keychain })).toBe(waker);
      expect(harnessEnv(harness, waker, policyWith(""), { run: keychain })).toBe(waker);
    }
    expect(calls).toEqual([]);
    // A token the waker passes stays: nothing is removed.
    const withToken = { PATH: "/bin", [CLAUDE_AUTH_VAR]: "from-waker" };
    expect(harnessEnv("codex", withToken, policyWith(envrc), { run: keychain })).toBe(withToken);
  });

  test("s1 router resolves Claude sign-in via harnessEnv while stripping harness and HEIJUNKA_* vars", () => {
    const envrc = join(home.dir, "envrc");
    writeFileSync(envrc, `export ${CLAUDE_AUTH_VAR}=${TOKEN}\n`);
    const resolved = s1Env(policyWith(envrc), {
      PATH: "/bin",
      CLAUDECODE: "1",
      HEIJUNKA_LEASE: "01ABC@mac",
      HEIJUNKA_NO_KEYCHAIN: "1",
    });
    expect(resolved[CLAUDE_AUTH_VAR]).toBe(TOKEN);
    expect(resolved.CLAUDECODE).toBeUndefined();
    expect(resolved.HEIJUNKA_LEASE).toBeUndefined();
  });

  test("the env file gives plain, quoted and exported assignments; the last one wins; it is never run", () => {
    const file = join(home.dir, "envrc");
    const read = (text: string) => {
      writeFileSync(file, text);
      return readEnvFileVar(file, CLAUDE_AUTH_VAR);
    };
    expect(read(`${CLAUDE_AUTH_VAR}=abc`)).toBe("abc");
    expect(read(`export ${CLAUDE_AUTH_VAR}="a b"  # comment`)).toBe("a b");
    expect(read(`export ${CLAUDE_AUTH_VAR}='x'\nexport ${CLAUDE_AUTH_VAR}=y`)).toBe("y");
    expect(read(`OTHER_${CLAUDE_AUTH_VAR}=no`)).toBeNull();
    // A value that needs a shell is not evaluated.
    expect(read(`export ${CLAUDE_AUTH_VAR}=$(cat ~/.token)`)).toBeNull();
    expect(read(`export ${CLAUDE_AUTH_VAR}="$TOKEN"`)).toBeNull();
    expect(readEnvFileVar(join(home.dir, "none"), CLAUDE_AUTH_VAR)).toBeNull();
  });
});

describe("a wake from a process without the token", () => {
  test("MCP sends wake a claude run with the sign-in and a codex run without it; no file holds the token", async () => {
    const envrc = join(home.dir, "envrc");
    writeFileSync(envrc, `export ${CLAUDE_AUTH_VAR}=${TOKEN}\n`);
    mkdirSync(join(home.dir, "config", "roles"), { recursive: true });
    writeFileSync(
      join(home.dir, "config", "policy.yaml"),
      `router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\nruns:\n  auth_env_file: ${envrc}\n`,
    );
    for (const [name, harness] of [["peer", "claude"], ["coder", "codex"]]) {
      writeFileSync(
        join(home.dir, "config", "roles", `${name}.yaml`),
        `name: ${name}\njob: Answer questions.\nanti_jobs: [change files]\nsandbox: read-only\nisolation: in-place\nprofiles:\n  - { harness: ${harness}, model: none, effort: low }\n`,
      );
    }
    const repo = join(home.dir, "repo");
    mkdirSync(repo, { recursive: true });
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo });

    // The MCP server's env, as Claude Code starts it: no CLAUDE_CODE_OAUTH_TOKEN. Both sources are
    // set: the env file in policy, and the secret (HEIJUNKA_SECRET_* stands in for the keychain).
    // The detached runner preloads a fixture that runs the claude and codex names on the fake adapter.
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("CLAUDE") && !k.startsWith("CODEX") && !k.startsWith("HEIJUNKA_")) env[k] = v;
    Object.assign(env, {
      HEIJUNKA_HOME: home.dir,
      HEIJUNKA_BIN: `${process.execPath} --preload ${FAKE_HARNESSES} ${MAIN}`,
      HEIJUNKA_NO_NOTIFY: "1",
      HEIJUNKA_NO_KEYCHAIN: "1",
      HEIJUNKA_SECRET_CLAUDE_CODE_OAUTH_TOKEN: SECRET_TOKEN,
    });
    expect(env[CLAUDE_AUTH_VAR]).toBeUndefined();

    const db = openDb(join(home.dir, "state", "hub.db"));
    const project = { key: "repo-1", slug: "repo", root: repo, dir: join(repo, ".agents", "heijunka") };
    upsertProject(db, project);
    // The sender is a live pinned session: each reply waits for its hooks and wakes nobody.
    ensureInstance(db, { id: "orchestrator@repo", role: "orchestrator", project_key: project.key, harness: "claude", mode: "pinned", pid: process.pid, cwd: repo });
    const ctx: MailContext = {
      db,
      project,
      env,
      me: { id: "orchestrator@repo", harness: "claude", sessionId: null, mode: "heijunka", depth: 0, threadId: null, isolation: null },
    };
    const runs = join(home.dir, "state", "runs");
    const seen = new Set<string>();
    /** Send through the MCP tool, then read auth.txt from the new run: present or absent, never the value. */
    const wake = async (to: string) => {
      // The detached runner starts `heijunka __run` from HEIJUNKA_BIN in this process's env.
      const previousBin = process.env.HEIJUNKA_BIN;
      process.env.HEIJUNKA_BIN = env.HEIJUNKA_BIN;
      const lines: string[] = [];
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string) => {
        lines.push(chunk);
        return true;
      }) as typeof process.stdout.write;
      try {
        await handleRequest(() => ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send", arguments: { to, body: "Check the sign-in." } } });
      } finally {
        process.stdout.write = write;
        if (previousBin === undefined) delete process.env.HEIJUNKA_BIN;
        else process.env.HEIJUNKA_BIN = previousBin;
      }
      expect(JSON.parse(lines[0]!).result.content[0].text).toMatch(new RegExp(`woke ${to} \\(run \\w+\\)`));
      const auth = await waitFor(() => {
        if (!existsSync(runs)) return null;
        for (const run of readdirSync(runs)) {
          const file = join(runs, run, "auth.txt");
          if (seen.has(run) || !existsSync(file)) continue;
          seen.add(run);
          return readFileSync(file, "utf8");
        }
        return null;
      });
      const reply = await waitFor(() => db.query<{ body: string }, [string]>("SELECT body FROM messages WHERE kind = 'reply' AND from_id = ?1").get(to));
      expect(reply.body).toBe(`fake ${to}: Check the sign-in.`);
      return auth;
    };

    expect(await wake("peer@repo")).toBe(`${CLAUDE_AUTH_VAR}=present\n`);
    expect(await wake("coder@repo")).toBe(`${CLAUDE_AUTH_VAR}=absent\n`);
    db.close();

    // Neither token is in a run file, log, command, MCP config, audit line or the hub.
    const leaks = files(join(home.dir, "state")).filter((f) => readFileSync(f).includes(TOKEN) || readFileSync(f).includes(SECRET_TOKEN));
    expect(leaks).toEqual([]);
  }, 60_000);
});

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

async function waitFor<T>(check: () => T | null | undefined, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = check();
    if (v) return v;
    await Bun.sleep(100);
  }
  throw new Error("timed out");
}
