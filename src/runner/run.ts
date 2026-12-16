// The runner: one process per woken instance. It holds the instance lock, claims the inbox,
// runs the harness with the role prompt, posts the final answer to senders that got no reply,
// and repeats while new mail arrives. It never runs twice for one instance at a time.

import { existsSync, mkdirSync } from "node:fs";
import { resolveRunner } from "../adapters/runners.ts";
import type { Sandbox } from "../adapters/types.ts";
import { audit } from "../core/audit.ts";
import { loadPolicy, loadRole } from "../core/config.ts";
import { launchProfile } from "../core/profile.ts";
import { HARNESS_SESSION_VARS } from "../core/identity.ts";
import { ulid } from "../core/ids.ts";
import { paths, type Project } from "../core/paths.ts";
import { selfCommand } from "../core/self.ts";
import { takeLock, takeRunSlot } from "../locks.ts";
import { deliverPinned } from "../pin/pin.ts";
import { DOWNWARD, type MailContext, renderMail, send } from "../mail/mail.ts";
import { type Db, openDb } from "../store/db.ts";
import {
  claimedBy,
  claimUnread,
  countUnread,
  getInstance,
  getMessage,
  getProject,
  type InstanceRow,
  type MessageKind,
  type MessageRow,
  markDelivery,
  sentSince,
  updateInstance,
} from "../store/repo.ts";
import { drainQueue, performWake } from "./launch.ts";
import { harnessEnv } from "./auth.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { PSTACK_PRIMARY } from "../pstack/pstack.ts";
import { getTask, keepTaskLeases, recordVerdict, startTask, TASK_LEASE_BEAT_MS, taskRef } from "../tasks/tasks.ts";
import { consolidateMemory, recallMemory, type RouteDecision } from "../router/route.ts";
import { isScoutSender, NO_ACTION } from "../scout/address.ts";

type Env = Record<string, string | undefined>;

/** Kinds that expect an answer. Heijunka posts the run's final text back only for these. */
const ANSWER_EXPECTED: MessageKind[] = ["task", "message", "ask_user"];

/** Senders that are heijunka itself, not agents. They get no posted result. */
const SYSTEM_SENDERS = new Set(["heijunka", "heijunka-triage"]);

const HEIJUNKA_ENV_PASSTHROUGH = [
  "HEIJUNKA_HOME",
  "HEIJUNKA_CONFIG_HOME",
  "HEIJUNKA_STATE_HOME",
  "HEIJUNKA_BIN",
  "HEIJUNKA_REPO",
  "HEIJUNKA_RUN_TIMEOUT_MS",
  "HEIJUNKA_RUN_IDLE_TIMEOUT_MS",
  "HEIJUNKA_DEBUG",
  "HEIJUNKA_NOTIFY_LOG",
  "HEIJUNKA_NO_NOTIFY",
  // Set by the owner for a session (sub-plan 17): the program a new task joins, and this hub's label.
  "HEIJUNKA_PROGRAM",
  "HEIJUNKA_WORKSTREAM",
  "HEIJUNKA_HOST_LABEL",
  "PATH",
  "HOME",
];

export type RunnerReport = { instanceId: string; rounds: number; skipped?: string; errors: string[] };

export async function runInstance(
  instanceId: string,
  options: { runId?: string; env?: Env; db?: Db; maxRounds?: number; timeoutMs?: number } = {},
): Promise<RunnerReport> {
  const env = options.env ?? process.env;
  const db = options.db ?? openDb(paths(env).db);
  const report: RunnerReport = { instanceId, rounds: 0, errors: [] };
  const inst = getInstance(db, instanceId);
  if (!inst) return { ...report, skipped: "unknown instance" };
  if (inst.mode === "adhoc") return { ...report, skipped: "adhoc sessions read mail through hooks" };
  const projectRow = inst.project_key ? getProject(db, inst.project_key) : null;
  if (!projectRow) return { ...report, skipped: "instance has no project" };
  const project: Project = { key: projectRow.key, slug: projectRow.slug, root: projectRow.root, dir: `${projectRow.root}/.agents/heijunka` };

  // A pinned agent keeps its own session. The runner only hands it the mail.
  if (inst.mode === "pinned" && inst.pin_handle) {
    const lock = takeLock(db, instanceId, options.runId ?? null);
    if (!lock) return { ...report, skipped: "another runner holds the lock" };
    try {
      const outcome = await deliverPinned(db, inst, project, harnessEnv(inst.harness, env, loadPolicy({ project, env }).value));
      return { ...report, skipped: `pinned: ${outcome}` };
    } catch (error) {
      return { ...report, errors: [String(error)] };
    } finally {
      lock.release();
    }
  }

  // No cap on rounds by default: a runner keeps going while it has mail (owner, 2026-11-15).
  const maxRounds = options.maxRounds ?? Number.POSITIVE_INFINITY;
  const caps = loadPolicy({ project, env }).value.limits.concurrency;
  let runId = options.runId ?? ulid();
  while (report.rounds < maxRounds) {
    const lock = takeRunSlot(db, instanceId, getInstance(db, instanceId)!.harness, runId, caps);
    if (lock === "held") return { ...report, skipped: report.rounds ? undefined : "another runner holds the lock" };
    if (lock === "full") return { ...report, skipped: "queued: the concurrency cap is full" };
    // This runner is the owner's live process: its open tasks keep their leases while it runs.
    keepTaskLeases(db);
    const beat = setInterval(() => keepTaskLeases(db), TASK_LEASE_BEAT_MS);
    try {
      while (report.rounds < maxRounds) {
        const claimed = claimUnread(db, instanceId, runId);
        if (claimed.length === 0) break;
        report.rounds++;
        const error = await runRound(db, getInstance(db, instanceId)!, project, claimed, runId, env, options.timeoutMs);
        if (error) report.errors.push(error);
        runId = ulid();
      }
    } finally {
      clearInterval(beat);
      const after = getInstance(db, instanceId);
      updateInstance(db, instanceId, { status: after?.status === "waiting_user" ? "waiting_user" : "idle", pid: null });
      lock.release();
      // A slot is free: start the oldest queued spawn.
      drainQueue(db, env);
    }
    // Mail that arrived between the last claim and the release saw a held lock and did not
    // wake anyone. Check again after the release.
    if (countUnread(db, instanceId) === 0) break;
  }
  return report;
}

async function runRound(
  db: Db,
  initial: InstanceRow,
  project: Project,
  claimed: MessageRow[],
  runId: string,
  env: Env,
  timeoutMs?: number,
): Promise<string | null> {
  let inst = initial;
  const started = Date.now();
  const runDir = paths(env).run(runId);
  mkdirSync(runDir, { recursive: true });
  for (const m of claimed) markDelivery(db, m.id, inst.id, "read");

  const role = loadRole(inst.role, { project, env }).value;
  // Re-read the role each round, so `heijunka role set` changes the next spawn. A routed message
  // carries the router's clamped choice of profile and effort; the newest one wins. A new
  // harness cannot resume the old harness's session.
  const policy = loadPolicy({ project, env }).value;
  const routed = [...claimed].reverse().find((m) => m.route);
  const route = routed?.route ? (JSON.parse(routed.route) as RouteDecision) : null;
  const launch =
    route && route.role === inst.role
      ? { harness: route.harness, model: route.model, effort: route.effort }
      : launchProfile(role, policy);
  if (launch.harness !== inst.harness || launch.model !== inst.model || launch.effort !== inst.effort) {
    const harnessChanged = launch.harness !== inst.harness;
    updateInstance(db, inst.id, {
      harness: launch.harness,
      model: launch.model,
      effort: launch.effort,
      ...(harnessChanged ? { harness_session_id: null } : {}),
    });
    audit(inst.id, "instance.profile", { instance: inst.id }, { from: [inst.harness, inst.model, inst.effort], to: launch, routed: Boolean(route) });
    inst = getInstance(db, inst.id)!;
  }
  const mailText = renderMail(claimed, { mcpOnly: inst.harness === "codex" });
  const recalled = await recallMemory({
    db,
    policy,
    project,
    role: role.name,
    mail: mailText,
    hinted: route?.memoryFiles,
    env,
    actor: inst.id,
  }).catch(() => []);
  // A route may narrow the sandbox for one run (a read-only delegation). It never widens it.
  const sandbox = (route && route.role === inst.role && route.sandbox === "read-only" ? "read-only" : role.sandbox) as Sandbox;
  const runner = resolveRunner(inst.harness, policy);
  if (!runner) return `no run adapter for harness "${inst.harness}"`;

  const threadId = claimed.at(-1)!.thread_id;
  // Work handed down runs one level deeper than its sender. A reply or a result goes back up:
  // it wakes the recipient at the depth it had when it sent the parent message.
  const depth = Math.max(
    ...claimed.map((m) => {
      if (DOWNWARD.includes(m.kind)) return m.depth + 1;
      const parent = m.parent_id ? getMessage(db, m.parent_id) : null;
      return parent ? parent.depth : m.depth;
    }),
  );
  const heijunkaVars: Record<string, string> = {
    HEIJUNKA_INSTANCE: inst.id,
    HEIJUNKA_HARNESS: inst.harness,
    HEIJUNKA_RUN: runId,
    HEIJUNKA_THREAD: threadId,
    HEIJUNKA_DEPTH: String(depth),
  };
  // The runner inherits the sender's env. Drop the sender's harness session and heijunka identity;
  // keep only the heijunka settings that every process shares. A Claude run also gets the owner's
  // sign-in when the waker had none (auth.ts).
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(harnessEnv(inst.harness, env, policy))) {
    if (v === undefined || HARNESS_SESSION_VARS.includes(k)) continue;
    if (k.startsWith("HEIJUNKA_") && !HEIJUNKA_ENV_PASSTHROUGH.includes(k)) continue;
    childEnv[k] = v;
  }
  Object.assign(childEnv, heijunkaVars);
  const mcpEnv: Record<string, string> = { ...heijunkaVars, HEIJUNKA_PROJECT_ROOT: project.root };
  for (const key of HEIJUNKA_ENV_PASSTHROUGH) if (env[key]) mcpEnv[key] = env[key]!;

  // Task mail: run in the task's worktree, and mark the owner's task in progress.
  // HEIJUNKA_ISOLATION tells the agent's own handoffs where it works. It is "in-place" only when the
  // agent owns a write task that runs in place; a read-only role's default never propagates.
  let cwd = inst.cwd ?? project.root;
  let isolation: string | null = null;
  for (const m of claimed) {
    const ref = taskRef(m.subject);
    const task = ref ? getTask(db, ref.id) : null;
    if (!task) continue;
    if (task.worktree_path && existsSync(task.worktree_path)) {
      cwd = task.worktree_path;
      isolation = "worktree";
    } else if (ref!.kind === "task" && task.owner_id === inst.id && task.isolation === "in-place" && task.sandbox !== "read-only") {
      isolation ??= "in-place";
    }
    if (ref!.kind === "task" && task.owner_id === inst.id) startTask(db, task.id, inst.id);
  }
  if (isolation) {
    childEnv.HEIJUNKA_ISOLATION = isolation;
    mcpEnv.HEIJUNKA_ISOLATION = isolation;
  }

  updateInstance(db, inst.id, { status: "running", pid: process.pid });
  audit(inst.id, "run.start", { instance: inst.id, run: runId, thread: threadId }, {
    harness: inst.harness,
    model: inst.model,
    effort: inst.effort,
    resume: Boolean(inst.harness_session_id),
    messages: claimed.map((m) => m.id),
  });

  const outcome = await runner.run({
    runId,
    runDir,
    cwd,
    instanceId: inst.id,
    model: inst.model ?? "",
    effort: inst.effort ?? "high",
    sandbox,
    systemPrompt: buildSystemPrompt({
      role,
      instanceId: inst.id,
      project,
      sandbox,
      env,
      recalled,
      extraPrimary: policy.pstack.enabled ? (PSTACK_PRIMARY[role.name] ?? []) : [],
    }),
    prompt: mailText,
    resumeSessionId: inst.harness_session_id,
    env: childEnv,
    heijunkaCommand: selfCommand(),
    mcpEnv,
    skillsDeny: role.skills.deny,
    // No wall-clock cap by default: a run that keeps working keeps running (owner, 2026-11-15).
    // HEIJUNKA_RUN_TIMEOUT_MS sets one only when someone asks for it.
    timeoutMs: timeoutMs ?? (Number(env.HEIJUNKA_RUN_TIMEOUT_MS) || 0),
    // A run is stopped only when it shows no activity for this long.
    idleTimeoutMs: Number(env.HEIJUNKA_RUN_IDLE_TIMEOUT_MS) || 30 * 60_000,
    onSession: (sessionId) => updateInstance(db, inst.id, { harness_session_id: sessionId }),
  });
  if (outcome.sessionId) updateInstance(db, inst.id, { harness_session_id: outcome.sessionId });
  audit(inst.id, "run.end", { instance: inst.id, run: runId }, {
    ok: outcome.ok,
    exitCode: outcome.exitCode,
    error: outcome.error,
    ms: Date.now() - started,
  });

  // Post the final answer to every sender that expected one and got no reply in this round.
  // That includes mail the session's hooks claimed during the run.
  const seen = new Set(claimed.map((m) => m.id));
  for (const m of claimedBy(db, inst.id, runId)) if (!seen.has(m.id)) claimed.push(m);
  const sent = sentSince(db, inst.id, started);
  const ctx: MailContext = {
    db,
    project,
    env,
    me: { id: inst.id, harness: inst.harness, sessionId: outcome.sessionId, mode: "heijunka", depth, threadId, isolation: null },
  };
  for (const m of claimed) {
    // A verifier that ended without the verdict tool: read the verdict from its first line.
    const ref = taskRef(m.subject);
    if (ref?.kind === "verify" && outcome.ok) {
      const task = getTask(db, ref.id);
      const first = outcome.finalText.trim().split("\n")[0]?.toLowerCase() ?? "";
      const verdict = first.startsWith("pass") ? "pass" : first.startsWith("fail") ? "fail" : null;
      if (task?.status === "awaiting_verification" && task.verifier_id === inst.id && verdict) {
        try {
          const r = await recordVerdict(ctx, task.id, verdict, outcome.finalText.trim().split("\n").slice(1).join("\n") || first);
          if (r.sent) performWake(r.sent.wake, { env, actor: inst.id });
        } catch (error) {
          audit(inst.id, "task.verdict_failed", { task: task.id }, { error: String(error) });
        }
      }
    }
    // A scout batch is answered by any mail the scout sent in its thread (the briefs). "No action." posts nothing.
    const answered = isScoutSender(m.from_id)
      ? sent.some((s) => s.thread_id === m.thread_id) || (outcome.ok && NO_ACTION.test(outcome.finalText.trim()))
      : sent.some((s) => s.thread_id === m.thread_id && s.to_id === m.from_id);
    if (!answered && ANSWER_EXPECTED.includes(m.kind) && !SYSTEM_SENDERS.has(m.from_id)) {
      const body = outcome.ok
        ? outcome.finalText || "(The run ended with no final text.)"
        : `The run failed: ${outcome.error ?? "unknown error"}. Run directory: ${runDir}`;
      try {
        const result = send(ctx, { to: m.from_id, body, parentId: m.id, kind: "result", skipLint: true });
        performWake(result.wake, { env, actor: inst.id });
      } catch (error) {
        audit(inst.id, "run.result_failed", { message: m.id }, { error: String(error) });
      }
    }
    markDelivery(db, m.id, inst.id, "done");
  }

  // A finished task teaches the role. Haiku writes role_project entries and files proposals.
  const tasks = claimed.filter((m) => m.kind === "task");
  if (outcome.ok && tasks.length) {
    const learned = await consolidateMemory({
      db,
      policy,
      project,
      instanceId: inst.id,
      role: role.name,
      brief: tasks.map((m) => m.body).join("\n\n"),
      result: outcome.finalText,
      sourceMessage: tasks.at(-1)!.id,
      env,
    }).catch(() => ({ written: [], proposed: [] }));
    if (learned.written.length || learned.proposed.length) audit(inst.id, "memory.consolidate", { run: runId }, learned);
  }
  return outcome.ok ? null : (outcome.error ?? "run failed");
}
