// `heijunka e2e roundtrip`: the first-slice acceptance test, against the real Claude and Codex CLIs.
// It runs in a temp HEIJUNKA_HOME and a temp git repo, so it never touches real heijunka state.
//
//   A. A Claude session sends to a Codex agent. Codex wakes, replies through the heijunka MCP tool,
//      and the reply reaches the Claude session through its UserPromptSubmit hook.
//   B. The reverse: a Codex session sends to a Claude agent, and the reply reaches the Codex
//      session through its hook.
//   C. Agent to agent with a reverse wake: the owner asks the Claude agent to message the Codex
//      agent. The Codex reply wakes the Claude agent again, which resumes its saved session.

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARNESS_SESSION_VARS } from "../core/identity.ts";
import { selfCommand } from "../core/self.ts";
import { lintSte } from "../core/ste-lint.ts";
import { openDb } from "../store/db.ts";
import type { MessageRow } from "../store/repo.ts";
import { parseArgs } from "./args.ts";

type Env = Record<string, string>;

const ROLE = (name: string, harness: string, model: string, effort: string) => `name: ${name}
job: Answer short questions from other agents in one line.
voice: Direct.
anti_jobs: [change files]
sandbox: read-only
isolation: in-place
profiles:
  - { harness: ${harness}, model: ${model}, effort: ${effort} }
consumers: [e2e]
`;

const ROLE_MD = `Answer the question in your mail. Use the heijunka MCP tool \`reply\` with the message id.
Keep the reply to one short sentence. Then stop.`;

function baseEnv(home: string): Env {
  const env: Env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || HARNESS_SESSION_VARS.includes(k) || k.startsWith("HEIJUNKA_")) continue;
    env[k] = v;
  }
  env.HEIJUNKA_HOME = home;
  if (process.env.HEIJUNKA_BIN) env.HEIJUNKA_BIN = process.env.HEIJUNKA_BIN;
  return env;
}

async function heijunka(args: string[], options: { env: Env; cwd: string; input?: string }): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(selfCommand(...args), {
    cwd: options.cwd,
    env: options.env,
    stdin: options.input !== undefined ? new Blob([options.input]) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

async function waitFor<T>(what: string, timeoutMs: number, check: () => T | null | undefined): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await Bun.sleep(1000);
  }
  throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${what}`);
}

export async function e2eCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["claude-model", "codex-model", "timeout", "orchestrator-harness"]);
  if (args.positional[0] === "memory") return memoryE2e(args);
  if (args.positional[0] === "route") return routeE2e(args);
  if (args.positional[0] === "orchestrate") return orchestrateE2e(args);
  if (args.positional[0] === "ask") return askE2e(args);
  if (args.positional[0] === "schedule") return scheduleE2e(args);
  if (args.positional[0] === "pin") return pinE2e(args);
  if (args.positional[0] !== "roundtrip") {
    process.stderr.write("usage: heijunka e2e roundtrip|memory|route|orchestrate|ask|schedule|pin [--keep] [--orchestrator-harness claude|codex] [--claude-model opus] [--codex-model luna] [--timeout 300]\n");
    return 2;
  }
  const claudeModel = (args.flags["claude-model"] as string) || "opus";
  const codexModel = (args.flags["codex-model"] as string) || "luna";
  const timeoutMs = (Number(args.flags.timeout) || 300) * 1000;

  const root = realpathSync(mkdtempSync(join(tmpdir(), "heijunka-e2e-")));
  const home = join(root, "home");
  const repo = join(root, "proj");
  mkdirSync(join(home, "config", "roles"), { recursive: true });
  mkdirSync(repo, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
  writeFileSync(join(home, "config", "roles", "claude-peer.yaml"), ROLE("claude-peer", "claude", claudeModel, "low"));
  writeFileSync(join(home, "config", "roles", "claude-peer.md"), ROLE_MD);
  writeFileSync(join(home, "config", "roles", "codex-peer.yaml"), ROLE("codex-peer", "codex", codexModel, "low"));
  writeFileSync(join(home, "config", "roles", "codex-peer.md"), ROLE_MD);
  const env = baseEnv(home);
  const slug = "proj";
  const log = (line: string) => process.stdout.write(`${line}\n`);
  log(`e2e: HEIJUNKA_HOME=${home} repo=${repo}`);

  const db = openDb(join(home, "state", "hub.db"));
  const messages = (where: string, ...params: string[]) =>
    db.query<MessageRow, string[]>(`SELECT * FROM messages WHERE ${where} ORDER BY id`).all(...params);
  const failures: string[] = [];
  const steCheck = (rows: MessageRow[], label: string) => {
    for (const row of rows) {
      const findings = lintSte(row.body);
      if (findings.length) failures.push(`${label}: reply ${row.id} has STE findings: ${findings.map((f) => f.rule).join(", ")}`);
    }
  };

  try {
    // A. Claude session -> Codex agent -> reply drained by the Claude hook.
    const claudeSession = crypto.randomUUID();
    const claudeEnv = { ...env, CLAUDE_CODE_SESSION_ID: claudeSession };
    const hookInput = (session: string, event: string) => JSON.stringify({ session_id: session, cwd: repo, hook_event_name: event });
    await heijunka(["hook", "SessionStart", "--harness", "claude"], { env: claudeEnv, cwd: repo, input: hookInput(claudeSession, "SessionStart") });
    const sendA = await heijunka(["send", `codex-peer@${slug}`, "What is 2 plus 3? Reply with the number only."], { env: claudeEnv, cwd: repo });
    log(`A. send: ${sendA.stdout.trim() || sendA.stderr.trim()}`);
    const sentA = messages("to_id = ?1", `codex-peer@${slug}`).at(-1);
    if (!sentA) throw new Error("A: the send did not store a message");
    const replyA = await waitFor("A: the Codex reply", timeoutMs, () =>
      messages("thread_id = ?1 AND from_id = ?2", sentA.thread_id, `codex-peer@${slug}`).at(0),
    );
    log(`A. codex-peer ${replyA.kind}: ${replyA.body.trim()}`);
    if (replyA.kind !== "reply") failures.push(`A: Codex answered with kind "${replyA.kind}", not an MCP reply`);
    steCheck([replyA], "A");
    const drainA = await heijunka(["hook", "UserPromptSubmit", "--harness", "claude"], { env: claudeEnv, cwd: repo, input: hookInput(claudeSession, "UserPromptSubmit") });
    const ctxA = (JSON.parse(drainA.stdout || "{}") as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? "";
    if (!ctxA.includes(replyA.id) || !/5|five/i.test(ctxA)) failures.push(`A: the Claude hook output does not carry the reply: ${drainA.stdout.slice(0, 300)}`);
    else log("A. pass: the reply reached the Claude session context");

    // B. Codex session -> Claude agent -> reply drained by the Codex hook.
    const codexSession = crypto.randomUUID();
    const codexEnv = { ...env, CODEX_THREAD_ID: codexSession };
    await heijunka(["hook", "SessionStart", "--harness", "codex"], { env: codexEnv, cwd: repo, input: hookInput(codexSession, "SessionStart") });
    const sendB = await heijunka(["send", `claude-peer@${slug}`, "What is 4 plus 4? Reply with the number only."], { env: codexEnv, cwd: repo });
    log(`B. send: ${sendB.stdout.trim() || sendB.stderr.trim()}`);
    const sentB = messages("to_id = ?1", `claude-peer@${slug}`).at(-1);
    if (!sentB) throw new Error("B: the send did not store a message");
    const replyB = await waitFor("B: the Claude reply", timeoutMs, () =>
      messages("thread_id = ?1 AND from_id = ?2", sentB.thread_id, `claude-peer@${slug}`).at(0),
    );
    log(`B. claude-peer ${replyB.kind}: ${replyB.body.trim()}`);
    if (replyB.kind !== "reply") failures.push(`B: Claude answered with kind "${replyB.kind}", not an MCP reply`);
    steCheck([replyB], "B");
    const drainB = await heijunka(["hook", "UserPromptSubmit", "--harness", "codex"], { env: codexEnv, cwd: repo, input: hookInput(codexSession, "UserPromptSubmit") });
    const ctxB = (JSON.parse(drainB.stdout || "{}") as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? "";
    if (!ctxB.includes(replyB.id) || !/8|eight/i.test(ctxB)) failures.push(`B: the Codex hook output does not carry the reply: ${drainB.stdout.slice(0, 300)}`);
    else log("B. pass: the reply reached the Codex session context");

    // C. Agent to agent, with a reverse wake of the Claude agent.
    const sendC = await heijunka(
      ["send", `claude-peer@${slug}`, `Use the heijunka send tool to ask codex-peer@${slug} this question: What is 6 times 7? Then stop.`, "--kind", "task", "--new-thread"],
      { env, cwd: repo },
    );
    log(`C. send: ${sendC.stdout.trim() || sendC.stderr.trim()}`);
    const askC = await waitFor("C: claude-peer to message codex-peer", timeoutMs, () =>
      messages("from_id = ?1 AND to_id = ?2", `claude-peer@${slug}`, `codex-peer@${slug}`).at(0),
    );
    log(`C. claude-peer -> codex-peer: ${askC.body.trim()}`);
    const replyC = await waitFor("C: the Codex reply to claude-peer", timeoutMs, () =>
      messages("thread_id = ?1 AND from_id = ?2 AND to_id = ?3", askC.thread_id, `codex-peer@${slug}`, `claude-peer@${slug}`).at(0),
    );
    log(`C. codex-peer -> claude-peer: ${replyC.body.trim()}`);
    if (!/42|forty-two/i.test(replyC.body)) failures.push(`C: the Codex reply does not say 42: ${replyC.body}`);
    steCheck(replyC.kind === "reply" ? [replyC] : [], "C");
    await waitFor("C: claude-peer to read the reply in a resumed run", timeoutMs, () =>
      db
        .query<{ state: string }, [string, string]>("SELECT state FROM deliveries WHERE message_id = ?1 AND recipient_id = ?2")
        .get(replyC.id, `claude-peer@${slug}`)?.state === "done" || null,
    );
    const resumed = db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM instances WHERE id = ?1 AND harness_session_id IS NOT NULL")
      .get(`claude-peer@${slug}`);
    if (!resumed?.n) failures.push("C: claude-peer has no saved session id");
    else log("C. pass: the Codex reply woke claude-peer, which resumed its saved session");
  } catch (error) {
    failures.push((error as Error).message);
  } finally {
    db.close();
    if (!args.flags.keep && failures.length === 0) rmSync(root, { recursive: true, force: true });
  }

  if (failures.length) {
    process.stdout.write(`\ne2e roundtrip FAILED (state kept in ${root}):\n${failures.map((f) => `- ${f}`).join("\n")}\n`);
    return 1;
  }
  process.stdout.write("\ne2e roundtrip passed: Claude -> Codex, Codex -> Claude, and agent-to-agent reverse wake.\n");
  return 0;
}

/**
 * `heijunka e2e memory`: an agent writes a memory, heijunka drops its session, and a fresh run of the
 * same role recalls the memory from the index. Runs once per harness.
 */
async function memoryE2e(args: ReturnType<typeof parseArgs>): Promise<number> {
  const claudeModel = (args.flags["claude-model"] as string) || "opus";
  const codexModel = (args.flags["codex-model"] as string) || "luna";
  const timeoutMs = (Number(args.flags.timeout) || 300) * 1000;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "heijunka-e2e-mem-")));
  const home = join(root, "home");
  const repo = join(root, "proj");
  mkdirSync(join(home, "config", "roles"), { recursive: true });
  mkdirSync(repo, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
  const md = "Do the task in your mail. Use the heijunka MCP tools. Reply with the heijunka MCP tool `reply`. Then stop.";
  writeFileSync(join(home, "config", "roles", "claude-peer.yaml"), ROLE("claude-peer", "claude", claudeModel, "low"));
  writeFileSync(join(home, "config", "roles", "claude-peer.md"), md);
  writeFileSync(join(home, "config", "roles", "codex-peer.yaml"), ROLE("codex-peer", "codex", codexModel, "low"));
  writeFileSync(join(home, "config", "roles", "codex-peer.md"), md);
  const env = baseEnv(home);
  const log = (line: string) => process.stdout.write(`${line}\n`);
  log(`e2e memory: HEIJUNKA_HOME=${home} repo=${repo}`);
  const db = openDb(join(home, "state", "hub.db"));
  const failures: string[] = [];
  const answerTo = (id: string) =>
    db.query<MessageRow, [string]>("SELECT * FROM messages WHERE parent_id = ?1 ORDER BY id").get(id);
  try {
    for (const [role, color] of [["claude-peer", "teal"], ["codex-peer", "amber"]] as const) {
      const to = `${role}@proj`;
      await heijunka(
        ["send", to, `Save a heijunka memory with the memory_write tool. Name: favorite-color. Description: The favorite color of the team. Body: The favorite color is ${color}. Then reply: saved.`, "--kind", "task"],
        { env, cwd: repo },
      );
      const first = db.query<MessageRow, [string]>("SELECT * FROM messages WHERE to_id = ?1 ORDER BY id DESC").get(to)!;
      const saved = await waitFor(`${role}: the save reply`, timeoutMs, () => answerTo(first.id));
      log(`${role}: ${saved.body.trim()}`);
      const file = join(home, "config", "memory", "projects");
      const found = Bun.spawnSync(["grep", "-rl", color, file], { stdout: "pipe" }).stdout.toString().trim();
      if (!found.endsWith("favorite-color.md")) {
        failures.push(`${role}: no memory file with "${color}" under ${file}`);
        continue;
      }
      log(`${role}: wrote ${found}`);
      // Wait for the runner to finish, then drop the session so the next run starts fresh.
      await waitFor(`${role}: the runner to exit`, timeoutMs, () =>
        db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM locks WHERE instance_id = ?1").get(to)?.n === 0 || null,
      );
      db.query("UPDATE instances SET harness_session_id = NULL WHERE id = ?1").run(to);
      await heijunka(["send", to, "What is the favorite color of the team? Look in your heijunka memory. Reply with the color only.", "--new-thread"], { env, cwd: repo });
      const second = db.query<MessageRow, [string]>("SELECT * FROM messages WHERE to_id = ?1 ORDER BY id DESC").get(to)!;
      const recalled = await waitFor(`${role}: the recall reply`, timeoutMs, () => answerTo(second.id));
      log(`${role}: recall -> ${recalled.body.trim()}`);
      if (!recalled.body.toLowerCase().includes(color)) failures.push(`${role}: a fresh session did not recall "${color}"`);
      else log(`${role}: pass`);
    }
  } catch (error) {
    failures.push((error as Error).message);
  } finally {
    db.close();
    if (!args.flags.keep && failures.length === 0) rmSync(root, { recursive: true, force: true });
  }
  if (failures.length) {
    process.stdout.write(`\ne2e memory FAILED (state kept in ${root}):\n${failures.map((f) => `- ${f}`).join("\n")}\n`);
    return 1;
  }
  process.stdout.write("\ne2e memory passed: both harnesses wrote memory and recalled it in a fresh session.\n");
  return 0;
}

/**
 * `heijunka e2e route`: an unaddressed brief goes through Jev, Haiku and the clamp, and the spawned
 * run uses the routed harness, model and effort. Uses the starter roles.
 */
async function routeE2e(args: ReturnType<typeof parseArgs>): Promise<number> {
  const timeoutMs = (Number(args.flags.timeout) || 300) * 1000;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "heijunka-e2e-route-")));
  const home = join(root, "home");
  const repo = join(root, "proj");
  mkdirSync(repo, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
  const env = baseEnv(home);
  const log = (line: string) => process.stdout.write(`${line}\n`);
  const failures: string[] = [];
  await heijunka(["role", "install"], { env, cwd: repo });
  log(`e2e route: HEIJUNKA_HOME=${home}`);
  const sent = await heijunka(["send", "auto", "Run the shell command `echo heijunka-route-ok` and reply with its output.", "--kind", "task", "--json"], { env, cwd: repo });
  const db = openDb(join(home, "state", "hub.db"));
  try {
    const parsed = JSON.parse(sent.stdout) as { recipient: string; route: { role: string; harness: string; model: string; effort: string } };
    const route = parsed.route;
    log(`routed to ${parsed.recipient}: ${route.harness}/${route.model} @${route.effort}`);
    if (route.role !== "operator" || route.harness !== "codex") failures.push(`expected operator on codex, got ${route.role} on ${route.harness}`);
    const runDir = await waitFor("the run directory", timeoutMs, () => {
      const row = db
        .query<{ data: string }, []>("SELECT 1 AS data FROM instances WHERE harness_session_id IS NOT NULL")
        .get();
      if (!row) return null;
      const runs = Bun.spawnSync(["ls", "-t", join(home, "state", "runs")], { stdout: "pipe" }).stdout.toString().split("\n").filter(Boolean);
      return runs.map((r) => join(home, "state", "runs", r)).find((d) => Bun.file(join(d, "command.json")).size > 0) ?? null;
    });
    const command = JSON.parse(readFileSync(join(runDir, "command.json"), "utf8")) as string[];
    const model = command[command.indexOf("-m") + 1];
    const effort = command.find((a) => a.startsWith("model_reasoning_effort="));
    log(`spawned: -m ${model} ${effort}`);
    if (model !== route.model) failures.push(`spawned model ${model}, routed ${route.model}`);
    if (effort !== `model_reasoning_effort=${JSON.stringify(route.effort)}`) failures.push(`spawned ${effort}, routed effort ${route.effort}`);
    const answer = await waitFor("the operator reply", timeoutMs, () =>
      db.query<MessageRow, []>("SELECT * FROM messages WHERE from_id LIKE 'operator@%' ORDER BY id").get(),
    );
    log(`operator ${answer.kind}: ${answer.body.trim()}`);
    if (!answer.body.includes("heijunka-route-ok")) failures.push(`the reply lacks heijunka-route-ok: ${answer.body}`);
  } catch (error) {
    failures.push((error as Error).message);
  } finally {
    db.close();
    if (!args.flags.keep && failures.length === 0) rmSync(root, { recursive: true, force: true });
  }
  if (failures.length) {
    process.stdout.write(`\ne2e route FAILED (state kept in ${root}):\n${failures.map((f) => `- ${f}`).join("\n")}\n`);
    return 1;
  }
  process.stdout.write("\ne2e route passed: an unaddressed brief reached the operator on Codex with the routed model and effort.\n");
  return 0;
}

const MATH_JS = `export function add(a, b) {
  return a - b;
}
`;
const MATH_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { add } from "./math.js";

test("add sums two numbers", () => {
  assert.equal(add(2, 3), 5);
});
`;

/**
 * `heijunka e2e orchestrate`: the sub-plan 05 acceptance scenario. The owner asks the orchestrator
 * for a small fix. The orchestrator hands a contracted task to backend, backend fixes it in a
 * worktree and completes it with evidence, a reviewer on the other harness passes it, the task
 * closes, and the orchestrator reports the branch to the owner.
 */
async function orchestrateE2e(args: ReturnType<typeof parseArgs>): Promise<number> {
  const timeoutMs = (Number(args.flags.timeout) || 900) * 1000;
  const orchHarness = (args.flags["orchestrator-harness"] as string) || "claude";
  const root = realpathSync(mkdtempSync(join(tmpdir(), "heijunka-e2e-orch-")));
  const home = join(root, "home");
  const repo = join(root, "calc");
  mkdirSync(join(repo, ".agents", "heijunka"), { recursive: true });
  const git = (...a: string[]) => Bun.spawnSync(["git", "-C", repo, ...a], { stdout: "pipe", stderr: "pipe" });
  git("init", "-q");
  git("config", "user.email", "e2e@heijunka");
  git("config", "user.name", "heijunka e2e");
  writeFileSync(join(repo, "math.js"), MATH_JS);
  writeFileSync(join(repo, "math.test.mjs"), MATH_TEST);
  writeFileSync(join(repo, "package.json"), `{ "type": "module", "scripts": { "test": "node --test" } }\n`);
  // Low effort keeps the scenario fast. The orchestrator runs on the harness under test.
  const orchProfile = orchHarness === "codex" ? "{ harness: codex, model: astra, effort: low }" : "{ harness: claude, model: opus, effort: low }";
  writeFileSync(
    join(repo, ".agents", "heijunka", "heijunka.yaml"),
    `roles:
  orchestrator: { profiles: [${orchProfile}] }
  backend: { profiles: [{ harness: claude, model: opus, effort: low }] }
  reviewer: { profiles: [{ harness: claude, model: opus, effort: low }, { harness: codex, model: astra, effort: low }] }
`,
  );
  git("add", ".");
  git("commit", "-qm", "calc with a bug");
  const baseBranch = git("rev-parse", "--abbrev-ref", "HEAD").stdout.toString().trim();
  const env = baseEnv(home);
  const log = (line: string) => process.stdout.write(`${line}\n`);
  const failures: string[] = [];
  await heijunka(["role", "install"], { env, cwd: repo });
  log(`e2e orchestrate (${orchHarness} orchestrator): HEIJUNKA_HOME=${home} repo=${repo}`);
  const goal =
    "The add function in math.js returns the wrong result. Get it fixed by the right role. The fix is done when npm test passes. Ask for the test output and the diff as evidence. When the task closes, send me the branch name.";
  const sent = await heijunka(["send", "orchestrator", goal, "--kind", "task", "--no-route"], { env, cwd: repo });
  log(`owner -> orchestrator: ${sent.stdout.trim() || sent.stderr.trim()}`);
  const db = openDb(join(home, "state", "hub.db"));
  type T = {
    id: string;
    owner_id: string;
    verifier_id: string | null;
    status: string;
    branch: string | null;
    worktree_path: string | null;
    evidence: string;
    verdict: string | null;
    closed_at: number | null;
  };
  try {
    const task = await waitFor("the orchestrator to create a task", timeoutMs, () => db.query<T, []>("SELECT * FROM tasks ORDER BY id").get());
    log(`task ${task.id}: owner ${task.owner_id}, ${task.branch ?? "in place"}`);
    if (!task.owner_id.startsWith("backend@")) failures.push(`the owner is ${task.owner_id}, not backend`);
    if (!task.branch) failures.push("the task has no worktree branch");
    const closed = await waitFor("the task to close", timeoutMs, () => {
      const t = db.query<T, [string]>("SELECT * FROM tasks WHERE id = ?1").get(task.id);
      if (t && (t.status === "escalated" || t.status === "failed")) throw new Error(`the task ended ${t.status}: ${t.verdict}`);
      return t?.status === "closed" ? t : null;
    });
    log(`closed: verifier ${closed.verifier_id}, verdict ${closed.verdict?.split("\n")[0]}`);
    const kinds = (JSON.parse(closed.evidence) as { kind: string }[]).map((e) => e.kind);
    if (!kinds.includes("test-output") || !kinds.includes("diff")) failures.push(`evidence kinds: ${kinds.join(", ")}`);
    const verifier = db.query<{ harness: string }, [string]>("SELECT harness FROM instances WHERE id = ?1").get(closed.verifier_id ?? "");
    const owner = db.query<{ harness: string }, [string]>("SELECT harness FROM instances WHERE id = ?1").get(closed.owner_id);
    log(`owner harness ${owner?.harness}, verifier harness ${verifier?.harness}`);
    if (!verifier || verifier.harness === owner?.harness) failures.push("the verifier did not run on the other harness");
    const fixed = git("show", `${closed.branch}:math.js`).stdout.toString();
    if (!/a\s*\+\s*b/.test(fixed)) failures.push(`the branch does not hold the fix:\n${fixed}`);
    if (readFileSync(join(repo, "math.js"), "utf8") !== MATH_JS) failures.push("the shared checkout changed");
    if (git("rev-parse", "--abbrev-ref", "HEAD").stdout.toString().trim() !== baseBranch) failures.push("the shared checkout switched branches");
    // The report must come after the close, not the status note the orchestrator sends at the start.
    const report = await waitFor("the orchestrator to report the branch after the close", timeoutMs, () =>
      db
        .query<MessageRow, [string, number]>(
          "SELECT * FROM messages WHERE to_id = 'user' AND from_id LIKE 'orchestrator@%' AND body LIKE ?1 AND created_at >= ?2 ORDER BY id",
        )
        .get(`%${closed.branch}%`, closed.closed_at ?? 0),
    );
    log(`orchestrator -> owner: ${report.body.trim().split("\n").slice(0, 3).join(" / ")}`);
  } catch (error) {
    failures.push((error as Error).message);
  } finally {
    db.close();
    if (!args.flags.keep && failures.length === 0) rmSync(root, { recursive: true, force: true });
  }
  if (failures.length) {
    process.stdout.write(`\ne2e orchestrate FAILED (state kept in ${root}):\n${failures.map((f) => `- ${f}`).join("\n")}\n`);
    return 1;
  }
  process.stdout.write(`\ne2e orchestrate passed (${orchHarness} orchestrator): contracted task, worktree, cross-harness verifier, closed, branch reported.\n`);
  return 0;
}

/**
 * `heijunka e2e ask`: an agent asks the owner a question with the ask_user tool. The question
 * reaches the owner inbox, the orchestrator inbox and a notification (logged to a file here).
 * `heijunka answer` resumes the agent, which uses the answer.
 */
async function askE2e(args: ReturnType<typeof parseArgs>): Promise<number> {
  const timeoutMs = (Number(args.flags.timeout) || 300) * 1000;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "heijunka-e2e-ask-")));
  const home = join(root, "home");
  const repo = join(root, "proj");
  mkdirSync(join(home, "config", "roles"), { recursive: true });
  mkdirSync(repo, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
  writeFileSync(join(home, "config", "roles", "claude-peer.yaml"), ROLE("claude-peer", "claude", (args.flags["claude-model"] as string) || "opus", "low"));
  writeFileSync(
    join(home, "config", "roles", "claude-peer.md"),
    "Do the task in your mail. When the task says to ask the owner, use the heijunka MCP tool `ask_user`, then stop. When an answer arrives, finish the task.",
  );
  const env = { ...baseEnv(home), HEIJUNKA_NOTIFY_LOG: join(root, "notify.jsonl") };
  await heijunka(["role", "install", "orchestrator"], { env, cwd: repo });
  const log = (line: string) => process.stdout.write(`${line}\n`);
  log(`e2e ask: HEIJUNKA_HOME=${home}`);
  const failures: string[] = [];
  await heijunka(["send", "claude-peer@proj", "Ask the owner which color the button must use. When you get the answer, reply to me with the color only.", "--kind", "task"], { env, cwd: repo });
  const db = openDb(join(home, "state", "hub.db"));
  try {
    const question = await waitFor("the ask_user question", timeoutMs, () =>
      db.query<MessageRow, []>("SELECT * FROM messages WHERE kind = 'ask_user' AND to_id = 'user'").get(),
    );
    log(`question ${question.id}: ${question.body.trim()}`);
    const copy = db.query<MessageRow, [string]>("SELECT * FROM messages WHERE subject = ?1").get(`ask:${question.id}`);
    if (!copy?.to_id.startsWith("orchestrator@")) failures.push("no copy in the orchestrator inbox");
    const notified = Bun.file(join(root, "notify.jsonl")).size > 0 ? readFileSync(join(root, "notify.jsonl"), "utf8") : "";
    if (!notified.includes(question.from_id)) failures.push("no notification for the question");
    const status = await waitFor("the asker to wait for the owner", timeoutMs, () =>
      db.query<{ status: string }, []>("SELECT status FROM instances WHERE id = 'claude-peer@proj' AND status = 'waiting_user'").get(),
    );
    log(`asker status: ${status.status}`);
    const asked = await heijunka(["ask"], { env, cwd: repo });
    if (!asked.stdout.includes(question.id)) failures.push("heijunka ask does not list the question");
    const answered = await heijunka(["answer", question.id.slice(-8), "Teal."], { env, cwd: repo });
    log(`answer: ${answered.stdout.trim() || answered.stderr.trim()}`);
    const final = await waitFor("the asker to use the answer", timeoutMs, () =>
      db
        .query<MessageRow, [number]>("SELECT * FROM messages WHERE from_id = 'claude-peer@proj' AND to_id = 'user' AND kind != 'ask_user' AND created_at > ?1 ORDER BY id")
        .get(question.created_at),
    );
    log(`asker -> owner: ${final.body.trim()}`);
    if (!/teal/i.test(final.body)) failures.push(`the final reply lacks the answer: ${final.body}`);
  } catch (error) {
    failures.push((error as Error).message);
  } finally {
    db.close();
    if (!args.flags.keep && failures.length === 0) rmSync(root, { recursive: true, force: true });
  }
  if (failures.length) {
    process.stdout.write(`\ne2e ask FAILED (state kept in ${root}):\n${failures.map((f) => `- ${f}`).join("\n")}\n`);
    return 1;
  }
  process.stdout.write("\ne2e ask passed: the question reached every channel, and heijunka answer resumed the agent.\n");
  return 0;
}

/**
 * `heijunka e2e schedule`: a real launchd schedule one minute ahead fires `heijunka send`. The schedule
 * uses --no-wake, so no model runs. The launch agent is removed at the end.
 */
async function scheduleE2e(args: ReturnType<typeof parseArgs>): Promise<number> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "heijunka-e2e-sched-")));
  const home = join(root, "home");
  const repo = join(root, "proj");
  mkdirSync(repo, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
  const env = baseEnv(home);
  const log = (line: string) => process.stdout.write(`${line}\n`);
  const failures: string[] = [];
  await heijunka(["role", "install", "researcher"], { env, cwd: repo });
  const at = new Date(Date.now() + (new Date().getSeconds() > 50 ? 120_000 : 60_000));
  const cron = `${at.getMinutes()} ${at.getHours()} * * *`;
  const added = await heijunka(["schedule", "add", "researcher", cron, "--brief", "Scheduled check: list new releases.", "--no-wake"], { env, cwd: repo });
  log(`e2e schedule (${cron}): ${added.stdout.trim() || added.stderr.trim()}`);
  const id = /schedule (\w+):/.exec(added.stdout)?.[1];
  const db = openDb(join(home, "state", "hub.db"));
  try {
    if (!id) throw new Error("heijunka schedule add failed");
    const fired = await waitFor("the schedule to fire", 150_000, () =>
      db.query<MessageRow, [string]>("SELECT * FROM messages WHERE from_id = ?1").get(`schedule:${id}`),
    );
    log(`fired at ${new Date(fired.created_at).toISOString().slice(11, 19)}: ${fired.from_id} -> ${fired.to_id}: ${fired.body}`);
    if (new Date(fired.created_at).getMinutes() !== at.getMinutes()) failures.push("the schedule fired at the wrong minute");
  } catch (error) {
    failures.push((error as Error).message);
  } finally {
    if (id) await heijunka(["schedule", "rm", id], { env, cwd: repo });
    db.close();
    if (!args.flags.keep && failures.length === 0) rmSync(root, { recursive: true, force: true });
  }
  if (failures.length) {
    process.stdout.write(`\ne2e schedule FAILED (state kept in ${root}):\n${failures.map((f) => `- ${f}`).join("\n")}\n`);
    return 1;
  }
  process.stdout.write("\ne2e schedule passed: launchd fired heijunka send at the set minute; the agent is removed.\n");
  return 0;
}

/**
 * `heijunka e2e pin`: a pinned Claude agent (background session) gets a second message while it
 * works on the first, and its Stop hook makes it handle the second before it stops. Then a
 * pinned Codex agent (tmux) gets mail through `codex queue`. Claude needs a trusted folder,
 * so the test repo lives under ~/.cache/heijunka-e2e; the Codex TUI runs in /private/tmp, a
 * folder this machine's Codex trusts.
 */
async function pinE2e(args: ReturnType<typeof parseArgs>): Promise<number> {
  const timeoutMs = (Number(args.flags.timeout) || 300) * 1000;
  const { homedir } = await import("node:os");
  mkdirSync(join(homedir(), ".cache", "heijunka-e2e"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(homedir(), ".cache", "heijunka-e2e", "pin-")));
  const home = join(root, "home");
  const repo = join(root, "proj");
  mkdirSync(join(home, "config", "roles"), { recursive: true });
  mkdirSync(repo, { recursive: true });
  // Not a git repo: Claude trusts a plain folder under the trusted home, not a new git root.
  const md = "Do each task in your mail. Answer each message with the heijunka MCP tool `reply`. Then stop.";
  writeFileSync(join(home, "config", "roles", "claude-peer.yaml"), ROLE("claude-peer", "claude", "opus", "low"));
  writeFileSync(join(home, "config", "roles", "claude-peer.md"), md);
  writeFileSync(join(home, "config", "roles", "codex-peer.yaml"), ROLE("codex-peer", "codex", (args.flags["codex-model"] as string) || "luna", "low"));
  writeFileSync(join(home, "config", "roles", "codex-peer.md"), md);
  const env = baseEnv(home);
  const log = (line: string) => process.stdout.write(`${line}\n`);
  const failures: string[] = [];
  const db = openDb(join(home, "state", "hub.db"));
  const replyTo = (id: string) => db.query<MessageRow, [string]>("SELECT * FROM messages WHERE parent_id = ?1 ORDER BY id").get(id);
  const lastTo = (to: string) => db.query<MessageRow, [string]>("SELECT * FROM messages WHERE to_id = ?1 ORDER BY id DESC").get(to)!;
  try {
    // Claude: pin, then two messages; the second arrives while the first runs.
    const pinned = await heijunka(["pin", "claude-peer@proj"], { env, cwd: repo });
    log(`claude pin: ${pinned.stdout.trim() || pinned.stderr.trim()}`);
    if (pinned.code !== 0) throw new Error("heijunka pin failed for Claude");
    await Bun.sleep(15_000);
    await heijunka(["send", "claude-peer@proj", "Run the shell command `sleep 30`. Then reply with: first.", "--kind", "task", "--no-route"], { env, cwd: repo });
    const first = lastTo("claude-peer@proj");
    await waitFor("the pinned session to start the first task", 60_000, () =>
      db.query<{ state: string }, [string]>("SELECT state FROM deliveries WHERE message_id = ?1").get(first.id)?.state !== "unread" || null,
    );
    await Bun.sleep(8_000);
    await heijunka(["send", "claude-peer@proj", "Reply with: second.", "--no-route"], { env, cwd: repo });
    const second = lastTo("claude-peer@proj");
    const a = await waitFor("the reply to the first task", timeoutMs, () => replyTo(first.id));
    const b = await waitFor("the reply to the second message", timeoutMs, () => replyTo(second.id));
    log(`claude replies: "${a.body.trim()}", then "${b.body.trim()}"`);
    const audits = Bun.spawnSync(["sh", "-c", `cat '${join(home, "state", "audit")}'/*.jsonl`], { stdout: "pipe" }).stdout.toString();
    const resumes = audits.split("\n").filter((l) => l.includes('"pin.deliver"')).length;
    log(`pin.deliver count: ${resumes} (1 = the second message rode the Stop hook in the same session)`);
    if (resumes !== 1) failures.push(`expected one stop-and-resume delivery, saw ${resumes}`);
    if (!/first/i.test(a.body) || !/second/i.test(b.body)) failures.push("the pinned Claude replies are wrong");
    await heijunka(["unpin", "claude-peer@proj"], { env, cwd: repo });

    // Codex: pin in tmux, deliver through codex queue.
    const tmpCtx = { env, cwd: "/private/tmp" };
    const cpin = await heijunka(["pin", "codex-peer@tmp"], tmpCtx);
    log(`codex pin: ${cpin.stdout.trim() || cpin.stderr.trim()}`);
    if (cpin.code !== 0) throw new Error("heijunka pin failed for Codex");
    await Bun.sleep(12_000);
    await heijunka(["send", "codex-peer@tmp", "Reply with: queued-pin-ok.", "--no-route"], tmpCtx);
    const cmsg = lastTo("codex-peer@tmp");
    const creply = await waitFor("the pinned Codex reply", timeoutMs, () => replyTo(cmsg.id));
    log(`codex reply: "${creply.body.trim()}"`);
    if (!/queued-pin-ok/i.test(creply.body)) failures.push("the pinned Codex reply is wrong");
    await heijunka(["unpin", "codex-peer@tmp"], tmpCtx);
  } catch (error) {
    failures.push((error as Error).message);
    await heijunka(["unpin", "claude-peer@proj"], { env, cwd: repo });
    await heijunka(["unpin", "codex-peer@tmp"], { env, cwd: "/private/tmp" });
  } finally {
    // Remove the background sessions heijunka started for this test.
    for (const id of Bun.spawnSync(["sh", "-c", `cat '${join(home, "state", "audit")}'/*.jsonl`], { stdout: "pipe" })
      .stdout.toString()
      .match(/claude-bg:(\w+)/g) ?? []) {
      Bun.spawnSync(["claude", "rm", id.slice("claude-bg:".length)], { stdout: "ignore", stderr: "ignore" });
    }
    db.close();
    if (!args.flags.keep && failures.length === 0) rmSync(root, { recursive: true, force: true });
  }
  if (failures.length) {
    process.stdout.write(`\ne2e pin FAILED (state kept in ${root}):\n${failures.map((f) => `- ${f}`).join("\n")}\n`);
    return 1;
  }
  process.stdout.write("\ne2e pin passed: a pinned Claude agent handled mid-session mail before it stopped; a pinned Codex agent got mail through codex queue.\n");
  return 0;
}
