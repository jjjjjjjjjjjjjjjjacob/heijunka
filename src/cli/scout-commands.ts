// `heijunka scout run|status|schedule|unschedule`.

import { expandHome, loadPolicy } from "../core/config.ts";
import { openContext } from "../mail/context.ts";
import { defaultDeps, formatRun, runScout, scheduleScout, scoutStatus, unscheduleScout } from "../scout/scout.ts";
import type { SourceName } from "../scout/types.ts";
import { type Args, flagString, parseArgs } from "./args.ts";

const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);

const USAGE = `usage: heijunka scout run [--source github,sentry,posthog,x] [--dry-run] [--no-wake] [--json] [--dir <repo>]
       heijunka scout status [--json]
       heijunka scout schedule ["<min hour dom mon dow>"]   (default: scout.schedule)
       heijunka scout unschedule
`;

/** The project whose scout and orchestrator get the batch: --dir, else scout.project, else the cwd. */
function scoutContext(args: Args) {
  const configured = loadPolicy({ project: null }).value.scout.project;
  const dir = flagString(args, "dir") ?? (configured ? expandHome(configured) : process.cwd());
  const ctx = openContext({ cwd: dir });
  const config = loadPolicy({ project: ctx.project, env: ctx.env }).value.scout;
  return { ctx, config };
}

export async function scoutCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["source", "dir"]);
  const [sub, a] = args.positional;
  switch (sub) {
    case "run": {
      const { ctx, config } = scoutContext(args);
      const sources = flagString(args, "source")?.split(",").map((s) => s.trim()).filter(Boolean) as SourceName[] | undefined;
      const result = await runScout({ ctx, config, sources, dryRun: Boolean(args.flags["dry-run"]), noWake: Boolean(args.flags["no-wake"]) });
      out(args.flags.json ? JSON.stringify(result, null, 2) : formatRun(result));
      return 0;
    }
    case "status":
    case undefined: {
      const { ctx, config } = scoutContext(args);
      const rows = scoutStatus(ctx.db, config, defaultDeps(ctx.env));
      if (args.flags.json) {
        out(JSON.stringify({ project: ctx.project.root, sources: rows }, null, 2));
        return 0;
      }
      out(`scout for ${ctx.project.slug} (${ctx.project.root})`);
      for (const r of rows) {
        out(
          `${r.source.padEnd(8)} ${(r.configured ? "configured" : "not configured").padEnd(15)} cursor ${r.cursor ?? "-"}  last run ${r.lastRun ?? "never"}` +
            `${r.lastNew !== null ? `  new ${r.lastNew}` : ""}${r.lastStatus && !r.lastStatus.startsWith("ok") ? `  (${r.lastStatus})` : ""}${r.reason ? `\n         ${r.reason}` : ""}`,
        );
      }
      return 0;
    }
    case "schedule": {
      const { ctx, config } = scoutContext(args);
      const cron = a ?? config.schedule;
      const { file, entries } = await scheduleScout(ctx.project, cron, ctx.env);
      out(`scout: ${cron} -> heijunka scout run in ${ctx.project.root} (${entries} launchd entries)\n${file}`);
      return 0;
    }
    case "unschedule": {
      const removed = await unscheduleScout();
      out(removed ? "removed the scout schedule" : "No scout schedule.");
      return 0;
    }
  }
  process.stderr.write(USAGE);
  return 2;
}
