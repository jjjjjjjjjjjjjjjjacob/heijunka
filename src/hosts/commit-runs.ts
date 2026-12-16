// A run of one commit. `heijunka run --commit <rev>` runs its command in a clean, temporary work tree
// of exactly that commit, on the host that the lease names. For another host, this side first pushes
// the commit into that host's clone of the repository (the same path under its home), at a ref of
// the run. The holder on the host makes the tree, runs the command in it, and removes the tree and
// the ref after the command's group ends. A host whose heijunka cannot do this gets no such run.
// Each run has its own id (lease id plus a nonce): runs under one lease never share a tree or a ref.
// A run that ends without that cleanup (a holder killed by SIGKILL, a run killed between the send
// and the holder's start, a send that timed out after the ref was written) leaves its tree and ref
// to the reaper, which `heijunka watch` and each holder's start run on the host. The trees live
// in `runTreesDir`, not in the temp dir: macOS deletes files there that are 3 days old (dirhelper,
// 03:35 daily), and bun gives node_modules its cache's old file times.

import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { run } from "../adapters/exec.ts";
import { audit } from "../core/audit.ts";
import { tryLock, unlockAndRemove } from "../core/flock.ts";
import { paths, slugify, stateHome } from "../core/paths.ts";
import { processStarted } from "../core/procs.ts";
import type { Host } from "../core/schema.ts";
import type { Db } from "../store/db.ts";
import { isPidAlive } from "../store/repo.ts";
import { MUX_REFUSED, resolveRemoteDir, resolveRemotePathRaw, shellArgs, sshArgv, sshProgram, underHome } from "./access.ts";
import { endGroup, STOP_GRACE_MS } from "./groups.ts";
import { activeLeases, getLease } from "./leases.ts";

type Env = Record<string, string | undefined>;

/**
 * The commit, the caller's work tree that names it, and the repository that holds both. `subdir`:
 * where `dir` sits in its work tree ("" at the top), so the run starts at the same place in its tree.
 */
export type CommitSource = { sha: string; dir: string; repo: string; subdir: string };

export const newRunId = (leaseId: string) => `${leaseId}-${randomBytes(4).toString("hex")}`;

/** The ref that keeps a pushed commit on the host until its run ends. */
export const runRef = (runId: string) => `refs/heijunka/runs/${runId}`;

/** The state directory of the default hub: no HEIJUNKA_HOME, HEIJUNKA_STATE_HOME or XDG_STATE_HOME. */
const defaultState = () => stateHome({});

/**
 * Where the hub makes its run trees. A run's tools see the tree's absolute path, so it has no dot
 * directory: a `.local` exclusion in a repository's Biome config matched the whole tree under
 * `~/.local/state` (round 4) and ignored every file. On macOS the default hub uses
 * `~/Library/Caches/heijunka/run-trees`: no dot, outside the temp dir that dirhelper cleans (it
 * cleans only /var/folders), and out of Time Machine by default. On Linux it uses
 * `/var/tmp/heijunka-<uid>/run-trees`: every XDG directory sits under a dot directory, and
 * systemd-tmpfiles ages /var/tmp by atime, mtime and ctime together, so a new tree whose
 * node_modules has old mtimes still has a new ctime. Any other hub (its own
 * HEIJUNKA_HOME, HEIJUNKA_STATE_HOME or XDG_STATE_HOME: a test, a second hub) keeps them in its
 * state directory, so two hubs never share one: each reaper takes the trees in its directory as its
 * own. The choice reads the resolved state directory and the same home as paths.ts (homedir()).
 */
export function runTreesDir(env: Env, platform: NodeJS.Platform = process.platform): string {
  const state = stateHome(env);
  if (resolve(state) !== resolve(defaultState())) return join(state, "run-trees");
  if (platform === "darwin") return join(homedir(), "Library", "Caches", "heijunka", "run-trees");
  if (platform === "linux") return join("/var/tmp", `heijunka-${process.getuid?.() ?? 0}`, "run-trees");
  return join(state, "run-trees");
}

/**
 * Where the hub stores reusable warm worktree pool slots (`runs.warm_pool`). Uses the same non-dot
 * roots as `runTreesDir` (never under `.local`) so linters never ignore pooled worktrees.
 */
export function runPoolDir(env: Env, platform: NodeJS.Platform = process.platform): string {
  const state = stateHome(env);
  if (resolve(state) !== resolve(defaultState())) return join(state, "run-pool");
  if (platform === "darwin") return join(homedir(), "Library", "Caches", "heijunka", "run-pool");
  if (platform === "linux") return join("/var/tmp", `heijunka-${process.getuid?.() ?? 0}`, "run-pool");
  return join(state, "run-pool");
}

/** Default number of warm worktree pool slots per repository. */
export const DEFAULT_WARM_POOL_SLOTS = 2;

export type PoolSlot = {
  slot: number;
  tree: string;
  lockFd: number | null;
  lockFile: string;
};

/** Per-repository directory inside `runPoolDir`. */
export function repoPoolDir(env: Env, repo: string): string {
  let canonicalRepo = resolve(repo);
  try {
    canonicalRepo = realpathSync(repo);
  } catch {
    // Non-existent repo path falls back to resolved path.
  }
  const slug = slugify(basename(canonicalRepo)) || "repo";
  const hash = createHash("sha256").update(canonicalRepo).digest("hex").slice(0, 12);
  return join(runPoolDir(env), `${slug}-${hash}`);
}

/**
 * Acquire an unused warm pool slot for `repo` (0 .. maxSlots - 1). Returns null when all slots are
 * currently locked so callers can cleanly fall back to an ephemeral run tree.
 */
export function acquirePoolSlot(env: Env, repo: string, maxSlots: number): PoolSlot | null {
  if (maxSlots <= 0) return null;
  const dir = repoPoolDir(env, repo);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const realDir = realpathSync(dir);
  for (let i = 0; i < maxSlots; i++) {
    const lockFile = join(realDir, `slot-${i}.lock`);
    const fd = tryLock(lockFile);
    if (fd === "busy") continue;
    if (typeof fd === "number") {
      try {
        ftruncateSync(fd, 0);
        writeSync(fd, JSON.stringify({ pid: process.pid, repo, slot: i, at: Date.now() }));
      } catch {
        // Lock is still held by fd even if metadata write fails.
      }
    }
    return { slot: i, tree: join(realDir, `slot-${i}`), lockFd: fd, lockFile };
  }
  return null;
}

/** Release a warm pool slot back to the pool, keeping its worktree and node_modules intact. */
export function releasePoolSlot(slot: PoolSlot): void {
  if (typeof slot.lockFd === "number") unlockAndRemove(slot.lockFd, slot.lockFile);
}

/**
 * Prepare a warm pool slot for `sha`: reuses the existing worktree via forced detached checkout +
 * clean (preserving `node_modules`, `.turbo`, and `.heijunka-deps-hash`), or creates it once.
 */
export async function preparePoolTree(repo: string, sha: string, tree: string): Promise<string | null> {
  if (existsSync(join(tree, ".git"))) {
    const checkout = await run(["git", "-C", tree, "-c", "core.hooksPath=/dev/null", "checkout", "--detach", "--force", sha], { timeoutMs: TREE_TIMEOUT_MS });
    if (checkout.code === 0) {
      const clean = await run(["git", "-C", tree, "clean", "-fdx", "-e", "node_modules", "-e", ".turbo", "-e", DEPS_HASH_FILE], { timeoutMs: TREE_TIMEOUT_MS });
      if (clean.code === 0) return null;
    }
    // Worktree is corrupt or diverged beyond recovery; recreate it cleanly.
    await removeRunTree(repo, tree);
  } else if (existsSync(tree)) {
    rmSync(tree, { recursive: true, force: true });
  }
  return addRunTree(repo, sha, tree);
}

/** Supported lockfiles hashed for warm-pool dependency skip detection. */
export const LOCKFILES = [
  { file: "bun.lock", installer: ["bun", "install", "--frozen-lockfile"] },
  { file: "bun.lockb", installer: ["bun", "install", "--frozen-lockfile"] },
  { file: "pnpm-lock.yaml", installer: ["pnpm", "install", "--frozen-lockfile"] },
  { file: "package-lock.json", installer: ["npm", "ci"] },
  { file: "yarn.lock", installer: ["yarn", "install", "--frozen-lockfile"] },
] as const;

export const DEPS_HASH_FILE = ".heijunka-deps-hash";

/** Root config files whose changes affect installed dependencies beyond lockfiles. */
const DEPS_CONFIG_FILES = ["package.json", "bunfig.toml", ".npmrc"] as const;

export type LockfileState = { lockfile: string; hash: string; installer: readonly string[] };

/** Recursively list all files under `relDir` inside `root` as deterministically sorted POSIX paths. */
function listRelativeFiles(root: string, relDir: string): string[] {
  const absDir = join(root, relDir);
  if (!existsSync(absDir)) return [];
  const out: string[] = [];
  const walk = (currentRel: string) => {
    let entries;
    try {
      entries = readdirSync(join(root, currentRel), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const nextRel = `${currentRel}/${entry.name}`;
      if (entry.isDirectory()) walk(nextRel);
      else if (entry.isFile() || entry.isSymbolicLink()) out.push(nextRel);
    }
  };
  walk(relDir);
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Hash all dependency inputs in `tree`: lockfiles, root `package.json`, `bunfig.toml`, `.npmrc`,
 * and every file under `patches/` (sorted by relative path). Returns null if no lockfile exists.
 */
export function computeLockfileState(tree: string): LockfileState | null {
  const present = LOCKFILES.filter((entry) => existsSync(join(tree, entry.file)));
  if (!present.length) return null;
  const hasher = createHash("sha256");
  const addFile = (relPath: string) => {
    const full = join(tree, relPath);
    if (!existsSync(full)) return;
    hasher.update(relPath);
    hasher.update("\0");
    hasher.update(readFileSync(full));
    hasher.update("\0");
  };
  for (const entry of present) addFile(entry.file);
  for (const file of DEPS_CONFIG_FILES) addFile(file);
  for (const patchFile of listRelativeFiles(tree, "patches")) addFile(patchFile);
  const primary = present[0]!;
  return { lockfile: primary.file, hash: hasher.digest("hex"), installer: primary.installer };
}

/** Compute the warm-pool dependency hash for `tree`, or null if no supported lockfile exists. */
export function depsHash(tree: string): string | null {
  return computeLockfileState(tree)?.hash ?? null;
}

/** True when `node_modules` is present and `.heijunka-deps-hash` matches `expectedHash`. */
export function isDepsWarm(tree: string, expectedHash: string): boolean {
  if (!existsSync(join(tree, "node_modules"))) return false;
  try {
    return readFileSync(join(tree, DEPS_HASH_FILE), "utf8").trim() === expectedHash;
  } catch {
    return false;
  }
}

export function writeDepsHash(tree: string, hash: string): void {
  writeWhole(join(tree, DEPS_HASH_FILE), `${hash}\n`);
}

export function clearDepsHash(tree: string): void {
  rmSync(join(tree, DEPS_HASH_FILE), { force: true });
}

/** Clean up dead/stale lockfiles and corrupt worktree dirs inside `runPoolDir`. */
export function reapPoolSlots(env: Env): string[] {
  const root = runPoolDir(env);
  if (!existsSync(root)) return [];
  const cleaned: string[] = [];
  for (const repoEntry of listed(root)) {
    const dir = join(root, repoEntry);
    for (const file of listed(dir)) {
      if (!file.endsWith(".lock")) continue;
      const lockPath = join(dir, file);
      const fd = tryLock(lockPath);
      if (fd === "busy") continue;
      const slotName = file.slice(0, -5);
      const slotTree = join(dir, slotName);
      try {
        if (existsSync(slotTree) && !existsSync(join(slotTree, ".git"))) {
          rmSync(slotTree, { recursive: true, force: true });
        }
      } finally {
        if (typeof fd === "number") unlockAndRemove(fd, lockPath);
        else rmSync(lockPath, { force: true });
      }
      cleaned.push(`${repoEntry}/${slotName}`);
    }
  }
  return cleaned;
}

/** Where 1bd3857 made the default hub's run trees; the reaper still knows them as the hub's own. */
const oldTreesDir = (env: Env) => join(stateHome(env), "run-trees");

/**
 * The work tree of a run, in the hub's run-trees directory, which this makes. A real path: git
 * lists real paths, and the reaper knows the hub's trees by their directory.
 */
export function runTree(env: Env, runId: string): string {
  mkdirSync(runTreesDir(env), { recursive: true, mode: 0o700 });
  return join(realpathSync(runTreesDir(env)), `heijunka-run-${runId}`);
}

const TREE_TIMEOUT_MS = 10 * 60_000;
/** Two sends (a send and its one retry) fit in a run lease's life (10 min): nothing renews the lease until the holder starts. */
const SEND_TIMEOUT_MS = 4 * 60_000;
const lastLine = (r: { stdout: string; stderr: string; code: number | null }) => (r.stderr || r.stdout).trim().split("\n").at(-1) || `exit ${r.code}`;

/** The commit that `rev` names in `dir`, and its repository: the main checkout's top, or a bare repository. */
export async function commitSource(dir: string, rev: string): Promise<CommitSource | { error: string }> {
  const sha = await run(["git", "-C", dir, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { timeoutMs: 10_000 });
  if (sha.code !== 0) return { error: `--commit ${rev} names no commit in ${dir}.` };
  const common = await run(["git", "-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeoutMs: 10_000 });
  if (common.code !== 0) return { error: `${dir} is not in a git repository: ${lastLine(common)}` };
  const gitDir = common.stdout.trim();
  const prefix = await run(["git", "-C", dir, "rev-parse", "--show-prefix"], { timeoutMs: 10_000 });
  const subdir = prefix.code === 0 ? prefix.stdout.trim().replace(/\/$/, "") : "";
  return { sha: sha.stdout.trim(), dir, repo: basename(gitDir) === ".git" ? dirname(gitDir) : gitDir, subdir };
}

/**
 * A commit of the work tree at `dir` as it is now: HEAD plus its staged, unstaged and untracked files
 * that git does not ignore. A temporary copy of the work tree's index takes them (`git add -A`), so
 * the caller's index, files and refs stay as they are. No ref here names the commit; the run's ref
 * holds it on the host. A tree equal to HEAD's uses HEAD itself. `changed`: the files that differ
 * from HEAD. `outside`: `dir` is in no git work tree.
 */
export async function snapshotSource(dir: string): Promise<(CommitSource & { changed: number }) | { error: string; outside?: true }> {
  const git = (args: string[], env?: Env) => run(["git", "-C", dir, ...args], { timeoutMs: TREE_TIMEOUT_MS, env });
  const inside = await git(["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") return { error: `${dir} is not in a git work tree.`, outside: true };
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (head.code !== 0) return { error: `${dir} has no commit yet.` };
  const index = (await git(["rev-parse", "--path-format=absolute", "--git-path", "index"])).stdout.trim();
  const tmp = mkdtempSync(join(tmpdir(), "heijunka-snapshot-"));
  try {
    const env = { GIT_INDEX_FILE: join(tmp, "index") };
    if (existsSync(index)) copyFileSync(index, env.GIT_INDEX_FILE);
    // From the top, so that -A takes the whole tree whatever --dir is.
    const top = (await git(["rev-parse", "--show-toplevel"])).stdout.trim();
    const add = await run(["git", "-C", top, "add", "-A"], { timeoutMs: TREE_TIMEOUT_MS, env });
    if (add.code !== 0) return { error: `cannot snapshot ${dir}: ${lastLine(add)}` };
    const tree = await git(["write-tree"], env);
    if (tree.code !== 0) return { error: `cannot snapshot ${dir}: ${lastLine(tree)}` };
    const base = head.stdout.trim();
    const changed = (await git(["diff-tree", "-r", "--name-only", base, tree.stdout.trim()])).stdout.split("\n").filter(Boolean).length;
    let sha = base;
    if (changed) {
      // A fixed identity: the commit is the run's source, never history, and a repository with no user.name still gets one.
      const who = { GIT_AUTHOR_NAME: "heijunka", GIT_AUTHOR_EMAIL: "heijunka@localhost", GIT_COMMITTER_NAME: "heijunka", GIT_COMMITTER_EMAIL: "heijunka@localhost" };
      const commit = await git(["commit-tree", tree.stdout.trim(), "-p", base, "-m", `heijunka snapshot of ${dir}`], who);
      if (commit.code !== 0) return { error: `cannot snapshot ${dir}: ${lastLine(commit)}` };
      sha = commit.stdout.trim();
    }
    const source = await commitSource(dir, sha);
    return "error" in source ? source : { ...source, changed };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The repository's path for git over ssh: checks `host.repo_roots` first, then mirrors under `~/`. */
export function sshRepoPath(repo: string, home = homedir(), host?: Pick<Host, "repo_roots">): string {
  if (host) {
    const mapped = resolveRemotePathRaw(host, repo, basename(repo), home);
    if (mapped !== null) return mapped;
  }
  const rest = underHome(repo, home);
  return rest === null ? repo : `~/${rest}`;
}

/**
 * Push the commit into the host's clone at the run's ref. The push copies a commit to a host; it
 * publishes nothing, so the caller's pre-push hook (which can itself call heijunka run) stays out
 * of it. Returns null, or why the push failed.
 */
export async function sendCommit(host: Host, source: CommitSource, runId: string, env: Env): Promise<string | null> {
  const push = (mux: boolean) =>
    run(["git", "-C", source.dir, "push", "--quiet", "--no-verify", `${host.ssh}:${sshRepoPath(source.repo, homedir(), host)}`, `${source.sha}:${runRef(runId)}`], {
      timeoutMs: SEND_TIMEOUT_MS,
      env: { ...env, GIT_SSH_COMMAND: shellArgs(sshProgram(env, mux)), GIT_SSH_VARIANT: "ssh" },
    });
  let r = await push(true);
  if (r.code !== 0 && MUX_REFUSED.test(r.stderr)) r = await push(false);
  if (r.code === 0) return null;
  return r.timedOut ? `timeout after ${SEND_TIMEOUT_MS / 60_000} min` : lastLine(r);
}

/** Delete a sent commit's ref on the host, for a holder that never started. Best effort: true when the ref is gone. */
export async function dropSentCommit(host: Host, source: CommitSource, runId: string, env: Env): Promise<boolean> {
  const command = shellArgs(["git", "-C", resolveRemoteDir(host, source.repo, basename(source.repo)), "update-ref", "-d", runRef(runId)]);
  return (await run(sshArgv(host, command, env, false), { timeoutMs: 20_000, env })).code === 0;
}

/** Make the run's tree: a detached work tree of the commit. Returns null, or why it failed. */
export async function addRunTree(repo: string, sha: string, tree: string): Promise<string | null> {
  // The repository's hooks (post-checkout) are not part of the run.
  const r = await run(["git", "-C", repo, "-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--quiet", tree, sha], { timeoutMs: TREE_TIMEOUT_MS });
  return r.code === 0 ? null : lastLine(r);
}

/**
 * Remove the run's tree. Idempotent: a tree that is gone is not an error, and git forgets it. A tree
 * that git cannot remove (its .git file is gone, say) goes by rm, and then git forgets the work trees
 * whose directories are gone (prune). Prune forgets every missing tree of the repository, not only
 * heijunka's, so it runs only after rm.
 */
export async function removeRunTree(repo: string, tree: string): Promise<void> {
  const removed = await run(["git", "-C", repo, "worktree", "remove", "--force", tree], { timeoutMs: TREE_TIMEOUT_MS });
  if (removed.code === 0 && !existsSync(tree)) return;
  if (existsSync(tree)) rmSync(tree, { recursive: true, force: true });
  await run(["git", "-C", repo, "worktree", "prune"], { timeoutMs: 30_000 });
}

/** Delete the run's ref here (a sent commit's). A ref that is gone is not an error. */
export async function removeRunRef(repo: string, runId: string): Promise<void> {
  await run(["git", "-C", repo, "update-ref", "-d", runRef(runId)], { timeoutMs: 30_000 });
}

/** A process group of a run, with the start of its leader (processStarted) when the holder could read it. */
export type NotedGroup = { group: number; started?: string };

/**
 * A holder's note of its run in its hub: the repository, the holder, and the run's process groups
 * once its command runs (the command's first, then each that a look kept), so a reaper can tell each
 * group from a later one that got the same id. An older holder noted only the command's `group`.
 */
export type RunNote = { repo: string; holder: number; groups?: NotedGroup[]; group?: number };

const notesDir = (env: Env) => join(paths(env).state, "commit-runs");
const reposDir = (env: Env) => join(paths(env).state, "commit-repos");
const noteFile = (env: Env, runId: string) => join(notesDir(env), `${runId}.json`);

function writeWhole(file: string, text: string): void {
  const part = `${file}.${process.pid}.part`;
  writeFileSync(part, text);
  renameSync(part, file);
}

/**
 * Note a run before its tree exists, and again once its command runs. The note outlives a holder that
 * dies, and it names the repository, so the reaper can find the run's tree and ref later.
 */
export function noteRun(env: Env, runId: string, note: RunNote): void {
  for (const dir of [notesDir(env), reposDir(env)]) mkdirSync(dir, { recursive: true });
  writeWhole(join(reposDir(env), createHash("sha256").update(note.repo).digest("hex").slice(0, 16)), note.repo);
  writeWhole(noteFile(env, runId), JSON.stringify(note));
}

export function forgetRun(env: Env, runId: string): void {
  rmSync(noteFile(env, runId), { force: true });
}

const listed = (dir: string) => {
  try {
    return readdirSync(dir).filter((f) => !f.endsWith(".part"));
  } catch {
    return [];
  }
};

/** The repositories of every commit run that a holder of this hub started. */
export function notedRepos(env: Env): string[] {
  return listed(reposDir(env)).flatMap((f) => {
    try {
      return [readFileSync(join(reposDir(env), f), "utf8")];
    } catch {
      return [];
    }
  });
}

/**
 * Delete the sent refs of a lease that this hub has just released, in the repositories its holders
 * noted, when no holder of this hub noted their run (the holder never started). Once the lease is
 * gone, nothing else tells the reaper that such a ref is this hub's: a ref with no note and no lease
 * is another hub's to it. A ref with a note stays for the reaper. Best effort.
 *
 * Known leak: a ref stays for good when the caller's two drops (dropSentCommit, before and after the
 * release) both fail and this cannot find it either: its repository has no note in this hub yet (no
 * holder of this hub ever ran a commit of it), or its lease was a task's, which tasks.ts releases
 * with no call here. The ref costs only the disk of one commit; `git for-each-ref refs/heijunka/runs`
 * on the host lists it, and `git update-ref -d` removes it. Closing the gap needs the host to learn
 * the repository at the claim (a new claim flag, which an older host refuses).
 */
export async function dropReleasedRefs(env: Env, leaseId: string): Promise<void> {
  for (const repo of new Set(notedRepos(env))) {
    if (!existsSync(repo)) continue;
    const refs = await run(["git", "-C", repo, "for-each-ref", "--format=%(refname)", `refs/heijunka/runs/${leaseId}-*`], { timeoutMs: 30_000 });
    for (const ref of refs.stdout.split("\n")) {
      const m = RUN_REF.exec(ref);
      if (m && readNote(env, m[1]!) === null) await removeRunRef(repo, m[1]!);
    }
  }
}

/** The note of a run; null when there is none; "unreadable" for a file that is not a note. */
function readNote(env: Env, runId: string): RunNote | null | "unreadable" {
  let text: string;
  try {
    text = readFileSync(noteFile(env, runId), "utf8");
  } catch {
    return null;
  }
  try {
    const note = JSON.parse(text) as RunNote;
    return typeof note.repo === "string" && typeof note.holder === "number" ? note : "unreadable";
  } catch {
    return "unreadable";
  }
}

/** Signal 0 only asks whether the group still has a process. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * A noted group, while it lives: "run" when its leader is the process the holder noted; "unsure" when
 * the group lives but nothing proves it is the run's (an older holder noted no start, or the leader
 * is gone). A group whose id now names a later process is not the run's: null.
 */
function liveGroup({ group, started }: NotedGroup): "run" | "unsure" | null {
  if (!groupAlive(group)) return null;
  if (!started) return "unsure";
  const now = processStarted(group);
  return now === started ? "run" : now === null ? "unsure" : null;
}

const notedGroups = (note: RunNote): NotedGroup[] => note.groups ?? (note.group ? [{ group: note.group }] : []);

/** `<lease id>-<nonce>` in a tree's name and in a ref. */
const RUN_TREE = /^heijunka-run-(([0-9A-Z]{26})-[0-9a-f]{8})$/;
const RUN_REF = /^refs\/heijunka\/runs\/(([0-9A-Z]{26})-[0-9a-f]{8})$/;

/**
 * Remove the trees and refs of this hub's commit runs that are over, in these repositories and in each
 * repository that a note names. A second hub on the machine (another HEIJUNKA_HOME) can run commits
 * of the same repository, so a run is this hub's only when the hub has a note of it, its tree is in
 * the hub's run-trees directory (or the old one in its state directory), or (a ref with neither) the hub holds its lease, live or expired. A
 * tree in the temp dir of an older heijunka is this hub's by its note. A run with a note is over when
 * its holder and its noted groups are all gone, whatever its lease: a lease can outlive its holder
 * (`--keep`), and a holder can outlive its lease (a machine that slept). A run whose holder is gone
 * while its groups run (a holder killed by SIGKILL) is over too: first the reaper ends the groups that
 * are the run's (endGroup), the dead holders' runs at the same time, and logs each (`run.reap.end` in
 * the audit log). A group that nothing proves is the run's (liveGroup "unsure") is never signalled,
 * and keeps the run. A run with no note (its holder never started here) is over when its lease is not
 * live in this hub. Idempotent. Returns the ids of the runs it removed.
 */
export async function reapRuns(db: Db, env: Env, repos: string[], now = Date.now()): Promise<string[]> {
  const live = new Set(activeLeases(db, now).map((l) => l.id));
  const noted = listed(notesDir(env)).flatMap((f) => (f.endsWith(".json") ? [f.slice(0, -5)] : []));
  // Each run gets up to STOP_GRACE_MS: one after another, a few would stall `watch` and a holder's start.
  await Promise.all(
    noted.map(async (runId) => {
      const note = readNote(env, runId);
      if (!note || note === "unreadable" || isPidAlive(note.holder)) return;
      const groups = notedGroups(note).flatMap((g) => (liveGroup(g) === "run" ? [g.group] : []));
      if (!groups.length) return;
      await endGroup(groups, "SIGTERM", STOP_GRACE_MS);
      audit("heijunka", "run.reap.end", { run: runId }, { groups, holder: note.holder, repo: note.repo }, env);
    }),
  );
  const canonicalMaybeMissing = (target: string): string => {
    let cur = resolve(target);
    const tail: string[] = [];
    while (!existsSync(cur)) {
      const parent = dirname(cur);
      if (parent === cur) return resolve(target);
      tail.unshift(basename(cur));
      cur = parent;
    }
    try {
      return join(realpathSync(cur), ...tail);
    } catch {
      return resolve(target);
    }
  };
  const ownDirs = new Set<string>();
  for (const dir of [runTreesDir(env), oldTreesDir(env)]) {
    ownDirs.add(dir);
    ownDirs.add(canonicalMaybeMissing(dir));
  }
  /** Whether the run is over; null when it is not this hub's. */
  const over = (runId: string, leaseId: string, ours: boolean) => {
    const note = readNote(env, runId);
    if (note === "unreadable") return false;
    if (note) return !isPidAlive(note.holder) && notedGroups(note).every((g) => liveGroup(g) === null);
    return ours ? !live.has(leaseId) : null;
  };
  const notedIn = noted.flatMap((runId) => {
    const note = readNote(env, runId);
    return note && note !== "unreadable" ? [note.repo] : [];
  });
  const reaped = new Set<string>();
  for (const repo of new Set([...repos, ...notedIn])) {
    if (!existsSync(repo)) continue;
    const trees = await run(["git", "-C", repo, "worktree", "list", "--porcelain"], { timeoutMs: 30_000 });
    for (const line of trees.stdout.split("\n")) {
      const tree = line.startsWith("worktree ") ? line.slice(9) : "";
      const m = RUN_TREE.exec(basename(tree));
      if (!m || !over(m[1]!, m[2]!, ownDirs.has(dirname(tree)))) continue;
      await removeRunTree(repo, tree);
      reaped.add(m[1]!);
    }
    const refs = await run(["git", "-C", repo, "for-each-ref", "--format=%(refname)", "refs/heijunka/runs/"], { timeoutMs: 30_000 });
    for (const ref of refs.stdout.split("\n")) {
      const m = RUN_REF.exec(ref);
      if (!m || !over(m[1]!, m[2]!, getLease(db, m[2]!) !== null)) continue;
      await removeRunRef(repo, m[1]!);
      reaped.add(m[1]!);
    }
  }
  for (const runId of noted) if (over(runId, runId.slice(0, 26), true)) forgetRun(env, runId);
  reapPoolSlots(env);
  // The default hub's old directory goes once its last tree is gone (rmdir refuses one that is not empty).
  if (oldTreesDir(env) !== runTreesDir(env)) {
    try {
      rmdirSync(oldTreesDir(env));
    } catch {
      // Not there, or a tree (or anything else) is still in it.
    }
  }
  return [...reaped];
}
