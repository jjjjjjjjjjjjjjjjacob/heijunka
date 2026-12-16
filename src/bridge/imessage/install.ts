// Build and install the iMessage bridge agent.
//
// The agent binary lives at <state>/bin/heijunka-imessage, with the hash of the code it bundles in
// heijunka-imessage.hash next to it. A rebuild changes the binary's identity, and macOS then drops
// its Full Disk Access grant, so heijunka rebuilds only when that hash changes.
//
// Source: src/bridge/imessage/agent.ts when heijunka runs from its source tree (or the compiled
// dist/heijunka next to it). An npm install has only the bundle (dist/heijunka.js); the agent is
// then the whole bundle, and launchd runs it as `heijunka-imessage bridge imessage run`.

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { run } from "../../adapters/exec.ts";
import { paths } from "../../core/paths.ts";
import { selfCommand } from "../../core/self.ts";
import { heijunkaRoot } from "../../install/install.ts";
import { installAgent, jobEnv, plistPath, removeAgent } from "../../launchd/launchd.ts";

/** The launchd job that starts agent runs for the bridge (see installBridge). */
export const WAKE_LABEL = "ai.heijunka.bridge.wake";
import { BridgeError } from "./chatdb.ts";

type Env = Record<string, string | undefined>;

export const IMESSAGE_LABEL = "ai.heijunka.bridge.imessage";
export const FDA_PANE_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";
const AGENT_REL = join("src", "bridge", "imessage", "agent.ts");

export function agentBinPath(env: Env = process.env): string {
  return join(paths(env).state, "bin", "heijunka-imessage");
}

export function agentLogPath(env: Env = process.env): string {
  return join(paths(env).state, "bridge-imessage.log");
}

export type AgentSource = { entry: string; kind: "source" | "bundle"; root: string };

/** The file the agent binary is built from. */
export function agentSource(env: Env = process.env): AgentSource {
  const local = resolve(import.meta.dir, "agent.ts");
  if (existsSync(local)) return { entry: local, kind: "source", root: resolve(import.meta.dir, "..", "..", "..") };
  const root = heijunkaRoot(env);
  if (root && existsSync(join(root, AGENT_REL))) return { entry: join(root, AGENT_REL), kind: "source", root };
  if (Bun.main.endsWith(".js") && existsSync(Bun.main)) return { entry: Bun.main, kind: "bundle", root: dirname(dirname(Bun.main)) };
  throw new BridgeError("Heijunka cannot find the bridge source. Set HEIJUNKA_REPO to the heijunka source tree.", "build");
}

/** The program launchd runs for this source kind. */
export function agentProgram(source: AgentSource, env: Env = process.env): string[] {
  const bin = agentBinPath(env);
  return source.kind === "source" ? [bin] : [bin, "bridge", "imessage", "run"];
}

function compiled(): boolean {
  return Bun.main.startsWith("/$bunfs") || Bun.main.includes("~BUN");
}

/** A bun that can run `bun build --compile`: this process when it is bun, else bun on PATH or the npm dependency. */
export function bunExecutable(source: AgentSource): string {
  if (!compiled()) return process.execPath;
  const found = Bun.which("bun") ?? [join(source.root, "node_modules", "bun", "bin", "bun.exe")].find((p) => existsSync(p));
  if (!found) throw new BridgeError("The bridge build needs bun. Install it: curl -fsSL https://bun.sh/install | bash", "build");
  return found;
}

/** Hash of the code the binary would bundle, plus the bun version that compiles it. */
export async function agentHash(source: AgentSource): Promise<string> {
  const hash = createHash("sha256").update(`bun ${Bun.version}\n${source.kind}\n`);
  if (source.kind === "bundle") return hash.update(readFileSync(source.entry)).digest("hex");
  // Minified, as the compile step builds it. An unminified bundle has path comments relative to
  // the working directory, so the hash (and the binary's Full Disk Access) would change with it.
  const out = await Bun.build({ entrypoints: [source.entry], target: "bun", minify: true });
  if (!out.success) throw new BridgeError(`The bridge bundle failed: ${out.logs.map(String).join("\n")}`, "build");
  for (const artifact of out.outputs) hash.update(await artifact.text());
  return hash.digest("hex");
}

export type BuildResult = { path: string; built: boolean; hash: string; source: AgentSource };

/** Build the agent binary when its hash changed (or with force). */
export async function ensureAgentBinary(options: { env?: Env; force?: boolean; exec?: typeof run } = {}): Promise<BuildResult> {
  const env = options.env ?? process.env;
  const source = agentSource(env);
  const path = agentBinPath(env);
  const hashFile = `${path}.hash`;
  const hash = await agentHash(source);
  const current = existsSync(hashFile) ? readFileSync(hashFile, "utf8").trim() : "";
  if (!options.force && current === hash && existsSync(path)) return { path, built: false, hash, source };
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.build-${process.pid}`;
  const exec = options.exec ?? run;
  const r = await exec([bunExecutable(source), "build", "--compile", "--minify", source.entry, "--outfile", tmp], { cwd: source.root, timeoutMs: 180_000 });
  if (r.code !== 0 || !existsSync(tmp)) {
    rmSync(tmp, { force: true });
    throw new BridgeError(`bun build --compile failed: ${(r.stderr || r.stdout).trim()}`, "build");
  }
  chmodSync(tmp, 0o755);
  // Rename, so a running agent keeps its old file until launchd restarts it.
  renameSync(tmp, path);
  writeFileSync(hashFile, `${hash}\n`);
  return { path, built: true, hash, source };
}

/** The steps the owner follows once, in System Settings. */
export function permissionSteps(bin: string): string[] {
  return [
    "Give the bridge agent Full Disk Access, so it can read chat.db:",
    "  1. Open System Settings > Privacy & Security > Full Disk Access.",
    "  2. Click +. Press Cmd+Shift+G and paste this path:",
    `     ${bin}`,
    "  3. Make sure the switch for heijunka-imessage is on.",
    "The agent tries chat.db again on each poll. You do not need to restart it.",
    "The first reply asks for Automation access to Messages. Click Allow.",
    "Open the Full Disk Access pane: heijunka bridge imessage install --open",
  ];
}

export type InstallResult = { build: BuildResult; plist: string };

export async function installBridge(options: { env?: Env; force?: boolean; exec?: typeof run } = {}): Promise<InstallResult> {
  const env = options.env ?? process.env;
  const build = await ensureAgentBinary(options);
  const jobs = jobEnv(env);
  // Runs that a tick wakes start through HEIJUNKA_BIN. Inside the agent binary, selfCommand()
  // would name the agent itself, which has no `__run`.
  if (!jobs.HEIJUNKA_BIN) jobs.HEIJUNKA_BIN = selfCommand().join(" ");
  // A dry run: install with HEIJUNKA_IMESSAGE_SEND_LOG set, and the agent logs its sends instead.
  for (const key of ["HEIJUNKA_IMESSAGE_DB", "HEIJUNKA_IMESSAGE_SEND_LOG"]) if (env[key]) jobs[key] = env[key]!;
  const log = agentLogPath(env);
  // The agent holds Full Disk Access, and TCC can pass that on to its child processes. So the
  // agent never starts agent runs itself: it kicks a second launchd job that runs
  // `heijunka watch --once`. launchd starts that job, so the job and its runs have no Full Disk Access.
  const wakeProgram = [...jobs.HEIJUNKA_BIN.split(" "), "watch", "--once"];
  await installAgent(
    { label: WAKE_LABEL, program: wakeProgram, env: { ...jobs, HEIJUNKA_WATCH_STRANDED_MS: "0" }, abandonProcessGroup: true, stdout: log, stderr: log },
    env,
  );
  const plist = await installAgent(
    { label: IMESSAGE_LABEL, program: agentProgram(build.source, env), env: { ...jobs, HEIJUNKA_BRIDGE_WAKE: "launchd" }, keepAlive: true, stdout: log, stderr: log },
    env,
  );
  return { build, plist };
}

export async function uninstallBridge(options: { env?: Env; purge?: boolean } = {}): Promise<{ removed: boolean; purged: string[] }> {
  const env = options.env ?? process.env;
  const removed = await removeAgent(IMESSAGE_LABEL, env);
  await removeAgent(WAKE_LABEL, env);
  const purged: string[] = [];
  if (options.purge) {
    for (const file of [agentBinPath(env), `${agentBinPath(env)}.hash`]) {
      if (!existsSync(file)) continue;
      rmSync(file, { force: true });
      purged.push(file);
    }
  }
  return { removed, purged };
}

export function bridgePlistPath(env: Env = process.env): string {
  return plistPath(IMESSAGE_LABEL, env);
}
