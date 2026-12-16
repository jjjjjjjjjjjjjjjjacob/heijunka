// An exclusive flock(2) that this process holds until it closes the file or exits. The kernel drops
// the lock when the process dies, even by SIGKILL, so a lock never outlives its holder. A holder
// that is done removes the file before it lets go (unlockAndRemove), so lock files do not pile up.
// A process that opened the file before the removal then locks a file that is no longer at the
// path: tryLock sees that and opens the path again.

import { dlopen, FFIType } from "bun:ffi";
import { closeSync, fstatSync, mkdirSync, openSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";

const LOCK_EX = 2;
const LOCK_NB = 4;

type Flock = (fd: number, operation: number) => number;

let flock: Flock | null | undefined;

function loadFlock(): Flock | null {
  if (flock !== undefined) return flock;
  try {
    const lib = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
    flock = (fd, operation) => lib.symbols.flock(fd, operation);
  } catch {
    flock = null;
  }
  return flock;
}

function stillAt(fd: number, path: string): boolean {
  try {
    const held = fstatSync(fd);
    const named = statSync(path);
    return held.ino === named.ino && held.dev === named.dev;
  } catch {
    return false;
  }
}

/**
 * Take the lock on `path` without waiting. Returns the open file that holds it (close it, or give it
 * to unlockAndRemove, to let go), "busy" when another process holds it, or null on a platform
 * without flock.
 */
export function tryLock(path: string): number | "busy" | null {
  const lock = loadFlock();
  if (!lock) return null;
  mkdirSync(dirname(path), { recursive: true });
  for (;;) {
    const fd = openSync(path, "a");
    if (lock(fd, LOCK_EX | LOCK_NB) !== 0) {
      closeSync(fd);
      return "busy";
    }
    if (stillAt(fd, path)) return fd;
    closeSync(fd);
  }
}

/** Remove the lock's file, then let go of the lock. */
export function unlockAndRemove(fd: number, path: string): void {
  rmSync(path, { force: true });
  closeSync(fd);
}
