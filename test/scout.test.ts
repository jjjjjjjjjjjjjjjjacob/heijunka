// Scout: secrets (env override and an injected `security`, never the real keychain), the four
// connectors on fixtures from the documented response shapes, the signal store's dedupe, the
// batch send to the scout, and the launchd schedule in a temp agents dir.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STARTER_ROLE_NAMES } from "../src/assets.ts";
import type { Project } from "../src/core/paths.ts";
import { DEFAULT_SCOUT } from "../src/core/schema.ts";
import { getSecret, listSecrets, removeSecret, type SecretRun, secretEnvVar, setSecret } from "../src/core/secrets.ts";
import { loadPolicy } from "../src/core/config.ts";
import { type MailContext, reply } from "../src/mail/mail.ts";
import { installStarterRoles } from "../src/roles/roles.ts";
import { batchBody, runScout, scheduleScout, scoutStatus, unscheduleScout } from "../src/scout/scout.ts";
import { github, htmlUrl } from "../src/scout/sources/github.ts";
import { issuesUrl, sentry } from "../src/scout/sources/sentry.ts";
import { posthog } from "../src/scout/sources/posthog.ts";
import { x } from "../src/scout/sources/x.ts";
import { getCursor, listCursors } from "../src/scout/store.ts";
import { openDb } from "../src/store/db.ts";
import { getMessage } from "../src/store/repo.ts";
import { type Call, FULL, fixtureDeps, NOW } from "./fixtures/scout/deps.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
let env: Record<string, string>;
let project: Project;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  home = tempHome();
  // Some core helpers (audit, selfCommand) read process.env. Point them at the temp home too.
  for (const key of ["HEIJUNKA_HOME", "HEIJUNKA_BIN", "HEIJUNKA_NO_KEYCHAIN"]) saved[key] = process.env[key];
  process.env.HEIJUNKA_HOME = home.dir;
  process.env.HEIJUNKA_BIN = "true";
  process.env.HEIJUNKA_NO_KEYCHAIN = "1";
  mkdirSync(join(home.dir, "config"), { recursive: true });
  writeFileSync(join(home.dir, "config", "policy.yaml"), "router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\n");
  const root = join(home.dir, "repo");
  mkdirSync(root, { recursive: true });
  project = { key: "repo-1", slug: "repo", root, dir: join(root, ".agents", "heijunka") };
  env = {
    ...home.env,
    HEIJUNKA_BIN: "true",
    HEIJUNKA_NO_KEYCHAIN: "1",
    HEIJUNKA_LAUNCH_AGENTS_DIR: join(home.dir, "agents"),
    HEIJUNKA_NO_LAUNCHCTL: "1",
  };
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  home.cleanup();
});

const ctx = (): MailContext => ({
  db: openDb(join(home.dir, "state", "hub.db")),
  project,
  env,
  me: { id: "user", harness: null, sessionId: null, mode: "user", depth: 0, threadId: null, isolation: null },
});

describe("secrets", () => {
  test("the env override wins; with the keychain off a missing secret is null", () => {
    expect(secretEnvVar("posthog")).toBe("HEIJUNKA_SECRET_POSTHOG");
    expect(getSecret("posthog", { env: { ...env, HEIJUNKA_SECRET_POSTHOG: "phx_1" } })).toBe("phx_1");
    expect(getSecret("posthog", { env })).toBeNull();
    expect(() => getSecret("Bad Name", { env })).toThrow(/Bad secret name/);
  });

  test("set, rm and ls call security with argv and keep names only", () => {
    const calls: string[][] = [];
    const fake: SecretRun = (cmd) => {
      calls.push(cmd);
      return { code: 0, stdout: cmd[1] === "find-generic-password" ? "tok-123\n" : "", stderr: "" };
    };
    setSecret("sentry", "tok-123", { env, run: fake });
    expect(calls[0]).toEqual(["security", "add-generic-password", "-U", "-s", "heijunka", "-a", "sentry", "-w", "tok-123"]);
    const names = readFileSync(join(home.dir, "config", "secret-names.json"), "utf8");
    expect(names).toContain("sentry");
    expect(names).not.toContain("tok-123");
    expect(getSecret("sentry", { env: { ...env, HEIJUNKA_NO_KEYCHAIN: "" }, run: fake })).toBe("tok-123");
    expect(listSecrets({ ...env, HEIJUNKA_SECRET_X: "abc" })).toEqual([
      { name: "sentry", source: "keychain" },
      { name: "x", source: "env" },
    ]);
    expect(removeSecret("sentry", { env, run: fake })).toBe(true);
    expect(calls.at(-1)).toEqual(["security", "delete-generic-password", "-s", "heijunka", "-a", "sentry"]);
    expect(listSecrets(env)).toEqual([]);
    expect(() => setSecret("sentry", "", { env, run: fake })).toThrow(/empty/);
    expect(() => setSecret("sentry", "v", { env })).toThrow(/keychain is off/);
  });
});

describe("connectors on fixtures", () => {
  test("github: participating notifications and failed runs after the cursor", async () => {
    const cmds: string[][] = [];
    const deps = fixtureDeps({ cmds });
    expect(github.missing(FULL, deps)).toBeNull();
    expect(github.missing({ ...FULL, github: { notifications: false, repos: [] } }, deps)).toMatch(/empty/);
    expect(github.missing(FULL, { ...deps, which: () => null })).toMatch(/gh is not on PATH/);
    const r = await github.fetch(FULL, "2026-10-13T00:00:00Z", deps);
    expect(cmds[0]).toEqual(["gh", "api", "notifications", "--paginate", "--slurp", "-X", "GET", "-f", "since=2026-10-13T00:00:00.000Z", "-f", "all=false"]);
    expect(cmds[1]).toContain("acme/app");
    expect(r.cursor).toBe(NOW.toISOString());
    expect(r.signals.map((s) => [s.kind, s.url])).toEqual([
      ["pr_review", "https://github.com/acme/app/pull/21"],
      ["mention", "https://github.com/acme/app/issues/88"],
      ["ci_failure", "https://github.com/acme/app"],
      ["ci_failure", "https://github.com/acme/app/actions/runs/18233001"],
    ]);
    expect(r.signals[0]!.external_id).toBe("notification:26250232373@2026-10-13T09:59:02Z");
    expect(htmlUrl("https://api.github.com/repos/o/r/commits/abc123", "x")).toBe("https://github.com/o/r/commit/abc123");
  });

  test("sentry: new and regressed issues with the bearer token", async () => {
    const calls: Call[] = [];
    const deps = fixtureDeps({ calls });
    expect(sentry.missing(DEFAULT_SCOUT, deps)).toMatch(/org is empty/);
    expect(sentry.missing(FULL, fixtureDeps({ secrets: {} }))).toMatch(/secret set sentry/);
    const r = await sentry.fetch(FULL, "2026-10-13T09:00:00.000Z", deps);
    expect(calls[0]!.headers!.Authorization).toBe("Bearer s-token");
    expect(new URL(calls[0]!.url).searchParams.get("query")).toBe("is:unresolved firstSeen:>2026-10-13T09:00:00");
    expect(new URL(calls[0]!.url).searchParams.get("project")).toBe("-1");
    expect(r.signals.map((s) => [s.kind, s.external_id, s.url])).toEqual([
      ["error_new", "new:6012345678", "https://acme.sentry.io/issues/6012345678/"],
      ["error_regressed", "regressed:5999000111", "https://acme.sentry.io/issues/5999000111/"],
    ]);
    expect(r.signals[0]!.title).toStartWith("APP-3K: TypeError");
    const scoped = new URL(issuesUrl({ ...FULL, sentry: { ...FULL.sentry, projects: ["4501", "web"] } }, "is:regressed"));
    expect(scoped.searchParams.getAll("project")).toEqual(["4501"]);
    expect(scoped.searchParams.get("query")).toBe("is:regressed project:[web]");
  });

  test("posthog: firing alerts and error issues first seen after the cursor", async () => {
    const calls: Call[] = [];
    const deps = fixtureDeps({ calls });
    expect(posthog.missing(DEFAULT_SCOUT, deps)).toMatch(/project_id is empty/);
    const r = await posthog.fetch(FULL, "2026-10-13T00:00:00Z", deps);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/projects/123/alerts/", "/api/environments/123/error_tracking/issues/"]);
    expect(calls[0]!.headers!.Authorization).toBe("Bearer p-token");
    expect(r.signals.map((s) => [s.kind, s.title])).toEqual([
      ["alert", "Alert firing: Signups dropped below 20/hour"],
      ["error_new", "ReferenceError"],
    ]);
    expect(r.signals[0]!.url).toBe("https://us.posthog.com/project/123/insights/AbC123xy?alert_id=0192a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b");
  });

  test("x: resolves the username, uses start_time first and since_id after", async () => {
    const calls: Call[] = [];
    const deps = fixtureDeps({ calls });
    expect(x.missing(DEFAULT_SCOUT, deps)).toMatch(/empty/);
    const r = await x.fetch(FULL, null, deps);
    expect(new URL(calls[0]!.url).pathname).toBe("/2/users/by/username/acmeapp");
    const mentions = new URL(calls[1]!.url);
    expect(mentions.pathname).toBe("/2/users/1580000000000000000/mentions");
    expect(mentions.searchParams.get("start_time")).toBe("2026-10-12T10:00:00Z");
    expect(r.cursor).toBe("1845000000000000002");
    expect(r.signals[0]).toMatchObject({ kind: "mention", external_id: "1845000000000000002", url: "https://x.com/devperson/status/1845000000000000002" });
    calls.length = 0;
    await x.fetch({ ...FULL, x: { user_id: "42", username: "" } }, r.cursor, deps);
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).searchParams.get("since_id")).toBe("1845000000000000002");
  });
});

describe("scout run", () => {
  test("all four sources reach the scout in one batch; a second run sends none", async () => {
    installStarterRoles(STARTER_ROLE_NAMES, { env });
    const c = ctx();
    const first = await runScout({ ctx: c, config: FULL, deps: fixtureDeps(), noWake: true });
    expect(first.outcomes.map((o) => [o.source, o.status, o.new])).toEqual([
      ["github", "ok", 4],
      ["sentry", "ok", 2],
      ["posthog", "ok", 2],
      ["x", "ok", 2],
    ]);
    expect(first.signals).toHaveLength(10);
    expect(first.message!.to).toBe("scout@repo");
    expect(first.wake).toBe("queued (wake skipped)");
    const msg = getMessage(c.db, first.message!.id)!;
    expect(msg.from_id).toStartWith("scout:");
    expect(msg.kind).toBe("message");
    expect(msg.body).toContain(`Scout batch ${first.batchId}: 10 new signals from github, sentry, posthog, x.`);
    for (const s of first.signals) {
      expect(msg.body).toContain(s.id!);
      if (s.url) expect(msg.body).toContain(s.url);
    }
    expect(getCursor(c.db, "x")).toBe("1845000000000000002");
    expect(listCursors(c.db)).toHaveLength(4);

    const second = await runScout({ ctx: c, config: FULL, deps: fixtureDeps(), noWake: true });
    expect(second.signals).toHaveLength(0);
    expect(second.message).toBeNull();
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM messages").get()!.n).toBe(1);

    // The scout's reply to the batch goes to the orchestrator.
    const scoutCtx: MailContext = { ...c, me: { id: "scout@repo", harness: "fake", sessionId: null, mode: "heijunka", depth: 1, threadId: msg.thread_id, isolation: null } };
    const brief = reply(scoutCtx, msg.id, "Scout brief: the profile screen crashes on Android.");
    expect(brief.recipient).toBe("orchestrator@repo");
  });

  test("an unconfigured or failing source never fails the run", async () => {
    installStarterRoles(STARTER_ROLE_NAMES, { env });
    const c = ctx();
    const onlyGithub = await runScout({ ctx: c, config: { ...DEFAULT_SCOUT, github: FULL.github }, deps: fixtureDeps({ secrets: {} }), noWake: true });
    expect(onlyGithub.outcomes.map((o) => o.status)).toEqual(["ok", "not configured", "not configured", "not configured"]);
    expect(onlyGithub.signals).toHaveLength(4);

    const broken = await runScout({ ctx: c, config: FULL, deps: fixtureDeps({ fail: "sentry" }), noWake: true });
    expect(broken.outcomes.find((o) => o.source === "sentry")).toMatchObject({ status: "error" });
    expect(broken.outcomes.find((o) => o.source === "x")).toMatchObject({ status: "ok", new: 2 });
    // The failing source keeps its cursor, so its next run starts at the same place.
    expect(getCursor(c.db, "sentry")).toBeNull();
    const status = scoutStatus(c.db, FULL, fixtureDeps(), env);
    expect(status.find((s) => s.source === "sentry")!.lastStatus).toMatch(/^error: HTTP 500/);
    expect(status.find((s) => s.source === "x")).toMatchObject({ configured: true, cursor: "1845000000000000002", lastNew: 2 });
  });

  test("a dry run prints the batch, stores nothing and keeps the cursors", async () => {
    const c = ctx();
    // No scout role is installed: a dry run does not need it.
    const dry = await runScout({ ctx: c, config: FULL, deps: fixtureDeps(), dryRun: true });
    expect(dry.signals).toHaveLength(10);
    expect(dry.message).toBeNull();
    expect(listCursors(c.db)).toHaveLength(0);
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM scout_signals").get()!.n).toBe(0);
    expect(batchBody("b1", dry.signals)).toContain("https://github.com/acme/app/pull/21");
    // A live run without the scout role fails before it stores anything.
    await expect(runScout({ ctx: c, config: FULL, deps: fixtureDeps(), noWake: true })).rejects.toThrow(/heijunka init --roles scout/);
    expect(c.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM scout_signals").get()!.n).toBe(0);
  });

  test("the scout config has defaults and merges from policy.yaml", () => {
    const policy = loadPolicy({ env }).value;
    expect(policy.scout).toEqual(DEFAULT_SCOUT);
    writeFileSync(join(home.dir, "config", "policy.yaml"), "scout:\n  sentry: { org: acme }\n");
    const merged = loadPolicy({ env }).value.scout;
    expect(merged.sentry).toEqual({ host: "https://sentry.io", org: "acme", projects: [] });
    expect(merged.schedule).toBe("*/30 * * * *");
  });
});

describe("scout schedule", () => {
  test("schedule writes ai.heijunka.scout running scout run; unschedule removes it", async () => {
    const r = await scheduleScout(project, "*/30 * * * *", env);
    expect(r.file).toBe(join(home.dir, "agents", "ai.heijunka.scout.plist"));
    expect(r.entries).toBe(2);
    const xml = readFileSync(r.file, "utf8");
    expect(xml).toContain("<string>scout</string>\n    <string>run</string>");
    expect(xml).toContain(`<key>HEIJUNKA_HOME</key><string>${home.dir}</string>`);
    expect(xml).not.toContain("HEIJUNKA_SECRET");
    expect(await unscheduleScout(env)).toBe(true);
    expect(existsSync(r.file)).toBe(false);
    expect(await unscheduleScout(env)).toBe(false);
  });
});
