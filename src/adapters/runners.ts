// Run adapters by harness id. Kept apart from DETECTORS so fast commands do not load runners.

import type { Policy } from "../core/schema.ts";
import { agyRunner } from "./agy/index.ts";
import { claudeRunner } from "./claude/run.ts";
import { codexRunner } from "./codex/run.ts";
import { createCustomRunner } from "./custom/index.ts";
import { fakeRunner } from "./fake/run.ts";
import { opencodeRunner } from "./opencode/index.ts";
import { piRunner } from "./pi/index.ts";
import type { HarnessRunner } from "./types.ts";

export const RUNNERS: Record<string, HarnessRunner> = {
  claude: claudeRunner,
  codex: codexRunner,
  agy: agyRunner,
  opencode: opencodeRunner,
  pi: piRunner,
  // Model-free harness for tests and CI. A role opts in with `harness: fake`.
  fake: fakeRunner,
};

export function allRunners(policy?: Pick<Policy, "adapters"> | null): Record<string, HarnessRunner> {
  const out: Record<string, HarnessRunner> = { ...RUNNERS };
  for (const [id, cfg] of Object.entries(policy?.adapters ?? {})) {
    out[id] = createCustomRunner(id, cfg);
  }
  return out;
}

export function resolveRunner(id: string, policy?: Pick<Policy, "adapters"> | null): HarnessRunner | null {
  if (RUNNERS[id]) return RUNNERS[id]!;
  const custom = policy?.adapters?.[id];
  return custom ? createCustomRunner(id, custom) : null;
}
