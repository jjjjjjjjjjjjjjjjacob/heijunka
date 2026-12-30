import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dir, "../src/cli/main.ts");
const invoke = (path: string, ...args: string[]) => Bun.spawn([process.execPath, cli, "cloud", ...args], {
  env: { ...process.env, PATH: path }, stdout: "pipe", stderr: "pipe",
});

test("cloud help works locally and reports missing Scratchi on connect", async () => {
  const help = invoke("", "--help");
  expect(await new Response(help.stdout).text()).toContain("heijunka cloud disconnect PROJECT_ID SOURCE_ID");
  expect(await help.exited).toBe(0);
  const missing = invoke("", "connect", "project");
  expect(await new Response(missing.stderr).text()).toContain("Scratchi CLI on PATH");
  expect(await missing.exited).toBe(1);
});

test("cloud passes literal arguments and preserves the Scratchi exit status", async () => {
  const dir = mkdtempSync(join(tmpdir(), "heijunka-cloud-"));
  try {
    writeFileSync(join(dir, "scratchi"), `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2))); process.exit(23);\n`, { mode: 0o700 });
    for (const args of [["connect", "one", "--label", "Workstation $(false); *", "--details", "--capacity", "--once"],
      ["status", "one"], ["disconnect", "one", "source"]]) {
      const child = invoke(dir, ...args);
      expect(await new Response(child.stdout).json()).toEqual(["heijunka", ...args]);
      expect(await child.exited).toBe(23);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cloud forwards the stop signal to the foreground publisher", async () => {
  const dir = mkdtempSync(join(tmpdir(), "heijunka-cloud-signal-"));
  try {
    writeFileSync(join(dir, "scratchi"), `#!${process.execPath}\nprocess.on("SIGTERM", () => process.exit(42)); process.stdout.write("ready"); setInterval(() => {}, 1000);\n`, { mode: 0o700 });
    const child = invoke(dir, "connect", "project");
    try {
      const reader = child.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready");
      child.kill("SIGTERM");
      expect(await child.exited).toBe(42);
    } finally {
      child.kill();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the npm launcher forwards a direct stop to the dashboard and waits for it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "heijunka-launcher-"));
  try {
    const launcher = join(dir, "launcher.mjs");
    copyFileSync(join(import.meta.dir, "../bin/heijunka.js"), launcher);
    writeFileSync(join(dir, "bun"), `#!${process.execPath}
process.once("SIGTERM", () => process.exit(42));
process.stdout.write("ready");
setTimeout(() => process.exit(1), 2500);
`, { mode: 0o700 });
    const child = Bun.spawn(["node", launcher, "ui"], {
      env: { ...process.env, PATH: dir + ":" + process.env.PATH, HEIJUNKA_NO_PLATFORM_BINARY: "1" },
      stdout: "pipe", stderr: "inherit",
    });
    try {
      const reader = child.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready");
      child.kill("SIGTERM");
      expect(await child.exited).toBe(42);
    } finally {
      child.kill();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
