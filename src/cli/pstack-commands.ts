// `heijunka pstack status|sync|install`.
// Sources directly from Lauren Tan's (@poteto) official maintained upstream:
//   https://github.com/cursor/plugins (pstack/ and harness/pstack/claude-code/).

import { loadPolicy } from "../core/config.ts";
import { resolveProject } from "../core/paths.ts";
import { resolveModel } from "../core/profile.ts";
import { runInstall } from "../install/install.ts";
import { openDb } from "../store/db.ts";
import { listProbes } from "../store/repo.ts";
import { installSteps, pstackSource, pstackStatus, syncSheets } from "../pstack/pstack.ts";
import { writePolicyChanges } from "./init.ts";
import { parseArgs } from "./args.ts";

const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);

export async function pstackCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const [sub] = args.positional;
  const policy = loadPolicy({ project: resolveProject() }).value;
  const solModel = resolveModel(policy, "sol");
  const solProbe = listProbes(openDb()).find((p) => p.harness === "codex" && (p.model === solModel || p.model === "gpt-6-sol"));
  const solAvailable = solProbe ? solProbe.ok === 1 : undefined;

  switch (sub) {
    case "status":
    case undefined: {
      const s = await pstackStatus(policy);
      out(`pstack ${s.enabled ? "enabled" : "disabled"} in policy; upstream ${s.source} @ ${s.pinned}`);
      const claudePart = s.claudePlugin === null ? "" : `, claude plugin ${s.claudePlugin ? "yes" : "no"}`;
      out(`  clone ${s.cloned ? "yes" : "no"}${claudePart}${s.skillsDir ? `, skills ${s.skillsDir}` : ""}`);
      for (const sheet of s.sheets) out(`  ${sheet.changed ? "OUT OF SYNC" : "in sync    "} ${sheet.file}`);
      return 0;
    }
    case "sync": {
      if (!policy.pstack.enabled && !args.flags.force) {
        out("pstack is disabled in policy. Run `pstack install --yes`, or pass --force to write sheets anyway.");
        return 1;
      }
      for (const r of syncSheets(policy, { solAvailable, dryRun: Boolean(args.flags["dry-run"]) })) out(`${r.changed ? "wrote" : "kept "} ${r.file}`);
      return 0;
    }
    case "install": {
      const src = pstackSource(policy);
      const steps = installSteps(process.env, policy);
      const pending = [];
      for (const step of steps) if (!(await step.done())) pending.push(step);
      out(`Official pstack ${src.version} from ${src.repo} @ ${src.ref} (MIT, Lauren Tan / @poteto).`);
      if (pending.length) {
        out("Install steps:");
        for (const step of pending) out(`  - ${step.title}\n      ${step.command.join(" ")}`);
      }
      out("Then writes policy-aligned pstack-models.md sheets and runtime adapter docs for installed harnesses, and sets pstack.enabled: true.");
      if (!args.flags.yes) {
        out("\nPass --yes to run these steps.");
        return 0;
      }
      if (pending.length) {
        const { results, diff } = await runInstall(pending, { log: out });
        out(`\nChanges:\n${diff}`);
        if (results.some((r) => r.status === "failed")) return 1;
      }
      writePolicyChanges({ "pstack.enabled": true });
      for (const r of syncSheets({ ...policy, pstack: { ...policy.pstack, enabled: true } }, { solAvailable })) out(`${r.changed ? "wrote" : "kept "} ${r.file}`);
      return 0;
    }
  }
  process.stderr.write("usage: pstack status | sync [--dry-run] [--force] | install [--yes]\n");
  return 2;
}
