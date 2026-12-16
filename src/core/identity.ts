// Who is calling heijunka? A heijunka-spawned run carries HEIJUNKA_INSTANCE. A session the owner started
// by hand is identified by its harness session id and joins the mesh as an adhoc instance.
// A plain terminal is the owner: "user".

import { adhocRole } from "./ids.ts";
import type { Project } from "./paths.ts";

type Env = Record<string, string | undefined>;

export const USER_ID = "user";

export type Identity = {
  id: string;
  harness: string | null;
  sessionId: string | null;
  mode: "heijunka" | "adhoc" | "user";
  depth: number;
  threadId: string | null;
  isolation: string | null;
};

/**
 * The innermost harness session in this process tree. Codex wins when both are present: a
 * Codex run started from a Claude session inherits CLAUDE_CODE_SESSION_ID. The reverse
 * nesting is rare, and heijunka scrubs both variables from the runs it spawns.
 */
export function harnessSession(env: Env = process.env): { harness: string; sessionId: string } | null {
  if (env.CODEX_THREAD_ID) return { harness: "codex", sessionId: env.CODEX_THREAD_ID };
  if (env.CLAUDE_CODE_SESSION_ID) return { harness: "claude", sessionId: env.CLAUDE_CODE_SESSION_ID };
  return null;
}

export function adhocInstanceId(harness: string, sessionId: string, project: Project): string {
  return `${adhocRole(harness, sessionId)}@${project.slug}`;
}

export function currentIdentity(project: Project, env: Env = process.env): Identity {
  const session = harnessSession(env);
  const depth = Number(env.HEIJUNKA_DEPTH ?? 0) || 0;
  const threadId = env.HEIJUNKA_THREAD || null;
  const isolation = env.HEIJUNKA_ISOLATION || null;
  // A heijunka run's own harness process. A harness started inside that run (for example a Codex
  // run that a heijunka Claude agent starts by hand) has a different innermost harness.
  if (env.HEIJUNKA_INSTANCE && (!session || !env.HEIJUNKA_HARNESS || session.harness === env.HEIJUNKA_HARNESS)) {
    return {
      id: env.HEIJUNKA_INSTANCE,
      harness: env.HEIJUNKA_HARNESS ?? session?.harness ?? null,
      sessionId: session?.sessionId ?? null,
      mode: "heijunka",
      depth,
      threadId,
      isolation,
    };
  }
  if (session) {
    return {
      id: adhocInstanceId(session.harness, session.sessionId, project),
      harness: session.harness,
      sessionId: session.sessionId,
      mode: "adhoc",
      depth: 0,
      threadId: null,
      isolation,
    };
  }
  return { id: USER_ID, harness: null, sessionId: null, mode: "user", depth: 0, threadId: null, isolation };
}

/** Variables that identify a harness session. Heijunka removes them from the runs it spawns. */
export const HARNESS_SESSION_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_BRIDGE_SESSION_ID",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID",
  "CODEX_CI",
  "CODEX_SANDBOX",
  "CODEX_SANDBOX_NETWORK_DISABLED",
];
