// Adapter detector registry. Built-in harnesses + user-configured custom CLI adapters in policy.adapters.

import type { Policy } from "../core/schema.ts";
import { agyDetector } from "./agy/index.ts";
import { claudeDetector } from "./claude/detect.ts";
import { codexDetector } from "./codex/detect.ts";
import { createCustomDetector } from "./custom/index.ts";
import { opencodeDetector } from "./opencode/index.ts";
import { piDetector } from "./pi/index.ts";
import type { HarnessDetector } from "./types.ts";

export const DETECTORS: Record<string, HarnessDetector> = {
  claude: claudeDetector,
  codex: codexDetector,
  agy: agyDetector,
  opencode: opencodeDetector,
  pi: piDetector,
};

export function allDetectors(policy?: Pick<Policy, "adapters"> | null): Record<string, HarnessDetector> {
  const out: Record<string, HarnessDetector> = { ...DETECTORS };
  for (const [id, cfg] of Object.entries(policy?.adapters ?? {})) {
    out[id] = createCustomDetector(id, cfg);
  }
  return out;
}
