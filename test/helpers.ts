import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A throwaway HEIJUNKA_HOME plus an env object pointing at it. */
export function tempHome(): { dir: string; env: Record<string, string>; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "heijunka-test-"));
  return {
    dir,
    env: { HEIJUNKA_HOME: dir },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
