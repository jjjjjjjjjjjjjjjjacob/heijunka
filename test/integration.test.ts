// End to end through the real CLI with the model-free `fake` harness: send, detached wake,
// runner, the agent's reply, the runner's posted result, and the hook that drains the reply
// into a Claude session. CI runs this; it needs no model and no network.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { STARTER_ROLE_NAMES } from "../src/assets.ts";
import { resolveProject } from "../src/core/paths.ts";
import { openContext } from "../src/mail/context.ts";
import { runScout } from "../src/scout/scout.ts";
import { openDb } from "../src/store/db.ts";
import { ensureInstance, type MessageRow, upsertProject } from "../src/store/repo.ts";
import { FULL, fixtureDeps } from "./fixtures/scout/deps.ts";
import { tempHome } from "./helpers.ts";

const MAIN = resolve(import.meta.dir, "..", "src", "cli", "main.ts");
let home: ReturnType<typeof tempHome>;
let repo: string;
let env: Record<string, string>;

function heijunka(args: string[], extra: Record<string, string> = {}, input?: string) {
  const r = Bun.spawnSync([process.execPath, MAIN, ...args], {
    cwd: repo,
    env: { ...env, ...extra },
    stdin: input !== undefined ? new Blob([input]) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

async function waitFor<T>(check: () => T | null | undefined, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = check();
    if (v) return v;
    await Bun.sleep(100);
  }
  throw new Error("timed out");
}

beforeEach(() => {
  home = tempHome();
  repo = join(home.dir, "repo");
  mkdirSync(repo, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
  mkdirSync(join(home.dir, "config", "roles"), { recursive: true });
  writeFileSync(join(home.dir, "config", "policy.yaml"), "router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\n");
  writeFileSync(
    join(home.dir, "config", "roles", "peer.yaml"),
    "name: peer\njob: Answer questions.\nanti_jobs: [change files]\nsandbox: read-only\nisolation: in-place\nprofiles:\n  - { harness: fake, model: none, effort: low }\n",
  );
  const env0: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("CLAUDE") && !k.startsWith("CODEX") && !k.startsWith("HEIJUNKA_")) env0[k] = v;
  env = { ...env0, HEIJUNKA_HOME: home.dir, HEIJUNKA_BIN: `${process.execPath} ${MAIN}`, HEIJUNKA_NO_NOTIFY: "1" };
});
afterEach(() => home.cleanup());

describe("heijunka CLI with the fake harness", () => {
  test("a Claude session sends, the agent wakes and replies, and the hook drains the reply", async () => {
    const session = { CLAUDE_CODE_SESSION_ID: "11112222-3333-4444-5555-666677778888" };
    const start = heijunka(["hook", "SessionStart", "--harness", "claude"], session, JSON.stringify({ session_id: session.CLAUDE_CODE_SESSION_ID, cwd: repo }));
    expect(start.stdout).toContain("adhoc-claude-11112222@repo");
    const sent = heijunka(["send", "peer@repo", "What is the answer?"], session);
    expect(sent.code).toBe(0);
    expect(sent.stdout).toContain("woke peer@repo");

    const db = openDb(join(home.dir, "state", "hub.db"));
    const replyMsg = await waitFor(() => db.query<MessageRow, []>("SELECT * FROM messages WHERE kind = 'reply'").get());
    expect(replyMsg.body).toBe("fake peer@repo: What is the answer?");
    expect(replyMsg.to_id).toBe("adhoc-claude-11112222@repo");

    const drained = heijunka(["hook", "UserPromptSubmit", "--harness", "claude"], session, JSON.stringify({ session_id: session.CLAUDE_CODE_SESSION_ID }));
    expect(JSON.parse(drained.stdout).hookSpecificOutput.additionalContext).toContain(replyMsg.id);

    // A silent run: the runner posts its final text back as a result.
    heijunka(["send", "peer@repo", "[fake:silent] Think about it."], session);
    const result = await waitFor(() => db.query<MessageRow, []>("SELECT * FROM messages WHERE kind = 'result'").get());
    expect(result.body).toBe("fake peer@repo handled 1 message(s)");

    // The runner released the lock and left the instance idle.
    await waitFor(() => db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM locks").get()!.n === 0 || null);
    expect(heijunka(["status", "--json"]).stdout).toContain('"state": "idle"');
  }, 60_000);

  test("watch retries mail whose spawn failed", async () => {
    // --no-wake stands in for a spawn that failed: the mail sits unread with no runner.
    expect(heijunka(["send", "peer@repo", "Are you there?", "--no-wake"]).stdout).toContain("wake skipped");
    const db = openDb(join(home.dir, "state", "hub.db"));
    const watched = heijunka(["watch", "--once"], { HEIJUNKA_WATCH_STRANDED_MS: "1", HEIJUNKA_WATCH_NO_TELEMETRY: "1" });
    expect(watched.stdout).toContain("woke: peer@repo");
    const replyMsg = await waitFor(() => db.query<MessageRow, []>("SELECT * FROM messages WHERE kind = 'reply'").get());
    expect(replyMsg.body).toBe("fake peer@repo: Are you there?");
  }, 60_000);

  test("scout: a fixture batch from all four sources wakes the scout, and its brief reaches the orchestrator", async () => {
    writeFileSync(
      join(home.dir, "config", "roles", "scout.yaml"),
      "name: scout\njob: Brief the orchestrator.\nanti_jobs: [change files]\nsandbox: read-only\nisolation: in-place\nprofiles:\n  - { harness: fake, model: none, effort: low }\nconsumers: [orchestrator]\n",
    );
    writeFileSync(
      join(home.dir, "config", "roles", "orchestrator.yaml"),
      "name: orchestrator\njob: Route work.\nanti_jobs: [write code]\nsandbox: read-only\nisolation: in-place\nprofiles:\n  - { harness: fake, model: none, effort: low }\n",
    );
    const project = resolveProject(repo);
    const db = openDb(join(home.dir, "state", "hub.db"));
    // The orchestrator is a live chat (pinned, this pid): briefs wait in its inbox, and two fake
    // agents do not reply to each other.
    upsertProject(db, project);
    ensureInstance(db, { id: `orchestrator@${project.slug}`, role: "orchestrator", project_key: project.key, harness: "fake", mode: "pinned", pid: process.pid, cwd: repo });
    // launchRunner reads HEIJUNKA_BIN from process.env.
    const previous = { bin: process.env.HEIJUNKA_BIN, home: process.env.HEIJUNKA_HOME };
    process.env.HEIJUNKA_BIN = env.HEIJUNKA_BIN;
    process.env.HEIJUNKA_HOME = home.dir;
    try {
      const ctx = openContext({ cwd: repo, env, db });
      const result = await runScout({ ctx, config: FULL, deps: fixtureDeps() });
      expect(result.outcomes.every((o) => o.status === "ok" && o.new > 0)).toBe(true);
      expect(result.wake).toContain("woke scout@repo");
      const brief = await waitFor(() =>
        db.query<MessageRow, []>("SELECT * FROM messages WHERE to_id = 'orchestrator@repo' AND from_id = 'scout@repo'").get(),
      );
      expect(brief.kind).toBe("reply");
      expect(brief.parent_id).toBe(result.message!.id);
      expect(brief.body).toStartWith(`fake scout@repo: Scout batch ${result.batchId}: 10 new signals`);
      // The reply answered the batch: the runner posts no extra result, and the run ends.
      await waitFor(() => db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM locks").get()!.n === 0 || null);
      expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM messages WHERE kind = 'result'").get()!.n).toBe(0);
    } finally {
      for (const [key, value] of [["HEIJUNKA_BIN", previous.bin], ["HEIJUNKA_HOME", previous.home]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 60_000);

  test("program: no verb prints the usage; send --task --program joins the program", () => {
    const usage = heijunka(["program"]);
    expect(usage.code).toBe(2);
    expect(usage.stderr).toStartWith("usage:\n  heijunka program create <name>");
    expect(heijunka(["program", "create", "p1", "--title", "Program one"]).stdout).toMatch(/^program p1 \(\w{26}\)\n$/);
    expect(heijunka(["program", "workstream", "p1", "api"]).stdout).toBe("workstream p1/api (position 0)\n");

    const sent = heijunka(["send", "peer", "--task", "--program", "p1", "--workstream", "api", "--done-when", "The reply names it.", "--evidence", "url", "--no-route", "--no-wake", "Find the answer."]);
    expect(sent.code).toBe(0);
    const taskId = /^task (\w{26}) for peer@repo/.exec(sent.stdout)![1]!;
    expect(heijunka(["task", "show", taskId]).stdout).toContain("\nprogram    p1/api");
    const shown = heijunka(["program", "show", "p1"]);
    expect(shown.stdout).toContain(`  ${taskId.slice(-8).toLowerCase()}  Queued    -        peer@repo`);
    const typo = heijunka(["send", "peer", "--task", "--program", "p2", "--done-when", "x", "--evidence", "url", "--no-route", "--no-wake", "Find it."]);
    expect(typo).toMatchObject({ code: 1, stderr: 'heijunka: No program "p2". Create it with `heijunka program create p2`.\n' });
  }, 60_000);

  test("init --yes is idempotent and installs nothing global without --install", () => {
    const first = heijunka(["init", "--yes"]);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("installed role orchestrator");
    // Without --install, init never installs: it skips, or keeps what the machine already has.
    expect(first.stdout).toMatch(/skipped {2}plugins and skills|kept {5}plugins and skills/);
    expect(first.stdout).not.toContain("> claude plugin");
    const second = heijunka(["init", "--yes"]);
    expect(second.stdout).not.toContain("installed role");
    expect(heijunka(["role", "ls"]).stdout.split("\n").filter(Boolean).length).toBe(STARTER_ROLE_NAMES.length + 1);
  }, 60_000);
});
