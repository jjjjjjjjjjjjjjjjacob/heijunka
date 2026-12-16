// A model-free harness for tests and CI. It reads the message ids from the mail prompt and
// replies to each one through the heijunka CLI, the way an agent calls the heijunka `reply` tool.
// Body: "fake <instance>: <first line of the message>". A message that contains
// "[fake:silent]" gets no reply, so tests can check the runner's posted result.
// Tasks: a `task:<id>` message that contains "[fake:complete]" is completed with command-log
// evidence. A `verify:<id>` message gets a pass verdict, or a fail when it contains "[fake:fail]".
// auth.txt in the run dir says whether the run env holds the Claude sign-in (present or absent).

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../exec.ts";
import type { HarnessRunner, RunOutcome, RunSpec } from "../types.ts";

export const fakeRunner: HarnessRunner = {
  id: "fake",
  capabilities: { resume: true, inject: false, pin: false, skillDeny: false },

  async run(spec: RunSpec): Promise<RunOutcome> {
    writeFileSync(join(spec.runDir, "system.md"), spec.systemPrompt);
    writeFileSync(join(spec.runDir, "prompt.md"), spec.prompt);
    // Whether the run got the Claude sign-in. Never the value.
    writeFileSync(join(spec.runDir, "auth.txt"), `CLAUDE_CODE_OAUTH_TOKEN=${spec.env.CLAUDE_CODE_OAUTH_TOKEN ? "present" : "absent"}\n`);
    const sessionId = spec.resumeSessionId ?? `fake-${spec.runId}`;
    spec.onSession?.(sessionId);
    const blocks = spec.prompt.split(/^--- /m).slice(1);
    const heijunka = (args: string[]) =>
      run([...spec.heijunkaCommand, ...args], { cwd: spec.cwd, env: { ...spec.env, ...spec.mcpEnv }, replaceEnv: true, timeoutMs: 30_000 });
    for (const block of blocks) {
      const id = /^(\w{26}) from/.exec(block)?.[1];
      if (!id) continue;
      const subject = /\): (task|verify):([0-9A-Z]{26})$/m.exec(block.split("\n")[0] ?? "");
      if (subject?.[1] === "verify") {
        const verdict = block.includes("[fake:fail]") ? "fail" : "pass";
        const r = await heijunka(["verify", subject[2]!, "--verdict", verdict, `fake ${spec.instanceId} checked it`]);
        if (r.code !== 0) return { ok: false, sessionId, finalText: "", exitCode: r.code, error: r.stderr.trim() };
        continue;
      }
      if (block.includes("[fake:silent]")) continue;
      const first = block.split("\n")[1]?.trim() ?? "";
      const r = await heijunka(["reply", id, `fake ${spec.instanceId}: ${first}`]);
      if (r.code !== 0) return { ok: false, sessionId, finalText: "", exitCode: r.code, error: r.stderr.trim() };
      if (subject?.[1] === "task" && block.includes("[fake:complete]")) {
        const c = await heijunka(["task", "complete", subject[2]!, "--summary", `fake ${spec.instanceId} did it`, "--evidence", "command-log=fake: true (exit 0)"]);
        if (c.code !== 0) return { ok: false, sessionId, finalText: "", exitCode: c.code, error: c.stderr.trim() };
      }
    }
    const finalText = `fake ${spec.instanceId} handled ${blocks.length} message(s)`;
    writeFileSync(join(spec.runDir, "last.txt"), finalText);
    return { ok: true, sessionId, finalText, exitCode: 0 };
  },
};
