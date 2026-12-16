// `heijunka schedule add|ls|rm`.

import { openContext } from "../mail/context.ts";
import { addSchedule, cronToCalendar, listSchedules, removeSchedule } from "../schedule/schedule.ts";
import { flagString, parseArgs } from "./args.ts";

const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);

export async function scheduleCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["brief", "kind", "dir"]);
  const [sub, a, b] = args.positional;
  const ctx = openContext({ cwd: flagString(args, "dir") });
  switch (sub) {
    case "add": {
      const brief = flagString(args, "brief");
      if (!a || !b || !brief) break;
      const row = await addSchedule(ctx.db, ctx.project, { to: a, cron: b, brief, kind: flagString(args, "kind"), noWake: Boolean(args.flags["no-wake"]) });
      out(`schedule ${row.id}: ${row.cron} -> heijunka send ${row.target} (${cronToCalendar(row.cron).length} launchd entries)\n${row.plist_path}`);
      return 0;
    }
    case "ls":
    case undefined: {
      const rows = listSchedules(ctx.db);
      out(rows.length ? rows.map((r) => `${r.id}  ${r.cron.padEnd(16)} ${r.target.padEnd(24)} ${r.brief.slice(0, 60)}`).join("\n") : "No schedules.");
      return 0;
    }
    case "rm": {
      if (!a) break;
      await removeSchedule(ctx.db, a);
      out(`removed schedule ${a}`);
      return 0;
    }
  }
  process.stderr.write('usage: heijunka schedule add <to> "<min hour dom mon dow>" --brief "<task>" [--kind task|message] [--no-wake] | ls | rm <id>\n');
  return 2;
}
