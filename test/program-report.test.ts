// Programs (sub-plan 17, tests 6 to 9): landing derivation and the git check, the pure merge, the
// report over ssh (a fake ssh runs this checkout with a second heijunka home), and the page.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { resolveProject } from "../src/core/paths.ts";
import { BOARD_COLUMNS, deriveLanding, mergeSnapshots, type ProgramView } from "../src/programs/merge.ts";
import { addTasks, createProgram, upsertWorkstream } from "../src/programs/programs.ts";
import { fetchRemoteSnapshot } from "../src/programs/remote.ts";
import { renderProgramHtml, renderProgramText } from "../src/programs/render-html.ts";
import { buildSnapshot } from "../src/programs/snapshot.ts";
import { insertLanding } from "../src/programs/store.ts";
import { type Db, openDb, openDbReadOnly } from "../src/store/db.ts";
import { MIGRATIONS } from "../src/store/migrations.ts";
import { upsertProject } from "../src/store/repo.ts";
import { decision, event, fid, HOUR, member, program, reportSeed, snapshot, T0, task, workstream } from "./fixtures/program/seed.ts";
import { tempHome } from "./helpers.ts";

const MAIN = resolve(import.meta.dir, "..", "src", "cli", "main.ts");
const FAKE_SSH = resolve(import.meta.dir, "fixtures", "fake-ssh.sh");

let home: ReturnType<typeof tempHome>;
beforeEach(() => {
  home = tempHome();
});
afterEach(() => home.cleanup());

/** A task row as a hub holds it. The thread row comes first: tasks.thread_id is a foreign key. */
function insertTask(db: Db, id: string, fields: { status?: string; branch?: string; verifiedHead?: string; projectKey?: string } = {}): void {
  db.query("INSERT INTO threads (id, created_at) VALUES (?1, 1)").run(id);
  db.query(
    `INSERT INTO tasks (id, thread_id, owner_id, brief, completion_condition, status, sandbox, branch, verified_head, verdict, project_key, created_at)
     VALUES (?1, ?1, 'backend@repo', 'Brief.', 'Done.', ?2, 'write', ?3, ?4, ?5, ?6, 1)`,
  ).run(id, fields.status ?? "open", fields.branch ?? null, fields.verifiedHead ?? null, fields.verifiedHead ? "pass: ok" : null, fields.projectKey ?? null);
}

/** A hub at schema v7, before the program tables. */
function writeV7Hub(file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const v7 = new Database(file, { create: true, strict: true });
  v7.exec("PRAGMA journal_mode = WAL");
  for (const m of MIGRATIONS.filter((m) => m.version <= 7)) v7.exec(m.sql);
  v7.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '7')");
  v7.close();
}

/** The bytes of a hub. WAL mode puts a write in hub.db-wal first, so both files count. */
const fingerprint = (file: string) => ({
  mtime: statSync(file).mtimeMs,
  bytes: [file, `${file}-wal`].map((f) => (existsSync(f) ? Bun.hash(readFileSync(f)).toString() : "none")),
});

const count = (file: string, table: string) => {
  const db = new Database(file, { readonly: true });
  try {
    return db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n;
  } finally {
    db.close();
  }
};

describe("landing derivation", () => {
  test("the newest event per state decides; the stage is the furthest state that is on; a gap warns", () => {
    // Out of order on purpose: the derivation sorts by event id.
    const undone = deriveLanding([event(3, 1, "reviewed", { undo: 1 }), event(1, 1, "built"), event(2, 1, "reviewed", { ref: "abc" })]);
    expect(undone.stage).toBe("built");
    expect(undone.landing.built).toEqual({ on: true, at: T0 + HOUR, target: null, ref: null, note: null, source: "task", host: "mac-a" });
    expect(undone.landing.reviewed).toEqual({ on: false, at: T0 + 3 * HOUR, target: null, ref: null, note: null, source: "task", host: "mac-a" });
    expect(undone.landing.merged).toBeNull();
    expect(undone.warnings).toEqual([]);

    const live = deriveLanding([event(1, 1, "built"), event(2, 1, "reviewed"), event(3, 1, "live", { target: "prod", source: "manual" })]);
    expect(live.stage).toBe("live");
    expect(live.warnings).toEqual(["live without merged, dev"]);

    // A read-only task is never reviewed, so a missing review is no gap.
    expect(deriveLanding([event(1, 1, "built"), event(2, 1, "merged")], null, { readOnly: true }).warnings).toEqual([]);
    expect(deriveLanding([event(1, 1, "built"), event(2, 1, "merged")]).warnings).toEqual(["merged without reviewed"]);

    // The git check fills merged only when no event names it.
    const git = { task_id: fid("T", 1), target: "integration/v3", ref: "a".repeat(40), at: T0, host: "mac-a" };
    const derived = deriveLanding([event(1, 1, "built"), event(2, 1, "reviewed")], git);
    expect(derived.landing.merged).toEqual({ on: true, at: T0, target: "integration/v3", ref: "a".repeat(40), note: null, source: "git", host: "mac-a" });
    expect(derived.stage).toBe("merged");
    expect(deriveLanding([event(1, 1, "merged", { undo: 1 })], git).landing.merged).toMatchObject({ on: false, source: "task" });
  });

  test("git check: a verified head inside the integration ref is merged; a workstream ref overrides the program's", async () => {
    const repo = join(home.dir, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@t");
    git("config", "user.name", "t");
    const commit = (file: string) => {
      writeFileSync(join(repo, file), `${file}\n`);
      git("add", ".");
      git("commit", "-qm", file);
      return git("rev-parse", "HEAD");
    };
    commit("base");
    git("checkout", "-q", "-b", "feature");
    const feature = commit("feature");
    git("branch", "integration/v3");
    git("checkout", "-q", "main");
    git("checkout", "-q", "-b", "other");
    const other = commit("other");
    git("branch", "integration/w");
    git("checkout", "-q", "main");

    const db = openDb(join(home.dir, "state", "hub.db"));
    const project = resolveProject(repo);
    upsertProject(db, project);
    insertTask(db, fid("T", 1), { status: "closed", branch: "feature", verifiedHead: feature, projectKey: project.key });
    insertTask(db, fid("T", 2), { status: "closed", branch: "other", verifiedHead: other, projectKey: project.key });
    insertTask(db, fid("T", 3), { status: "closed", branch: "feature", verifiedHead: feature, projectKey: project.key });
    insertTask(db, fid("T", 4), { status: "awaiting_verification", branch: "feature", verifiedHead: feature, projectKey: project.key });
    insertTask(db, fid("T", 5), { status: "closed", branch: "other", verifiedHead: other, projectKey: project.key });
    createProgram(db, "user", { name: "v3", integration: "integration/v3" });
    upsertWorkstream(db, "v3", { name: "w", integration: "integration/w" });
    addTasks(db, "user", "v3", [fid("T", 1), fid("T", 4), fid("T", 5)]);
    addTasks(db, "user", "v3", [fid("T", 2), fid("T", 3)], { workstream: "w" });

    const snap = await buildSnapshot(db, "v3", { host: "mac-a", now: T0 });
    expect(snap.derived).toEqual([
      { task_id: fid("T", 1), target: "integration/v3", ref: feature },
      { task_id: fid("T", 2), target: "integration/w", ref: other },
    ]);
    expect(snap.refs).toEqual([
      { project: project.slug, ref: "integration/v3", sha: feature },
      { project: project.slug, ref: "integration/w", sha: other },
    ]);
    expect(snap.tasks.map((t) => [t.id, t.project_slug])).toEqual([1, 2, 3, 4, 5].map((n) => [fid("T", n), project.slug]));
    expect(snap.schema_version).toBe(MIGRATIONS.at(-1)!.version);
    db.close();
  });

  test("a missing hub or a hub before v8 gives program null", async () => {
    expect(openDbReadOnly(join(home.dir, "none.db"))).toBeNull();
    expect(await buildSnapshot(null, "v3", { host: "mac-a", now: T0 })).toEqual(snapshot("mac-a", { generated_at: T0, schema_version: 0 }));
    const file = join(home.dir, "v7.db");
    writeV7Hub(file);
    const old = openDbReadOnly(file)!;
    expect(await buildSnapshot(old, "v3", { host: "mac-b", now: T0 })).toEqual(snapshot("mac-b", { generated_at: T0, schema_version: 7 }));
    old.close();
  });
});

describe("merge", () => {
  test("events, tasks, streams and decisions merge by id or name; failed hosts and id mismatches warn", () => {
    const local = snapshot("mac-a", {
      program: program({ title: "Version 3" }),
      workstreams: [workstream(2, "a", 1), workstream(1, "b", 0)],
      members: [member(1, "b"), member(2, null, { task_host: "mac-b" }), member(3, "a", { task_host: "mac-c" })],
      tasks: [task(1, { status: "in_progress", fail_count: 1 })],
      landings: [event(1, 2, "built", { host: "mac-b" }), event(3, 2, "live", { target: "prod", source: "manual" })],
      decisions: [decision(1), decision(2)],
    });
    const remote = snapshot("mac-b", {
      program: program({ id: fid("P", 9), title: "Other title", goal: "Ship it." }),
      workstreams: [workstream(3, "c", 0, { program_id: fid("P", 9) }), workstream(4, "b", 5, { program_id: fid("P", 9), title: "Bee" })],
      members: [member(2, "c", { program_id: fid("P", 9), workstream_id: fid("W", 3) })],
      tasks: [task(2, { status: "awaiting_verification" })],
      landings: [event(1, 2, "built", { host: "mac-b" }), event(2, 2, "reviewed", { host: "mac-b" })],
      decisions: [decision(1, { program_id: fid("P", 9), workstream_id: fid("W", 3), status: "answered", answer: "Yes.", updated_at: T0 + 10 * HOUR })],
    });
    const view = mergeSnapshots(local, [
      { status: { host: "mac-b", ok: true, generated_at: remote.generated_at, schema_version: 8 }, snapshot: remote },
      { status: { host: "mac-c", ok: false, error: "unreachable (ssh exit 255)" } },
    ]);

    // This hub's program wins; the other hub fills its nulls. Different ids warn.
    expect(view.program).toMatchObject({ id: fid("P", 1), title: "Version 3", goal: "Ship it." });
    expect(view.warnings).toEqual(["program ids differ on mac-b; run `heijunka program create v3 --from <host>` there"]);
    expect(view.hosts).toEqual([
      { host: "mac-a", ok: true, generated_at: local.generated_at, schema_version: 8 },
      { host: "mac-b", ok: true, generated_at: remote.generated_at, schema_version: 8 },
      { host: "mac-c", ok: false, error: "unreachable (ssh exit 255)" },
    ]);
    // Streams: this hub's position order, then streams only the other hub has.
    expect(view.workstreams.map((w) => [w.name, w.hosts, w.title])).toEqual([
      ["b", ["mac-a", "mac-b"], "Bee"],
      ["a", ["mac-a"], null],
      ["c", ["mac-b"], null],
    ]);
    // Tasks by column, then id. The foreign reference resolves to mac-b's row and takes mac-b's
    // workstream; the task on the unreachable host is Unknown.
    expect(view.tasks.map((t) => [t.id, t.host, t.column, t.workstream, t.stage, t.warnings])).toEqual([
      [fid("T", 1), "mac-a", "working", "b", null, []],
      [fid("T", 2), "mac-b", "in_review", "c", "live", ["live without merged, dev"]],
      [fid("T", 3), null, "unknown", "a", null, ["mac-c is unreachable"]],
    ]);
    // Event E1 is on both hubs and counts once; each hub adds its own events.
    const t2 = view.tasks[1]!.landing;
    expect([t2.built?.at, t2.reviewed?.at, t2.live?.at, t2.live?.target]).toEqual([T0 + HOUR, T0 + 2 * HOUR, T0 + 3 * HOUR, "prod"]);
    // A decision on both hubs takes the newer row.
    expect(view.decisions.map((d) => [d.id, d.status, d.host, d.workstream])).toEqual([
      [fid("D", 1), "answered", "mac-b", "c"],
      [fid("D", 2), "open", "mac-a", null],
    ]);
    expect(view.live).toEqual([{ state: "live", target: "prod", tasks: [fid("T", 2)] }]);
    expect(() => mergeSnapshots(snapshot("mac-a"), [])).toThrow(/No reachable hub/);
  });
});

describe("report over ssh", () => {
  let remote: ReturnType<typeof tempHome>;
  let env0: Record<string, string>;
  beforeEach(() => {
    remote = tempHome();
    // The "other Mac": its HOME has the heijunka that `bun run link` would install.
    for (const h of [home, remote]) {
      const bin = join(h.dir, "user", ".local", "bin", "heijunka");
      mkdirSync(join(h.dir, "user", ".local", "bin"), { recursive: true });
      writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${MAIN}" "$@"\n`);
      chmodSync(bin, 0o755);
    }
    env0 = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("CLAUDE") && !k.startsWith("CODEX") && !k.startsWith("HEIJUNKA_")) env0[k] = v;
  });
  afterEach(() => remote.cleanup());

  /** Run heijunka as one Mac, with ssh pointing at the other. */
  function heijunkaOn(mac: "a" | "b", args: string[], extra: Record<string, string> = {}) {
    const [self, other] = mac === "a" ? [home, remote] : [remote, home];
    const r = Bun.spawnSync([process.execPath, MAIN, ...args], {
      env: {
        ...env0,
        HEIJUNKA_HOME: self.dir,
        HEIJUNKA_HOST_LABEL: `mac-${mac}`,
        HEIJUNKA_NO_NOTIFY: "1",
        HEIJUNKA_SSH: FAKE_SSH,
        FAKE_SSH_HOME: join(other.dir, "user"),
        FAKE_SSH_HEIJUNKA_HOME: other.dir,
        FAKE_SSH_LABEL: mac === "a" ? "mac-b" : "mac-a",
        ...extra,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  }

  test("a report merges the other Mac's hub and leaves it unchanged; an unreachable host gives a banner", async () => {
    const hubA = join(home.dir, "state", "hub.db");
    const hubB = join(remote.dir, "state", "hub.db");
    const [l1, r1, r2] = [fid("T", 1), fid("T", 2), fid("T", 3)];
    let a = openDb(hubA);
    createProgram(a, "user", { name: "p1", title: "Program one", integration: "main" });
    upsertWorkstream(a, "p1", { name: "api", title: "API" });
    insertTask(a, l1);
    addTasks(a, "user", "p1", [l1], { workstream: "api" });
    a.close();

    // Mac B copies the program, so both hubs hold one program id.
    const copied = heijunkaOn("b", ["program", "create", "p1", "--from", "mac-a"]);
    expect(copied).toMatchObject({ code: 0, stderr: "" });
    expect(copied.stdout).toContain("copied from mac-a with 1 workstreams");

    // Mac B holds r1 (only Mac A references it) and r2 (a member on Mac B).
    const b = openDb(hubB);
    insertTask(b, r1);
    insertTask(b, r2);
    addTasks(b, "user", "p1", [r2], { workstream: "api" });
    insertLanding(b, { task_id: r1, state: "built", undo: 0, target: null, ref: null, note: null, source: "task", actor: "backend@repo", host: "mac-b" });
    b.close();
    a = openDb(hubA);
    addTasks(a, "user", "p1", [r1], { host: "mac-b", workstream: "api" });
    a.close();

    const unchanged = () => ({ ...fingerprint(hubB), instances: count(hubB, "instances"), tasks: count(hubB, "tasks") });
    const before = unchanged();
    const merged = heijunkaOn("a", ["report", "--program", "p1", "--json", "--remote", "mac-b"]);
    expect(merged).toMatchObject({ code: 0, stderr: "" });
    const view = JSON.parse(merged.stdout) as ProgramView;
    expect(view.warnings).toEqual([]);
    expect(view.hosts.map((h) => [h.host, h.ok])).toEqual([
      ["mac-a", true],
      ["mac-b", true],
    ]);
    expect(view.tasks.map((t) => [t.id, t.host, t.workstream, t.column])).toEqual([
      [l1, "mac-a", "api", "queued"],
      [r1, "mac-b", "api", "queued"],
      [r2, "mac-b", "api", "queued"],
    ]);
    expect(view.tasks[1]!.landing.built).toMatchObject({ on: true, host: "mac-b" });
    expect(unchanged()).toEqual(before);

    // Mac B does not answer: exit 0, one stderr line, a banner, and an Unknown card.
    const page = join(home.dir, "out", "p1.html");
    const down = heijunkaOn("a", ["report", "--program", "p1", "--html", page, "--remote", "mac-b"], { FAKE_SSH_EXIT: "255" });
    expect(down.code).toBe(0);
    expect(down.stderr).toBe("heijunka report: mac-b: unreachable (ssh exit 255)\n");
    expect(down.stdout).toContain(`wrote ${page}: 2 tasks, 0 open decisions; hosts mac-a ok, mac-b failed`);
    const html = readFileSync(page, "utf8");
    expect(html).toContain("mac-b did not answer (unreachable (ssh exit 255)). Its tasks show as Unknown.");
    expect(html).toContain("mac-b is unreachable");

    // No reachable hub holds the program: exit 1.
    expect(heijunkaOn("a", ["report", "--program", "p9"])).toMatchObject({ code: 1, stderr: 'heijunka report: no reachable hub holds program "p9".\n' });
  }, 60_000);

  test("--remote without a host is a usage error", () => {
    const usage = "usage: heijunka report --program <name> [--html <file> | --json | --linear-md] [--remote <ssh-host>]... [--remote-bin <path>] [--include-tasks <id,id,...>]\n";
    for (const args of [
      ["report", "--program", "x", "--remote"],
      ["report", "--program", "x", "--json", "--remote"],
      ["report", "--program", "x", "--remote", "--json"],
      ["report", "--program", "x", "--remote", ""],
    ]) {
      expect(heijunkaOn("a", args)).toEqual({ code: 2, stdout: "", stderr: `heijunka report: --remote needs an ssh host.\n${usage}` });
    }
  }, 30_000);

  test("a remote without the program gives program null; a remote before v8 stays unmigrated", async () => {
    const hub = join(remote.dir, "state", "hub.db");
    const env = { ...env0, HEIJUNKA_SSH: FAKE_SSH, FAKE_SSH_HOME: join(remote.dir, "user"), FAKE_SSH_HEIJUNKA_HOME: remote.dir, FAKE_SSH_LABEL: "mac-b" };
    // An older heijunka hub: the report reads it as it is. A writing open would migrate it to v8.
    writeV7Hub(hub);
    const before = fingerprint(hub);
    const old = await fetchRemoteSnapshot("mac-b", "p2", { env });
    expect(old.status).toMatchObject({ host: "mac-b", ok: true, schema_version: 7 });
    expect(old.snapshot).toMatchObject({ host: "mac-b", schema_version: 7, program: null });
    expect(fingerprint(hub)).toEqual(before);

    openDb(hub).close();
    const r = await fetchRemoteSnapshot("mac-b", "p2", { env });
    expect(r.status).toMatchObject({ host: "mac-b", ok: true, schema_version: MIGRATIONS.at(-1)!.version });
    expect(r.snapshot).toMatchObject({ version: 1, host: "mac-b", program: null, tasks: [] });
    expect((await fetchRemoteSnapshot("-oProxyCommand=x", "p2")).status).toEqual({ host: "-oProxyCommand=x", ok: false, error: "bad ssh host name" });
  }, 30_000);
});

describe("report page", () => {
  const { local, remotes } = reportSeed();
  const view = mergeSnapshots(local, remotes);
  const now = T0 + 8 * HOUR;

  test("the seeded program renders to the fixture page", () => {
    const html = renderProgramHtml(view, { now, command: "heijunka report --program v3 --html v3.html --remote mac-b --remote mac-c" });
    const file = join(import.meta.dir, "fixtures", "program", "report.html");
    if (process.env.HEIJUNKA_UPDATE_FIXTURES === "1") writeFileSync(file, html);
    expect(html).toBe(readFileSync(file, "utf8"));

    // One task in each board column; two open decisions and one answered.
    expect(BOARD_COLUMNS.map((c) => view.tasks.filter((t) => t.column === c).length)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(view.decisions.map((d) => d.status)).toEqual(["open", "open", "answered"]);
    // Open decisions come first, before the board.
    expect(html.indexOf('id="decisions"')).toBeGreaterThan(0);
    expect(html.indexOf('id="decisions"')).toBeLessThan(html.indexOf('id="board"'));
    // Self-contained, and agent text is escaped.
    for (const banned of ["<script", "<link", "@import", "url("]) expect(html.toLowerCase()).not.toContain(banned);
    expect(html).toContain("Write the snapshot &lt;script&gt;alert(1)&lt;/script&gt; builder.");
    expect(view.live).toEqual([
      { state: "live", target: "prod", tasks: [fid("T", 5)] },
      { state: "dev", target: "staging", tasks: [fid("T", 5)] },
      { state: "merged", target: "integration/api", tasks: [fid("T", 5)] },
    ]);
  });

  test("the text view lists decisions, the board and what is live where", () => {
    const text = renderProgramText(view);
    expect(text).toStartWith("Version 3 (program v3, active)\ngoal: Ship programs and progress reports.\nintegration: integration/v3\nhosts: mac-a ok, mac-b ok, mac-c failed (unreachable (ssh exit 255))\n");
    expect(text).toContain("Open owner decisions (2)");
    expect(text).toContain(`  ${fid("D", 2).slice(-8).toLowerCase()}  Ship the web page before the API?\n            recommended: No. Ship the API first.; workstream web`);
    expect(text).toContain(`  live prod: ${fid("T", 5).slice(-8).toLowerCase()}\n`);
    expect(text).toContain("warning: mac-c is unreachable");
  });
});
