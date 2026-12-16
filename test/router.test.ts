import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STARTER_ROLE_NAMES } from "../src/assets.ts";
import { loadPolicy, loadRole } from "../src/core/config.ts";
import { DEFAULT_POLICY } from "../src/core/defaults.ts";
import { USER_ID } from "../src/core/identity.ts";
import type { Project } from "../src/core/paths.ts";
import type { Policy, Role } from "../src/core/schema.ts";
import type { MailContext } from "../src/mail/mail.ts";
import { codexAgentsBlock, PSTACK_PRIMARY, sheetFor, syncSheets, upsertBlock } from "../src/pstack/pstack.ts";
import { availabilityFrom, clampProfile, keywordRole, namesFable } from "../src/router/policy.ts";
import { recallMemory, routeBrief } from "../src/router/route.ts";
import { sendRouted } from "../src/router/send.ts";
import { installStarterRoles } from "../src/roles/roles.ts";
import { writeMemory } from "../src/memory/memory.ts";
import { openDb } from "../src/store/db.ts";
import { acquireLock, getMessage } from "../src/store/repo.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
let project: Project;
// Router off: no Jev, no Haiku. Tests must not call the network.
const OFFLINE = "router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\n";

beforeEach(() => {
  home = tempHome();
  mkdirSync(join(home.dir, "config"), { recursive: true });
  writeFileSync(join(home.dir, "config", "policy.yaml"), OFFLINE);
  installStarterRoles(STARTER_ROLE_NAMES, { env: home.env });
  const root = join(home.dir, "repo");
  mkdirSync(root, { recursive: true });
  project = { key: "repo-1", slug: "repo", root, dir: join(root, ".agents", "heijunka") };
});
afterEach(() => home.cleanup());

const role = (over: Partial<Role>): Role => ({
  name: "r",
  job: "Do things.",
  anti_jobs: [],
  sandbox: "read-only",
  isolation: "in-place",
  mode: "ephemeral",
  profiles: [{ harness: "claude", model: "opus", effort: ["medium", "xhigh"] }],
  skills: { primary: [], deny: [] },
  consumers: [],
  status: "active",
  ...over,
});

describe("policy clamp", () => {
  test("effort clamps into the profile range; a bad profile index falls back to 0", () => {
    const c = clampProfile(DEFAULT_POLICY, role({}), { profileIndex: 4, effort: "max" });
    expect(c).toMatchObject({ profileIndex: 0, harness: "claude", model: "claude-opus-5-5", effort: "xhigh" });
    expect(c.notes.join(" ")).toMatch(/profile 4/);
    expect(clampProfile(DEFAULT_POLICY, role({}), { effort: "low" }).effort).toBe("medium");
  });

  test("Fable runs only when a role, the task or the policy names it", () => {
    const policyDefaultFable: Policy = { ...DEFAULT_POLICY, models: { ...DEFAULT_POLICY.models, default: { harness: "claude", model: "fable", effort: "high" } } };
    // A role that lists Fable named it.
    expect(clampProfile(DEFAULT_POLICY, role({ profiles: [{ harness: "claude", model: "fable", effort: "high" }] }), {}).modelAlias).toBe("fable");
    expect(namesFable("Use Fable for this one.")).toBe(true);
    expect(clampProfile(DEFAULT_POLICY, role({}), { fableNamed: true })).toMatchObject({ modelAlias: "fable", model: "claude-fable-5-2" });
    const codexRole = role({ profiles: [{ harness: "codex", model: "astra", effort: "high" }] });
    expect(clampProfile(DEFAULT_POLICY, codexRole, { fableNamed: true }).modelAlias).toBe("astra");
    expect(namesFable("A fabled bug.")).toBe(false);
    expect(policyDefaultFable.models.fable).toBe("explicit_only");
  });

  test("an unavailable sol falls back to astra; an unavailable astra falls back by the table", () => {
    const sol = role({ profiles: [{ harness: "codex", model: "sol", effort: "high" }] });
    const noSol = availabilityFrom([{ harness: "codex", model: "gpt-6-sol", ok: 0 }]);
    expect(clampProfile(DEFAULT_POLICY, sol, {}, noSol)).toMatchObject({ harness: "codex", modelAlias: "astra" });
    const astra = role({ profiles: [{ harness: "codex", model: "astra", effort: "high" }] });
    const noAstra = availabilityFrom([{ harness: "codex", model: "gpt-6-astra", ok: 0 }]);
    // The table maps astra to Fable: the fallback stays explicit-only, so it lands on opus.
    const fell = clampProfile(DEFAULT_POLICY, astra, {}, noAstra);
    expect(fell.harness).toBe("claude");
  });

  test("keyword fallback finds the obvious owner", () => {
    const roles = STARTER_ROLE_NAMES.map((n) => loadRole(n, { env: home.env }).value);
    expect(keywordRole("Review the diff and give a verdict", roles)?.role).toBe("reviewer");
    expect(keywordRole("Design the system interfaces and write a plan", roles)?.role).toBe("architect");
  });
});

describe("routing offline (Jev and Haiku down)", () => {
  test("auto routing still returns a valid, clamped decision", async () => {
    const db = openDb(join(home.dir, "state", "hub.db"));
    const policy = loadPolicy({ project, env: home.env }).value;
    const d = await routeBrief({ db, project, policy, brief: "Run the simulators and local builds with infrastructure CLIs.", env: home.env });
    expect(d.source).toBe("defaults");
    expect(d.role).toBe("operator");
    expect(d.harness).toBe("codex");
    const unclear = await routeBrief({ db, project, policy, brief: "Hmm.", env: home.env });
    expect(unclear.role).toBe("orchestrator");
    const explicit = await routeBrief({ db, project, policy, brief: "Anything.", role: "reviewer", effort: "max", env: home.env });
    expect(explicit).toMatchObject({ role: "reviewer", source: "explicit", effort: "xhigh" });
  });

  test("sendRouted to auto stores the route on the message", async () => {
    const db = openDb(join(home.dir, "state", "hub.db"));
    const ctx: MailContext = {
      db,
      project,
      env: home.env,
      me: { id: USER_ID, harness: null, sessionId: null, mode: "user", depth: 0, threadId: null, isolation: null },
    };
    const result = await sendRouted(ctx, { to: "auto", body: "Review the diff and give a verdict.", kind: "task" });
    expect(result.recipient).toBe("reviewer@repo");
    const stored = JSON.parse(getMessage(db, result.message.id)!.route!);
    expect(stored).toMatchObject({ role: "reviewer", harness: "claude" });
    // A busy recipient: triage is off with Haiku down, so mail is batched normally.
    acquireLock(db, "reviewer@repo", process.pid, "run");
    const busy = await sendRouted(ctx, { to: "reviewer@repo", body: "Also check the tests." });
    expect(busy.triage).toBeNull();
    expect(busy.wake.action).toBe("queued");
  });

  test("recall inlines small memory without a model call", async () => {
    const db = openDb(join(home.dir, "state", "hub.db"));
    const policy = loadPolicy({ project, env: home.env }).value;
    writeMemory(db, { id: "backend@repo", role: "backend" }, project, { name: "ports", description: "Agent ports.", body: "Agents use port 8090." }, home.env);
    const recalled = await recallMemory({ db, policy, project, role: "backend", mail: "Start the dev server.", env: home.env });
    expect(recalled.map((e) => e.name)).toEqual(["ports"]);
    expect(await recallMemory({ db, policy, project, role: "frontend", mail: "x", env: home.env })).toEqual([]);
  });
});

describe("pstack sheet", () => {
  test("follows policy with official cursor/plugins format: no Fable unless allowed, never Haiku", () => {
    const sheet = sheetFor("claude", DEFAULT_POLICY);
    expect(sheet).toContain("# defaults: 3");
    expect(sheet).toContain("https://github.com/cursor/plugins/tree/main/pstack");
    expect(sheet).toContain("bug-fix: opus xhigh");
    expect(sheet).not.toMatch(/fable|haiku/);
    expect(sheet).toContain("thermos reviewers: opus xhigh\nno-comments reviewer: opus xhigh\n");
    const allowed = sheetFor("claude", { ...DEFAULT_POLICY, models: { ...DEFAULT_POLICY.models, fable: "allowed" } });
    expect(allowed).toContain("bug-fix: fable high");
    expect(sheetFor("codex", DEFAULT_POLICY)).toContain("swarm workers: gpt-6-astra");
    expect(sheetFor("codex", DEFAULT_POLICY, { solAvailable: false })).toContain("arena runners: gpt-6-astra\n");
    expect(sheetFor("agy", DEFAULT_POLICY)).toContain("bug-fix: pro");
    expect(sheetFor("agy", DEFAULT_POLICY)).toContain("arena runners: inherit, pro");
    expect(sheetFor("opencode", DEFAULT_POLICY)).toContain("bug-fix: inherit-parent");
    expect(sheetFor("pi", DEFAULT_POLICY)).toContain("bug-fix: inherit-parent");
    expect(PSTACK_PRIMARY.orchestrator).toContain("poteto-mode");
  });

  test("sync writes sheets (including ~/.claude/rules/pstack-models.md) and one managed AGENTS.md block, idempotently", () => {
    const env = {
      ...home.env,
      CLAUDE_CONFIG_DIR: join(home.dir, "claude"),
      CODEX_HOME: join(home.dir, "codex"),
      AGY_CONFIG_DIR: join(home.dir, "agy"),
      OPENCODE_CONFIG_DIR: join(home.dir, "opencode"),
      PI_CONFIG_DIR: join(home.dir, "pi"),
    };
    mkdirSync(env.CODEX_HOME, { recursive: true });
    writeFileSync(join(env.CODEX_HOME, "AGENTS.md"), "# My rules\n\nBe kind.\n");
    expect(syncSheets(DEFAULT_POLICY, { env, includeAgy: true, includeOptional: true }).every((r) => r.changed)).toBe(true);
    expect(syncSheets(DEFAULT_POLICY, { env, includeAgy: true, includeOptional: true }).every((r) => !r.changed)).toBe(true);
    expect(readFileSync(join(env.CLAUDE_CONFIG_DIR, "rules", "pstack-models.md"), "utf8")).toContain("bug-fix: opus xhigh");
    expect(readFileSync(join(env.AGY_CONFIG_DIR, "pstack-models.md"), "utf8")).toContain("bug-fix: pro");
    expect(readFileSync(join(env.OPENCODE_CONFIG_DIR, "pstack-models.md"), "utf8")).toContain("bug-fix: inherit-parent");
    expect(readFileSync(join(env.PI_CONFIG_DIR, "pstack-models.md"), "utf8")).toContain("bug-fix: inherit-parent");
    const agents = readFileSync(join(env.CODEX_HOME, "AGENTS.md"), "utf8");
    expect(agents).toStartWith("# My rules\n\nBe kind.\n");
    expect(agents.match(/heijunka:pstack-models start/g)).toHaveLength(1);
    expect(upsertBlock(agents, codexAgentsBlock(sheetFor("codex", DEFAULT_POLICY)))).toBe(agents);
  });
});
