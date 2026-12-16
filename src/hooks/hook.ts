// `heijunka hook <event> --harness <claude|codex>`. Claude Code and Codex share one hook wire format:
// JSON on stdin (session_id, cwd, hook_event_name, ...), and JSON on stdout with
// hookSpecificOutput.additionalContext or decision/reason. The hook prints nothing when there is
// nothing to do, and it never fails the session: every error exits 0 silently.
//
// Hot path: UserPromptSubmit and PostToolUse run on every prompt and tool call. They look the
// session up by id in the store and never spawn git or ps. Only SessionStart does that work.

import { adhocInstanceId } from "../core/identity.ts";
import { paths, resolveProject } from "../core/paths.ts";
import { harnessAncestor } from "../core/procs.ts";
import { renderMail } from "../mail/render.ts";
import { type Db, openDb } from "../store/db.ts";
import {
  claimUnread,
  countUnread,
  ensureInstance,
  getInstance,
  type InstanceRow,
  instanceBySession,
  markDelivery,
  type MessageRow,
  type Priority,
  updateInstance,
  upsertProject,
} from "../store/repo.ts";

type Env = Record<string, string | undefined>;

export type HookInput = {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  source?: string;
  prompt?: string;
  stop_hook_active?: boolean;
  transcript_path?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
};

export type HookOutput = Record<string, unknown> | null;

const EVENTS: Record<string, string> = {
  "session-start": "SessionStart",
  SessionStart: "SessionStart",
  "user-prompt-submit": "UserPromptSubmit",
  UserPromptSubmit: "UserPromptSubmit",
  "post-tool-use": "PostToolUse",
  PostToolUse: "PostToolUse",
  stop: "Stop",
  Stop: "Stop",
};

export function normalizeEvent(name: string): string | null {
  return EVENTS[name] ?? null;
}

/** The heijunka instance for this hook call, or null when the session has not registered yet. */
function lookup(db: Db, harness: string, input: HookInput, env: Env): InstanceRow | null {
  if (env.HEIJUNKA_INSTANCE && (!env.HEIJUNKA_HARNESS || env.HEIJUNKA_HARNESS === harness)) {
    const inst = getInstance(db, env.HEIJUNKA_INSTANCE);
    if (inst && (!inst.harness_session_id || !input.session_id || inst.harness_session_id === input.session_id)) return inst;
  }
  return input.session_id ? instanceBySession(db, harness, input.session_id) : null;
}

/** Register the session. A heijunka run binds to HEIJUNKA_INSTANCE; any other session joins as adhoc. */
function register(db: Db, harness: string, input: HookInput, env: Env): InstanceRow | null {
  const heijunka = env.HEIJUNKA_INSTANCE && (!env.HEIJUNKA_HARNESS || env.HEIJUNKA_HARNESS === harness) ? getInstance(db, env.HEIJUNKA_INSTANCE) : null;
  if (heijunka) {
    if (input.session_id) updateInstance(db, heijunka.id, { harness_session_id: input.session_id });
    return getInstance(db, heijunka.id);
  }
  if (!input.session_id) return null;
  const project = resolveProject(input.cwd || process.cwd());
  upsertProject(db, project);
  const id = adhocInstanceId(harness, input.session_id, project);
  const ancestor = harnessAncestor();
  ensureInstance(db, {
    id,
    role: id.slice(0, id.indexOf("@")),
    project_key: project.key,
    harness,
    mode: "adhoc",
    harness_session_id: input.session_id,
    cwd: input.cwd ?? project.root,
  });
  updateInstance(db, id, { pid: ancestor?.harness === harness ? ancestor.pid : null, cwd: input.cwd ?? project.root, status: "running" });
  return getInstance(db, id);
}

function take(db: Db, inst: InstanceRow, claimer: string, priority?: Priority): MessageRow[] {
  const claimed = claimUnread(db, inst.id, claimer, { priority });
  for (const m of claimed) markDelivery(db, m.id, inst.id, "read");
  return claimed;
}

function context(event: string, text: string): HookOutput {
  return { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
}

export function handleHook(event: string, harness: string, input: HookInput, env: Env = process.env, db?: Db): HookOutput {
  const store = db ?? openDb(paths(env).db);
  const claimer = env.HEIJUNKA_RUN || `hook:${input.session_id ?? "unknown"}`;
  switch (event) {
    case "SessionStart": {
      const inst = register(store, harness, input, env);
      if (!inst) return null;
      const mail = take(store, inst, claimer);
      const note = [
        `heijunka: this session is ${inst.id}. Other agents can message it.`,
        "Use the heijunka MCP tools (send, inbox, reply, thread, status) or the `heijunka` CLI. Write agent mail in STE.",
      ];
      if (mail.length) note.push("", renderMail(mail));
      return context("SessionStart", note.join("\n"));
    }
    case "UserPromptSubmit":
    case "PostToolUse": {
      const inst = lookup(store, harness, input, env) ?? (event === "UserPromptSubmit" ? register(store, harness, input, env) : null);
      if (!inst) return null;
      const priority: Priority | undefined = event === "PostToolUse" ? "urgent" : undefined;
      if (countUnread(store, inst.id, priority) === 0) return null;
      const mail = take(store, inst, claimer, priority);
      return mail.length ? context(event, renderMail(mail)) : null;
    }
    case "Stop": {
      const inst = lookup(store, harness, input, env);
      // Never hold an adhoc session the owner started. Heijunka runs and pinned agents finish their mail.
      if (!inst || inst.mode === "adhoc") return null;
      if (countUnread(store, inst.id) === 0) return null;
      const mail = take(store, inst, claimer);
      if (!mail.length) return null;
      return { decision: "block", reason: renderMail(mail) };
    }
    default:
      return null;
  }
}

export async function hookMain(argv: string[], env: Env = process.env): Promise<number> {
  try {
    const name = argv.find((a) => !a.startsWith("--")) ?? "";
    if (name === "guard") {
      const { guardCommand } = await import("./guard.ts");
      const idx = argv.indexOf("guard");
      return await guardCommand([...argv.slice(0, idx), ...argv.slice(idx + 1)], env);
    }
    const harnessFlag = argv.indexOf("--harness");
    const harness = harnessFlag >= 0 ? (argv[harnessFlag + 1] ?? "claude") : "claude";
    const event = normalizeEvent(name);
    if (!event) return 0;
    const raw = await Bun.stdin.text();
    const input = (raw.trim() ? JSON.parse(raw) : {}) as HookInput;
    const output = handleHook(event, harness, input, env);
    if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    if (env.HEIJUNKA_DEBUG) process.stderr.write(`heijunka hook: ${(error as Error).stack ?? error}\n`);
  }
  return 0;
}
