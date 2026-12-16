// Swap paging. Swap that an earlier overload left in use says little about room now: macOS keeps
// pages in swap long after memory is free again. So admission refuses on paging at any swap size, and
// on swap past its limit only while memory pressure is not normal or no rate is known yet
// (admission.ts).
// The paging rate comes from the kernel's cumulative swap-in and swap-out page counters and needs an
// earlier reading of them. Each host keeps its own readings in its state directory, one file per
// 30-second slot, and compares the current counters with the newest reading 1 to 2 minutes old. An
// older reading would spread a burst of the last minute over its quiet minutes: 800 pages a second
// for one minute reads as 55 against a reading 14.5 minutes old, under the limit of 64.
// A file per slot means that two probes at once never rewrite each other's readings: they write
// different slots, or the same slot with the same moment's counters.

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stateHome } from "../core/paths.ts";

/** The rate is measured against a reading at least this old... */
export const SWAP_RATE_MIN_MS = 60_000;
/** ...and at most this old, so a burst is spread over at most twice its length; older readings are deleted. */
export const SWAP_RATE_MAX_MS = 2 * 60_000;
/** At most one reading per slot is kept. */
const SLOT_MS = 30_000;

/** Pages moved to (outs) and from (ins) swap: cumulative counters since boot, or a rate per second. */
export type SwapPages = { ins: number; outs: number };
export type SwapReading = SwapPages & { at: number };

/**
 * Pure: the pages per second since the newest reading 1 to 2 minutes old; undefined without one. A
 * reading with a counter above the current one is from before a reboot and gives no rate.
 */
export function swapRate(readings: SwapReading[], now: SwapPages, at: number): SwapPages | undefined {
  const base = readings
    .filter((r) => at - r.at >= SWAP_RATE_MIN_MS && at - r.at <= SWAP_RATE_MAX_MS && r.ins <= now.ins && r.outs <= now.outs)
    .sort((a, b) => a.at - b.at)
    .at(-1);
  if (!base) return undefined;
  const seconds = (at - base.at) / 1000;
  return { ins: (now.ins - base.ins) / seconds, outs: (now.outs - base.outs) / seconds };
}

const isReading = (r: unknown): r is SwapReading =>
  typeof r === "object" && r !== null && ["at", "ins", "outs"].every((k) => typeof (r as Record<string, unknown>)[k] === "number");

/** This host's swap paging rate; records the reading. A reading it cannot read or write is skipped. */
export function recordSwap(env: Record<string, string | undefined>, pages: SwapPages, now = Date.now()): SwapPages | undefined {
  const dir = join(stateHome(env), "swap-readings");
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    // No readings yet.
  }
  const readings: SwapReading[] = [];
  for (const file of files) {
    try {
      const r: unknown = JSON.parse(readFileSync(join(dir, file), "utf8"));
      if (!isReading(r)) continue;
      if (Math.abs(now - r.at) > SWAP_RATE_MAX_MS) rmSync(join(dir, file), { force: true });
      else readings.push(r);
    } catch {
      // Removed by another probe under this read, or not a reading.
    }
  }
  const rate = swapRate(readings, pages, now);
  try {
    mkdirSync(dir, { recursive: true });
    const slot = `${Math.floor(now / SLOT_MS)}.json`;
    const temporary = join(dir, `.${slot}.${process.pid}.${Math.random().toString(36).slice(2)}`);
    writeFileSync(temporary, JSON.stringify({ at: now, ...pages }));
    renameSync(temporary, join(dir, slot));
  } catch {
    // The next reading tries again.
  }
  return rate;
}
