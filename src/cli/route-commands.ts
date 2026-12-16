// `heijunka route "<brief>" [--role r] [--effort e] [--no-jev] [--no-s1] [--json]`: explain what the
// router would pick. It never sends mail.
// `heijunka route --eval [file] [--no-jev] [--no-s1] [--concurrency 4]`: run the evaluation set and
// report agreement on role and harness.

import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import evalText from "../../assets/eval/routing.yaml" with { type: "text" };
import { loadPolicy } from "../core/config.ts";
import type { Effort } from "../core/schema.ts";
import { openContext } from "../mail/context.ts";
import { type RouteDecision, routeBrief } from "../router/route.ts";
import { flagString, parseArgs } from "./args.ts";

const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);

type EvalCase = { brief: string; role: string; harness: string };

export function formatDecision(d: RouteDecision): string {
  const lines = [
    `role      ${d.role}${d.instance !== "new" ? ` (instance ${d.instance})` : ""}`,
    `run on    ${d.harness}/${d.modelAlias} (${d.model}) at ${d.effort} effort, profile ${d.profileIndex}`,
    `source    ${d.source}${d.rationale ? `: ${d.rationale}` : ""}`,
  ];
  if (d.jev) {
    const j = d.jev;
    lines.push(
      `jev       ${j.kind}, writes ${j.writes.toFixed(2)}, needs_human ${j.needsHuman.toFixed(2)}, urgent ${j.urgent.toFixed(2)}, machine_control ${j.machineControl.toFixed(2)}, effort ${j.effort} (${j.latencyMs}ms)`,
    );
  } else lines.push("jev       off or unreachable");
  if (d.memoryFiles.length) lines.push(`memory    ${d.memoryFiles.join(", ")}`);
  if (d.notes.length) lines.push(`clamp     ${d.notes.join("; ")}`);
  lines.push(`time      ${d.ms}ms`);
  return lines.join("\n");
}

export async function routeCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["role", "effort", "dir", "concurrency"]);
  const ctx = openContext({ cwd: flagString(args, "dir") });
  const policy = loadPolicy({ project: ctx.project }).value;
  const noJev = Boolean(args.flags["no-jev"]);
  const noS1 = Boolean(args.flags["no-s1"]);

  if (args.flags.eval) {
    const file = args.positional[0];
    const cases = parseYaml(file ? readFileSync(file, "utf8") : evalText) as EvalCase[];
    const concurrency = Number(flagString(args, "concurrency")) || 4;
    const results: { c: EvalCase; d: RouteDecision | null; error?: string }[] = new Array(cases.length);
    let next = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        for (let i = next++; i < cases.length; i = next++) {
          const c = cases[i]!;
          try {
            results[i] = { c, d: await routeBrief({ db: ctx.db, project: ctx.project, policy, brief: c.brief, noJev, noS1, actor: "route-eval" }) };
          } catch (error) {
            results[i] = { c, d: null, error: (error as Error).message };
          }
        }
      }),
    );
    let roleHits = 0;
    let harnessHits = 0;
    let fable = 0;
    for (const { c, d, error } of results) {
      const roleOk = d?.role === c.role;
      const harnessOk = d?.harness === c.harness;
      if (roleOk) roleHits++;
      if (harnessOk) harnessHits++;
      if (d?.modelAlias === "fable") fable++;
      if (!roleOk || !harnessOk || args.flags.verbose) {
        out(`${roleOk && harnessOk ? "ok  " : "MISS"} want ${c.role}/${c.harness}, got ${d ? `${d.role}/${d.harness} @${d.effort} [${d.source}]` : `error: ${error}`}\n     ${c.brief}`);
      }
    }
    const pct = (n: number) => `${Math.round((n / cases.length) * 100)}%`;
    out(`\n${cases.length} briefs. role ${roleHits}/${cases.length} (${pct(roleHits)}), harness ${harnessHits}/${cases.length} (${pct(harnessHits)}), Fable picks ${fable}.`);
    out(`mode: jev ${noJev ? "off" : "on"}, haiku ${noS1 ? "off" : "on"}`);
    const pass = roleHits / cases.length >= 0.85 && harnessHits / cases.length >= 0.85 && fable === 0;
    out(pass ? "PASS (target 85% on role and harness, no Fable)" : "BELOW TARGET (85% on role and harness, no Fable)");
    return pass ? 0 : 1;
  }

  const brief = args.positional.join(" ");
  if (!brief) {
    process.stderr.write('usage: heijunka route "<brief>" [--role r] [--effort e] [--no-jev] [--no-s1] [--json]\n       heijunka route --eval [file]\n');
    return 2;
  }
  const decision = await routeBrief({
    db: ctx.db,
    project: ctx.project,
    policy,
    brief,
    role: flagString(args, "role"),
    effort: flagString(args, "effort") as Effort | undefined,
    noJev,
    noS1,
    actor: ctx.me.id,
  });
  out(args.flags.json ? JSON.stringify(decision, null, 2) : formatDecision(decision));
  return 0;
}
