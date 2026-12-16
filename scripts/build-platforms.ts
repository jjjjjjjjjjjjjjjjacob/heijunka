// Build one npm package per platform with a compiled heijunka binary (sub-plan 15.1). The main
// `heijunka` package lists them as optionalDependencies; npm installs only the one whose `os` and
// `cpu` match, and bin/heijunka.js runs it. Without one, the launcher falls back to Bun + the bundle.
//
//   bun scripts/build-platforms.ts            build all targets into npm/<platform>/
//   bun scripts/build-platforms.ts darwin-arm64

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const PLATFORMS = [
  { id: "darwin-arm64", os: "darwin", cpu: "arm64" },
  { id: "darwin-x64", os: "darwin", cpu: "x64" },
  { id: "linux-x64", os: "linux", cpu: "x64" },
  { id: "linux-arm64", os: "linux", cpu: "arm64" },
] as const;

export const packageName = (id: string) => `@heijunka/${id}`;

const root = resolve(import.meta.dir, "..");
const main = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string; repository: unknown; license: string };
const wanted = process.argv.slice(2);

for (const p of PLATFORMS.filter((p) => !wanted.length || wanted.includes(p.id))) {
  const dir = join(root, "npm", p.id);
  mkdirSync(join(dir, "bin"), { recursive: true });
  const outfile = join(dir, "bin", "heijunka");
  const build = Bun.spawnSync(
    ["bun", "build", "--compile", "--minify", "--bytecode", `--target=bun-${p.os}-${p.cpu}`, join(root, "src", "cli", "main.ts"), "--outfile", outfile],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  if (build.exitCode !== 0) {
    process.stderr.write(`${p.id}: build failed\n${build.stderr.toString()}`);
    process.exit(1);
  }
  chmodSync(outfile, 0o755);
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: packageName(p.id),
        version: main.version,
        description: `The heijunka binary for ${p.os} ${p.cpu}. Install heijunka, not this package.`,
        os: [p.os],
        cpu: [p.cpu],
        files: ["bin/"],
        license: main.license,
        repository: main.repository,
        publishConfig: { access: "public" },
      },
      null,
      2,
    )}\n`,
  );
  process.stdout.write(`${p.id}: ${outfile}\n`);
}
