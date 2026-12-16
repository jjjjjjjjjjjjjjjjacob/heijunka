import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STARTER_ROLE_NAMES } from "../src/assets.ts";
import { USER_ID } from "../src/core/identity.ts";
import type { Project } from "../src/core/paths.ts";
import { renderPlist } from "../src/launchd/launchd.ts";
import { type MailContext, resolveRecipient, send } from "../src/mail/mail.ts";
import { attachCommandFor, tmuxName } from "../src/pin/pin.ts";
import { installStarterRoles } from "../src/roles/roles.ts";
import { addSchedule, cronToCalendar, listSchedules, removeSchedule, ScheduleError } from "../src/schedule/schedule.ts";
import { openDb } from "../src/store/db.ts";
import { acquireLock, getInstance, listLocks, updateInstance } from "../src/store/repo.ts";
import { watchOnce, type WatchState } from "../src/cli/watch.ts";
import { wakeFor } from "../src/mail/mail.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
let project: Project;
let env: Record<string, string>;

beforeEach(() => {
  home = tempHome();
  mkdirSync(join(home.dir, "config"), { recursive: true });
  writeFileSync(join(home.dir, "config", "policy.yaml"), "router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\n");
  installStarterRoles(STARTER_ROLE_NAMES, { env: home.env });
  const root = join(home.dir, "repo");
  mkdirSync(root, { recursive: true });
  project = { key: "repo-1", slug: "repo", root, dir: join(root, ".agents", "heijunka") };
  env = { ...home.env, HEIJUNKA_BIN: "true", HEIJUNKA_LAUNCH_AGENTS_DIR: join(home.dir, "agents"), HEIJUNKA_NO_LAUNCHCTL: "1" };
});
afterEach(() => home.cleanup());

const ctx = (id = USER_ID): MailContext => ({
  db: openDb(join(home.dir, "state", "hub.db")),
  project,
  env,
  me: { id, harness: null, sessionId: null, mode: id === USER_ID ? "user" : "heijunka", depth: 0, threadId: null, isolation: null },
});

describe("cron to launchd", () => {
  test("fields, lists, ranges, steps and Sunday as 7", () => {
    expect(cronToCalendar("30 9 * * 1-5")).toEqual([1, 2, 3, 4, 5].map((d) => ({ Minute: 30, Hour: 9, Weekday: d })));
    expect(cronToCalendar("*/20 * * * *")).toEqual([{ Minute: 0 }, { Minute: 20 }, { Minute: 40 }]);
    expect(cronToCalendar("0 8,17 1 * 7")).toEqual([
      { Minute: 0, Hour: 8, Day: 1, Weekday: 0 },
      { Minute: 0, Hour: 17, Day: 1, Weekday: 0 },
    ]);
    expect(cronToCalendar("* * * * *")).toEqual([{}]);
    expect(() => cronToCalendar("61 * * * *")).toThrow(ScheduleError);
    expect(() => cronToCalendar("* * *")).toThrow(/five fields/);
    expect(() => cronToCalendar("* * * * * ")).not.toThrow();
  });

  test("plist rendering escapes values", () => {
    const xml = renderPlist({ label: "ai.heijunka.schedule.x", program: ["heijunka", "send", "a & b <c>"], calendar: [{ Minute: 5 }], keepAlive: false });
    expect(xml).toContain("<string>a &amp; b &lt;c&gt;</string>");
    expect(xml).toContain("<key>Minute</key><integer>5</integer>");
  });
});

describe("schedules", () => {
  test("add writes an ai.heijunka plist that runs heijunka send; rm removes it", async () => {
    const c = ctx();
    const row = await addSchedule(c.db, project, { to: "researcher", cron: "15 9 * * 1", brief: "Summarize the week's releases." }, env);
    const xml = readFileSync(row.plist_path!, "utf8");
    expect(row.plist_path).toEndWith(`ai.heijunka.schedule.${row.id}.plist`);
    expect(xml).toContain("<string>send</string>");
    expect(xml).toContain(`<string>schedule:${row.id}</string>`);
    expect(xml).toContain(`<key>HEIJUNKA_HOME</key><string>${home.dir}</string>`);
    expect(listSchedules(c.db)).toHaveLength(1);
    expect(await removeSchedule(c.db, row.id, env)).toBe(true);
    expect(existsSync(row.plist_path!)).toBe(false);
    expect(listSchedules(c.db)).toHaveLength(0);
  });

  test("a schedule's mail goes back to the owner", () => {
    const c = ctx();
    expect(resolveRecipient(c, "schedule:abcd1234")).toBe(USER_ID);
    const sent = send(c, { to: "researcher", body: "Summarize.", from: "schedule:abcd1234", kind: "task" });
    expect(sent.message.from_id).toBe("schedule:abcd1234");
  });
});

describe("watch", () => {
  test("clears dead locks and retries stranded mail at most three times in ten minutes", async () => {
    const c = ctx();
    resolveRecipient(c, "researcher@repo");
    acquireLock(c.db, "researcher@repo", 2 ** 22 + 11, "dead-run", () => false);
    send(c, { to: "researcher@repo", body: "Find the docs." });
    const state: WatchState = { retries: new Map(), lastReverify: Date.now(), lastSample: Number.MAX_SAFE_INTEGER };
    const later = Date.now() + 20_000;
    const first = await watchOnce(c.db, env, state, later);
    expect(first.cleared).toEqual(["researcher@repo"]);
    expect(first.woke).toEqual(["researcher@repo"]);
    expect(listLocks(c.db)).toHaveLength(0);
    await watchOnce(c.db, env, state, later + 5_000);
    await watchOnce(c.db, env, state, later + 10_000);
    const fourth = await watchOnce(c.db, env, state, later + 15_000);
    expect(fourth.woke).toEqual([]);
    expect(fourth.gaveUp).toEqual(["researcher@repo"]);
    // After the window, watch tries again.
    expect((await watchOnce(c.db, env, state, later + 11 * 60_000)).woke).toEqual(["researcher@repo"]);
  });

  test("fresh mail and live chat sessions are left alone", async () => {
    const c = ctx();
    resolveRecipient(c, "orchestrator@repo");
    updateInstance(c.db, "orchestrator@repo", { mode: "pinned", pid: process.pid });
    send(c, { to: "orchestrator@repo", body: "Status?" });
    const state: WatchState = { retries: new Map(), lastReverify: Date.now(), lastSample: Number.MAX_SAFE_INTEGER };
    expect((await watchOnce(c.db, env, state, Date.now() + 60_000)).woke).toEqual([]);
    expect(wakeFor(c.db, "orchestrator@repo").action).toBe("queued");
    resolveRecipient(c, "architect@repo");
    send(c, { to: "architect@repo", body: "Plan it." });
    expect((await watchOnce(c.db, env, state)).woke).toEqual([]);
  });
});

describe("pins", () => {
  test("tmux names and attach commands only cover heijunka sessions", () => {
    expect(tmuxName("reviewer@acme-app#2")).toBe("heijunka-reviewer_acme-app_2");
    const c = ctx();
    resolveRecipient(c, "reviewer@repo");
    updateInstance(c.db, "reviewer@repo", { mode: "pinned", pin_handle: "claude-bg:abc123" });
    const inst = getInstance(c.db, "reviewer@repo")!;
    expect(attachCommandFor(inst)).toEqual(["claude", "attach", "abc123"]);
    expect(wakeFor(c.db, "reviewer@repo")).toEqual({ action: "spawn", instanceId: "reviewer@repo" });
    expect(attachCommandFor({ ...inst, pin_handle: "tmux:someone-else" })).toBeNull();
  });
});
