// Preloaded before every test file (bunfig.toml). Code that falls back to process.env (audit(),
// paths()) must never reach the owner's real ~/.config/heijunka or ~/.local/state/heijunka.
// Tests that need their own home still pass an env object; this only covers the fallback.

import { existsSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

// If an outer sandbox sets TMPDIR inside $HOME (e.g. ~/.t3/...), keep test temp directories under
// /tmp so fake-SSH remote path rewriting and non-dot worktree assertions behave deterministically.
if (process.platform !== "win32" && existsSync("/tmp")) {
  const home = resolve(homedir());
  const cur = resolve(tmpdir());
  if (cur === home || cur.startsWith(`${home}/`)) process.env.TMPDIR = "/tmp";
}

process.env.HEIJUNKA_HOME = mkdtempSync(join(tmpdir(), "heijunka-test-process-"));
delete process.env.HEIJUNKA_CONFIG_HOME;
delete process.env.HEIJUNKA_STATE_HOME;
