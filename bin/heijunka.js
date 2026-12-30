#!/usr/bin/env node
// npm entry point. It works under Node (npx, npm i -g) and Bun. In order:
//   1. the compiled binary from the matching platform package (@heijunka/<os>-<arch>), when npm
//      installed it as an optional dependency: fastest start, no Bun needed;
//   2. the system bun with the bundle;
//   3. the bun binary from the `bun` dependency with the bundle.

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { constants } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(root, "dist", "heijunka.js");
const binary = platformBinary();

if (binary) {
  if (process.env.HEIJUNKA_DEBUG) process.stderr.write(`heijunka: running ${binary}\n`);
  // The binary finds the plugins and skills through HEIJUNKA_REPO: they live in this package.
  launch(binary, process.argv.slice(2));
} else if (process.versions.bun) {
  await import(script);
} else {
  const bun = findBun();
  if (!bun) {
    process.stderr.write("heijunka needs Bun. Install it: curl -fsSL https://bun.sh/install | bash\n");
    process.exit(1);
  }
  launch(bun, [script, ...process.argv.slice(2)]);
}

function launch(command, args) {
  const child = spawn(command, args, { stdio: "inherit", env: { HEIJUNKA_REPO: root, ...process.env } });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => child.kill(signal));
  }
  child.once("error", (error) => {
    process.stderr.write(`heijunka: ${error.message}\n`);
    process.exitCode = 1;
  });
  child.once("close", (code, signal) => {
    process.exitCode = code ?? (signal ? 128 + constants.signals[signal] : 1);
  });
}

function findBun() {
  const which = spawnSync(process.platform === "win32" ? "where" : "which", ["bun"], { encoding: "utf8" });
  const found = which.status === 0 ? which.stdout.trim().split(/\r?\n/)[0] : "";
  if (found && existsSync(found)) return found;
  try {
    const bin = join(dirname(createRequire(import.meta.url).resolve("bun/package.json")), "bin", "bun.exe");
    return existsSync(bin) ? bin : null;
  } catch {
    return null;
  }
}

function platformBinary() {
  if (process.env.HEIJUNKA_NO_PLATFORM_BINARY) return null;
  try {
    const pkg = createRequire(import.meta.url).resolve(`@heijunka/${process.platform}-${process.arch}/package.json`);
    const bin = join(dirname(pkg), "bin", "heijunka");
    return existsSync(bin) ? bin : null;
  } catch {
    return null;
  }
}
