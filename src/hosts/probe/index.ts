// One probe per platform. A new platform is a new file and one row here.
// HEIJUNKA_MEASURE_FILE replaces the reading with a JSON Measured, for tests and dry runs.

import { readFileSync } from "node:fs";
import type { Measured } from "../admission.ts";
import type { Env } from "./common.ts";
import { measureDarwin } from "./darwin.ts";
import { measureLinux } from "./linux.ts";

const PROBES: Partial<Record<NodeJS.Platform, (env: Env) => Measured>> = {
  darwin: measureDarwin,
  linux: measureLinux,
};

export class UnsupportedPlatform extends Error {
  constructor(platform: string) {
    super(`heijunka cannot measure ${platform} hosts yet (supported: ${Object.keys(PROBES).join(", ")})`);
    this.name = "UnsupportedPlatform";
  }
}

export function measure(env: Env = process.env, platform: NodeJS.Platform = process.platform): Measured {
  if (env.HEIJUNKA_MEASURE_FILE) return JSON.parse(readFileSync(env.HEIJUNKA_MEASURE_FILE, "utf8")) as Measured;
  const probe = PROBES[platform];
  if (!probe) throw new UnsupportedPlatform(platform);
  return probe(env);
}
