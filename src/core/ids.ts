// Identifiers: ULIDs for rows, and instance ids of the form <role>@<project-slug>[#n].

import { randomBytes } from "node:crypto";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

let lastTime = -1;
let lastRandom = 0n;
const RANDOM_MAX = (1n << 80n) - 1n;

/**
 * A 26-character ULID: 48-bit millisecond time + 80 random bits, Crockford base32.
 * Monotonic within a process: ids made in the same millisecond increase, so ORDER BY id keeps
 * the order in which messages were written.
 */
export function ulid(now: number = Date.now()): string {
  let bits: bigint;
  if (now <= lastTime && lastRandom < RANDOM_MAX) {
    now = lastTime;
    bits = lastRandom + 1n;
  } else {
    bits = 0n;
    for (const b of randomBytes(10)) bits = (bits << 8n) | BigInt(b);
  }
  lastTime = now;
  lastRandom = bits;
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  let rand = "";
  for (let i = 0; i < 16; i++) {
    rand = CROCKFORD[Number(bits & 31n)] + rand;
    bits >>= 5n;
  }
  return time + rand;
}

export type InstanceId = {
  role: string;
  project: string;
  /** Instance number. 1 is written without a suffix. */
  n: number;
};

const NAME = "[a-z0-9][a-z0-9_-]*";
const INSTANCE_RE = new RegExp(`^(${NAME})@(${NAME})(?:#([1-9][0-9]*))?$`);

export function parseInstanceId(value: string): InstanceId | null {
  const match = INSTANCE_RE.exec(value);
  if (!match) return null;
  return { role: match[1]!, project: match[2]!, n: match[3] ? Number(match[3]) : 1 };
}

export function formatInstanceId(id: InstanceId): string {
  return `${id.role}@${id.project}${id.n > 1 ? `#${id.n}` : ""}`;
}

/** Role name for a session the owner started by hand. */
export function adhocRole(harness: string, sessionId: string): string {
  const short = sessionId.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 8) || "anon";
  return `adhoc-${harness}-${short}`;
}

export function isValidName(value: string): boolean {
  return new RegExp(`^${NAME}$`).test(value);
}
