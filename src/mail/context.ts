// Build a MailContext for the current process: open the store, find the project and work out
// who the caller is.

import { adhocInstanceId, currentIdentity, type Identity } from "../core/identity.ts";
import { paths, type Project, resolveProject } from "../core/paths.ts";
import { claudeSessionForPid, harnessAncestor } from "../core/procs.ts";
import { type Db, openDb } from "../store/db.ts";
import { instanceBySession } from "../store/repo.ts";
import type { MailContext } from "./mail.ts";

type Env = Record<string, string | undefined>;

export function openContext(options: { cwd?: string; env?: Env; db?: Db; project?: Project; ancestry?: boolean } = {}): MailContext {
  const env = options.env ?? process.env;
  const db = options.db ?? openDb(paths(env).db);
  const project = options.project ?? resolveProject(options.cwd ?? env.HEIJUNKA_PROJECT_ROOT ?? process.cwd());
  let me = currentIdentity(project, env);
  if (me.mode === "user" && options.ancestry) me = identityFromAncestry(db, project, env) ?? me;
  return { db, project, me: boundIdentity(db, me), env };
}

/** A session bound to a heijunka instance (heijunka orchestrate --bind, heijunka chat) acts as that instance. */
export function boundIdentity(db: Db, me: Identity): Identity {
  if (me.mode !== "adhoc" || !me.harness || !me.sessionId) return me;
  const bound = instanceBySession(db, me.harness, me.sessionId);
  if (!bound || bound.mode === "adhoc") return me;
  return { ...me, id: bound.id, mode: "heijunka" };
}

/**
 * MCP servers and some hooks do not see the harness session variables. Walk up to the harness
 * process and map its pid to a session: Claude's session registry file, or the pid that the
 * SessionStart hook recorded for a Codex session.
 */
export function identityFromAncestry(db: Db, project: Project, env: Env = process.env): Identity | null {
  const ancestor = harnessAncestor();
  if (!ancestor) return null;
  let sessionId: string | null = null;
  if (ancestor.harness === "claude") sessionId = claudeSessionForPid(ancestor.pid, env);
  if (sessionId) {
    const bound = instanceBySession(db, ancestor.harness, sessionId);
    if (bound && bound.mode !== "adhoc") {
      return { id: bound.id, harness: ancestor.harness, sessionId, mode: "heijunka", depth: 0, threadId: null, isolation: null };
    }
  }
  if (!sessionId) {
    const row = db
      .query<{ id: string; harness_session_id: string | null }, [number, string]>(
        "SELECT id, harness_session_id FROM instances WHERE pid = ?1 AND harness = ?2 ORDER BY last_seen DESC LIMIT 1",
      )
      .get(ancestor.pid, ancestor.harness);
    if (row) {
      return {
        id: row.id,
        harness: ancestor.harness,
        sessionId: row.harness_session_id,
        mode: row.id.startsWith("adhoc-") ? "adhoc" : "heijunka",
        depth: 0,
        threadId: null,
        isolation: null,
      };
    }
    return null;
  }
  return {
    id: adhocInstanceId(ancestor.harness, sessionId, project),
    harness: ancestor.harness,
    sessionId,
    mode: "adhoc",
    depth: 0,
    threadId: null,
    isolation: null,
  };
}
