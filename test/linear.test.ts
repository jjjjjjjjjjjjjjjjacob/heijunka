// Programs tracked in Linear: `program set --linear`, a task's own issue, and
// `report --linear-md`, the state block the orchestrator puts in the program's Linear issue.
// The CLI runs the way users run it, from source, with a temp home and the fake harness.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { MailContext } from "../src/mail/mail.ts";
import { handleRequest } from "../src/mcp/server.ts";
import { mergeSnapshots } from "../src/programs/merge.ts";
import { createProgram, linearRef } from "../src/programs/programs.ts";
import { renderProgramLinear } from "../src/programs/render-linear.ts";
import { fid, HOUR, reportSeed, T0 } from "./fixtures/program/seed.ts";
import { openDb } from "../src/store/db.ts";
import { tempHome } from "./helpers.ts";

const MAIN = resolve(import.meta.dir, "..", "src", "cli", "main.ts");

describe("Linear targets", () => {
  test("an issue id or a linear.app issue URL becomes the identifier; none clears it", () => {
    expect(linearRef("ENG-123")).toBe("ENG-123");
    expect(linearRef(" eng-123 ")).toBe("ENG-123");
    expect(linearRef("https://linear.app/acme/issue/ENG-123/programs-in-linear")).toBe("ENG-123");
    expect(linearRef("https://linear.app/acme/issue/eng-124")).toBe("ENG-124");
    expect(linearRef("none")).toBeNull();
    expect(linearRef("")).toBeNull();
    for (const bad of ["131", "ENG", "https://linear.app/acme/project/programs-123", "ENG-123; rm -rf /"]) {
      expect(() => linearRef(bad)).toThrow(`Bad Linear issue "${bad}". Give an issue id like ENG-123, a linear.app issue URL, or none.`);
    }
  });

  test("the state block for the seeded program", () => {
    const { local, remotes } = reportSeed();
    local.program!.linear_ref = "ENG-123";
    local.members.find((m) => m.task_id === fid("T", 5))!.linear_ref = "ENG-124";
    local.members.find((m) => m.task_id === fid("T", 3))!.linear_ref = "ENG-125";
    expect(renderProgramLinear(mergeSnapshots(local, remotes), { now: T0 + 8 * HOUR })).toBe(`### heijunka state: v3
Updated 2026-10-19 17:00 UTC · hosts: mac-a ok, mac-b ok, mac-c failed (unreachable (ssh exit 255))

**Version 3**: Ship programs and progress reports.

**Open owner decisions**
- [ ] Task 4 failed verification 3 times. Decide: give more context, change the owner, or drop the task. · No recommendation yet. · workstream api · task \`00000004\` · answer: \`heijunka program answer 00000001 "<answer>"\`
- [ ] Ship the web page before the API? · Recommended: No. Ship the API first. · workstream web · answer: \`heijunka program answer 00000002 "<answer>"\`

**Tasks**
| Task | Linear | Workstream | Owner | State | Branch / sha | Owner sees now |
| --- | --- | --- | --- | --- | --- | --- |
| \`00000001\` Find the Bun SQLite read-only flags. | — | api | researcher@heijunka | Queued | — | in progress: not started |
| \`00000002\` Write the snapshot <script>alert(1)</script> builder. | — | api | backend@heijunka | Working (fix 1) | heijunka/t2 | in progress |
| \`00000003\` Render the board. | ENG-125 | web | frontend@heijunka | In review | heijunka/t3 @ eeeeeeee | not live yet: waits for review |
| \`00000004\` Merge two hubs. | — | api | backend@heijunka | Blocked (fix 3) | heijunka/t4 | in progress: blocked on an owner decision |
| \`00000005\` Add migration v8. | ENG-124 | api | backend@heijunka | Done | heijunka/t5 @ aaaaaaaa | live (prod) |
| \`00000006\` Draw the page in React. | — | web | frontend@heijunka | Dropped | — | dropped |
| \`00000007\` — | — | web | — | Unknown | — | unknown: no reachable hub holds it |

⚠ mac-c did not answer; its tasks show as Unknown.

heijunka state end: v3
`);
  });
});

describe("heijunka program --linear and report --linear-md", () => {
  let home: ReturnType<typeof tempHome>;
  let repo: string;
  let env: Record<string, string>;

  beforeEach(() => {
    home = tempHome();
    repo = join(home.dir, "repo");
    mkdirSync(repo, { recursive: true });
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
    mkdirSync(join(home.dir, "config", "roles"), { recursive: true });
    writeFileSync(join(home.dir, "config", "policy.yaml"), "router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\n");
    for (const [name, sandbox] of [["researcher", "read-only"], ["backend", "write"]]) {
      writeFileSync(
        join(home.dir, "config", "roles", `${name}.yaml`),
        `name: ${name}\njob: "Do ${name} work."\nanti_jobs: [nothing]\nsandbox: ${sandbox}\nisolation: in-place\nprofiles:\n  - { harness: fake, model: none, effort: low }\n`,
      );
    }
    const env0: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("CLAUDE") && !k.startsWith("CODEX") && !k.startsWith("HEIJUNKA_")) env0[k] = v;
    env = { ...env0, HEIJUNKA_HOME: home.dir, HEIJUNKA_HOST_LABEL: "mac-a", HEIJUNKA_NO_NOTIFY: "1" };
  });
  afterEach(() => home.cleanup());

  function heijunka(args: string[]) {
    const r = Bun.spawnSync([process.execPath, MAIN, ...args], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  }

  test("set the program's issue, give a task its issue, and print the state block", () => {
    expect(heijunka(["program", "create", "v3", "--title", "Version 3"]).code).toBe(0);
    expect(heijunka(["program", "set", "v3", "--linear", "https://linear.app/acme/issue/eng-123/programs-in-linear"])).toEqual({
      code: 0,
      stdout: "program v3 updated; linear ENG-123\n",
      stderr: "",
    });
    expect(heijunka(["program", "set", "v3", "--linear", "nope"])).toEqual({
      code: 1,
      stdout: "",
      stderr: 'heijunka: Bad Linear issue "nope". Give an issue id like ENG-123, a linear.app issue URL, or none.\n',
    });
    expect(heijunka(["program", "workstream", "v3", "api"]).stdout).toBe("workstream v3/api (position 0)\n");

    const task = (args: string[]) => {
      const r = heijunka(["send", ...args]);
      expect(r).toMatchObject({ code: 0, stderr: "" });
      return /^task (\w{26}) for /.exec(r.stdout)![1]!;
    };
    const research = task(["researcher", "--task", "--program", "v3", "--workstream", "api", "--linear", "ENG-124", "--done-when", "The reply names it.", "--evidence", "url", "--no-route", "--no-wake", "Find the flag."]);
    const build = task(["backend", "--task", "--program", "v3", "--done-when", "The test passes.", "--evidence", "command-log", "--no-route", "--no-wake", "Add migration v9."]);
    expect(heijunka(["program", "add", "v3", build.slice(-8).toLowerCase(), "--linear", "eng-125"])).toEqual({
      code: 0,
      stdout: `added ${build} to v3 (linear ENG-125)\n`,
      stderr: "",
    });
    expect(heijunka(["send", "backend", "--task", "--linear", "ENG-1", "--done-when", "x", "--evidence", "diff", "--no-route", "--no-wake", "Fix it."])).toEqual({
      code: 1,
      stdout: "",
      stderr: "heijunka: A Linear issue needs a program. Add --program.\n",
    });
    const decided = heijunka(["program", "decide", "v3", "Ship before Friday?", "--recommend", "Yes."]);
    const decision = /^decision (\w{8}) \(open\) in v3\n$/.exec(decided.stdout)![1]!;
    expect(heijunka(["task", "complete", research, "--as", "researcher@repo", "--summary", "The flag is readonly.", "--evidence", "url=https://bun.sh/docs/api/sqlite"]).code).toBe(0);
    expect(heijunka(["program", "show", "v3"]).stdout).toStartWith("Version 3 (program v3, active)\nlinear: ENG-123\nhosts: mac-a ok\n");

    const before = Date.now();
    const block = heijunka(["report", "--program", "v3", "--linear-md"]);
    const after = Date.now();
    expect(block).toMatchObject({ code: 0, stderr: "" });
    // The date is the one value the test cannot fix in advance: it must fall inside the run.
    const stamp = /^Updated (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) UTC · /m.exec(block.stdout)![1]!;
    const minute = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
    expect([minute(before), minute(after)]).toContain(stamp);
    expect(block.stdout).toBe(`### heijunka state: v3
Updated ${stamp} UTC · hosts: mac-a ok

**Version 3**

**Open owner decisions**
- [ ] Ship before Friday? · Recommended: Yes. · answer: \`heijunka program answer ${decision} "<answer>"\`

**Tasks**
| Task | Linear | Workstream | Owner | State | Branch / sha | Owner sees now |
| --- | --- | --- | --- | --- | --- | --- |
| \`${build.slice(-8).toLowerCase()}\` Add migration v9. | ENG-125 | — | backend@repo | Queued | — | in progress: not started |
| \`${research.slice(-8).toLowerCase()}\` Find the flag. | ENG-124 | api | researcher@repo | Done | — | done: nothing to ship |

heijunka state end: v3
`);

    expect(heijunka(["report", "--program", "v3", "--linear-md", "--json"])).toEqual({
      code: 2,
      stdout: "",
      stderr: "usage: heijunka report --program <name> [--html <file> | --json | --linear-md] [--remote <ssh-host>]... [--remote-bin <path>] [--include-tasks <id,id,...>]\n",
    });
    expect(heijunka(["program", "set", "v3", "--linear", "none"]).stdout).toBe("program v3 updated; linear none\n");
    expect(heijunka(["program", "show", "v3"]).stdout).not.toContain("linear:");
  }, 60_000);
});

describe("MCP program tools with Linear", () => {
  test("program_set takes linear; program_report with linear_md returns the block", async () => {
    const home = tempHome();
    try {
      const db = openDb(join(home.dir, "state", "hub.db"));
      createProgram(db, "user", { name: "v3" });
      const ctx: MailContext = {
        db,
        project: { key: "repo-1", slug: "repo", root: home.dir, dir: join(home.dir, ".agents", "heijunka") },
        env: { ...home.env, HEIJUNKA_HOST_LABEL: "mac-a" },
        me: { id: "orchestrator@repo", harness: "claude", sessionId: null, mode: "heijunka", depth: 0, threadId: null, isolation: null },
      };
      const lines: string[] = [];
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string) => {
        lines.push(chunk);
        return true;
      }) as typeof process.stdout.write;
      try {
        await handleRequest(() => ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "program_set", arguments: { name: "v3", linear: "ENG-123" } } });
        await handleRequest(() => ctx, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "program_report", arguments: { program: "v3", linear_md: true } } });
      } finally {
        process.stdout.write = write;
      }
      const [set, report] = lines.map((l) => JSON.parse(l).result.content[0].text as string);
      expect(set).toBe("Program v3 is active. Linear: ENG-123.");
      expect(report).toMatch(/^### heijunka state: v3\nUpdated \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC · hosts: mac-a ok\n\n\*\*Open owner decisions\*\*\nNo open owner decisions.\n\n\*\*Tasks\*\*\nNo tasks yet.\n\nheijunka state end: v3\n$/);
      db.close();
    } finally {
      home.cleanup();
    }
  });
});
