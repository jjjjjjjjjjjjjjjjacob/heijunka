// `heijunka program ...` and `heijunka report` (sub-plan 17): programs, landing events, owner
// decisions, and the progress page that merges this hub with the hub on another Mac.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { USER_ID } from "../core/identity.ts";
import { paths } from "../core/paths.ts";
import { openContext } from "../mail/context.ts";
import { registerSelf } from "../mail/mail.ts";
import { mergeSnapshots } from "../programs/merge.ts";
import {
  addTasks,
  answerDecision,
  createProgram,
  decide,
  land,
  listPrograms,
  ProgramError,
  removeTask,
  setProgram,
  upsertWorkstream,
} from "../programs/programs.ts";
import { renderProgramHtml, renderProgramText } from "../programs/render-html.ts";
import { renderProgramLinear } from "../programs/render-linear.ts";
import { collectProgram, createProgramFrom } from "../programs/report.ts";
import { buildSnapshot } from "../programs/snapshot.ts";
import { hostLabel, type LandingState, PROGRAM_NAME, type ProgramStatus, ULID } from "../programs/store.ts";
import { performWake } from "../runner/launch.ts";
import { openDbReadOnly } from "../store/db.ts";
import { type Args, flagString, parseArgs } from "./args.ts";

const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
const short = (id: string) => id.slice(-8).toLowerCase();

const PROGRAM_USAGE = `usage:
  heijunka program create <name> [--title "..."] [--goal "..."] [--integration <ref>] [--from <ssh-host>] [--remote-bin <path>] [--json]
  heijunka program ls [--all] [--json]
  heijunka program show <name> [--json]
  heijunka program set <name> [--title "..."] [--goal "..."] [--integration <ref>] [--status active|done|archived] [--artifact <ref>] [--linear <issue|url|none>]
  heijunka program workstream <program> <name> [--title "..."] [--position <n>] [--integration <ref>]
  heijunka program add <program> <task-id>... [--workstream <name>] [--host <ssh-host>] [--linear <issue|url|none>]
  heijunka program rm <program> <task-id>
  heijunka program land <task-id>... <built|reviewed|merged|dev|live> [--where "<branch or env>"] [--ref <sha|url>] [--note "..."] [--undo]
  heijunka program decide <program> "<question>" [--recommend "<answer>"] [--workstream <name>] [--task <id>] [--ask] [--message <ask-user-id>]
  heijunka program answer <decision-id> "<answer>"
  heijunka program answer <decision-id> --drop "<reason>"
Every verb takes --as <id> and --dir <path>.
`;

const REPORT_USAGE =
  "usage: heijunka report --program <name> [--html <file> | --json | --linear-md] [--remote <ssh-host>]... [--remote-bin <path>] [--include-tasks <id,id,...>]\n";

const VALUE_FLAGS = [
  "title",
  "goal",
  "integration",
  "from",
  "remote-bin",
  "status",
  "artifact",
  "linear",
  "position",
  "workstream",
  "host",
  "where",
  "ref",
  "note",
  "recommend",
  "task",
  "message",
  "drop",
  "as",
  "dir",
];

function ctxFor(args: Args) {
  const ctx = openContext({ cwd: flagString(args, "dir") });
  const as = flagString(args, "as");
  if (as) ctx.me = { ...ctx.me, id: as, mode: as === USER_ID ? "user" : "heijunka" };
  registerSelf(ctx);
  return ctx;
}

const noProgram = (name: string) => new ProgramError(`No program "${name}". Create it with \`heijunka program create ${name}\`.`);

export async function programCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, VALUE_FLAGS);
  const [sub, ...rest] = args.positional;
  const json = Boolean(args.flags.json);
  const title = flagString(args, "title");
  const goal = flagString(args, "goal");
  const integration = flagString(args, "integration");
  const workstream = flagString(args, "workstream");
  switch (sub) {
    case "create": {
      const [name] = rest;
      if (!name) break;
      const ctx = ctxFor(args);
      const from = flagString(args, "from");
      const { program, workstreams } = from
        ? await createProgramFrom(ctx.db, ctx.me.id, { name, title, goal, integration }, { host: from, bin: flagString(args, "remote-bin") })
        : { program: createProgram(ctx.db, ctx.me.id, { name, title, goal, integration }), workstreams: [] };
      out(json ? JSON.stringify(program, null, 2) : `program ${program.name} (${program.id})${from ? `: copied from ${from} with ${workstreams.length} workstreams` : ""}`);
      return 0;
    }
    case "ls": {
      const rows = listPrograms(ctxFor(args).db, { all: Boolean(args.flags.all) });
      if (json) out(JSON.stringify(rows, null, 2));
      else out(rows.length ? rows.map((p) => `${p.name.padEnd(24)} ${p.status.padEnd(9)} ${p.title ?? ""}`.trimEnd()).join("\n") : "No programs.");
      return 0;
    }
    case "show": {
      const [name] = rest;
      if (!name) break;
      const ctx = ctxFor(args);
      const snapshot = await buildSnapshot(ctx.db, name, { host: hostLabel(ctx.env) });
      if (!snapshot.program) throw noProgram(name);
      const view = mergeSnapshots(snapshot, []);
      out(json ? JSON.stringify(view, null, 2) : renderProgramText(view));
      return 0;
    }
    case "set": {
      const [name] = rest;
      const fields = {
        title,
        goal,
        integration_branch: integration,
        status: flagString(args, "status") as ProgramStatus | undefined,
        artifact_ref: flagString(args, "artifact"),
        linear_ref: flagString(args, "linear"),
      };
      if (!name || Object.values(fields).every((v) => v === undefined)) break;
      const program = setProgram(ctxFor(args).db, name, fields);
      out(json ? JSON.stringify(program, null, 2) : `program ${program.name} updated${fields.linear_ref === undefined ? "" : `; linear ${program.linear_ref ?? "none"}`}`);
      return 0;
    }
    case "workstream": {
      const [program, name] = rest;
      if (!program || !name) break;
      const position = flagString(args, "position");
      const row = upsertWorkstream(ctxFor(args).db, program, { name, title, integration, position: position === undefined ? undefined : Number(position) });
      out(json ? JSON.stringify(row, null, 2) : `workstream ${program}/${row.name} (position ${row.position})`);
      return 0;
    }
    case "add": {
      const [program, ...ids] = rest;
      if (!program || !ids.length) break;
      const ctx = ctxFor(args);
      const host = flagString(args, "host");
      for (const m of addTasks(ctx.db, ctx.me.id, program, ids, { workstream, host, linear: flagString(args, "linear") })) {
        out(`added ${m.task_id} to ${program}${workstream ? `/${workstream}` : ""}${m.task_host ? ` (task on ${m.task_host})` : ""}${m.linear_ref ? ` (linear ${m.linear_ref})` : ""}`);
      }
      return 0;
    }
    case "rm": {
      const [program, id] = rest;
      if (!program || !id) break;
      if (!removeTask(ctxFor(args).db, program, id)) {
        process.stderr.write(`heijunka: task ${id} is not in program ${program}.\n`);
        return 1;
      }
      out(`removed ${id} from ${program}`);
      return 0;
    }
    case "land": {
      const state = rest.at(-1);
      const ids = rest.slice(0, -1);
      if (!state || !ids.length) break;
      const ctx = ctxFor(args);
      const rows = land(ctx.db, ctx.me.id, ids, state as LandingState, {
        target: flagString(args, "where"),
        ref: flagString(args, "ref"),
        note: flagString(args, "note"),
        undo: Boolean(args.flags.undo),
      });
      for (const r of rows) out(`${r.undo ? "took back" : "recorded"} ${r.state} for ${r.task_id}${r.target ? ` at ${r.target}` : ""}`);
      return 0;
    }
    case "decide": {
      const [program, ...words] = rest;
      const question = words.join(" ").trim() || undefined;
      const messageId = flagString(args, "message");
      if (!program || (!question && !messageId)) break;
      const decision = decide(ctxFor(args), program, {
        question,
        recommend: flagString(args, "recommend"),
        workstream,
        taskId: flagString(args, "task"),
        ask: Boolean(args.flags.ask),
        messageId,
      });
      out(
        json
          ? JSON.stringify(decision, null, 2)
          : `decision ${short(decision.id)} (${decision.status}) in ${program}${decision.message_id ? `, linked to question ${decision.message_id}` : ""}`,
      );
      return 0;
    }
    case "answer": {
      const [id, ...words] = rest;
      const drop = flagString(args, "drop");
      const answer = words.join(" ").trim();
      if (!id || (!answer && !drop)) break;
      // Like `heijunka answer`: the answer is the owner's.
      const ctx = openContext({ cwd: flagString(args, "dir") });
      ctx.me = { ...ctx.me, id: USER_ID, mode: "user", depth: 0 };
      const result = answerDecision(ctx, id, drop ? { drop } : { answer });
      const wake = result.sent ? `; ${performWake(result.sent.wake, { env: ctx.env, actor: USER_ID })}` : "";
      out(`decision ${short(result.id)} is ${result.status}${wake}`);
      return 0;
    }
  }
  process.stderr.write(PROGRAM_USAGE);
  return 2;
}

/**
 * `heijunka report --program <name>`. It opens the hub read-only and never registers the caller,
 * so the other Mac's `report --json` leaves its hub unchanged. With --json and no --remote it
 * prints this hub's snapshot: that is what another Mac asks for, and it never recurses.
 */
export async function reportCommand(argv: string[]): Promise<number> {
  // --remote repeats, so collect it by hand. A --remote with no host must not fall back to a
  // local report: that would hide the other Mac.
  const remotes: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "--remote") {
      rest.push(argv[i]!);
      continue;
    }
    const host = argv[++i];
    if (!host || host.startsWith("--")) {
      process.stderr.write(`heijunka report: --remote needs an ssh host.\n${REPORT_USAGE}`);
      return 2;
    }
    remotes.push(host);
  }
  const args = parseArgs(rest, ["program", "html", "remote-bin", "include-tasks"]);
  const name = flagString(args, "program");
  const html = flagString(args, "html");
  const includeTasks = (flagString(args, "include-tasks") ?? "")
    .split(",")
    .map((id) => id.trim().toUpperCase())
    .filter(Boolean);
  const outputs = [html, args.flags.json, args.flags["linear-md"]].filter(Boolean).length;
  if (!name || !PROGRAM_NAME.test(name) || includeTasks.some((id) => !ULID.test(id)) || outputs > 1) {
    process.stderr.write(REPORT_USAGE);
    return 2;
  }
  const env = process.env;
  const db = openDbReadOnly(paths(env).db);
  try {
    const host = hostLabel(env);
    if (args.flags.json && !remotes.length) {
      out(JSON.stringify(await buildSnapshot(db, name, { host, includeTasks })));
      return 0;
    }
    const result = await collectProgram(db, name, { host, remotes, remoteBin: flagString(args, "remote-bin"), includeTasks, env });
    for (const r of result.remotes) if (!r.status.ok) process.stderr.write(`heijunka report: ${r.status.host}: ${r.status.error}\n`);
    if (!result.view) {
      process.stderr.write(`heijunka report: no reachable hub holds program "${name}".\n`);
      return 1;
    }
    if (args.flags.json) out(JSON.stringify(result.view, null, 2));
    else if (args.flags["linear-md"]) out(renderProgramLinear(result.view, { now: result.local.generated_at }));
    else if (html) {
      const file = resolve(html);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, renderProgramHtml(result.view, { now: result.local.generated_at, command: ["heijunka", "report", ...argv].join(" ") }));
      const open = result.view.decisions.filter((d) => d.status === "open").length;
      out(`wrote ${file}: ${result.view.tasks.length} tasks, ${open} open decisions; hosts ${result.view.hosts.map((h) => `${h.host} ${h.ok ? "ok" : "failed"}`).join(", ")}`);
    } else out(renderProgramText(result.view));
    return 0;
  } finally {
    db?.close();
  }
}
