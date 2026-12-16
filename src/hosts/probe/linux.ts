// Linux. Available memory is MemAvailable (the kernel's estimate of memory that new work can use
// without swapping). Pressure comes from PSI (/proc/pressure/memory, kernel 4.20+): the share of
// the last 10 s in which tasks stalled on memory. Without PSI the level is "unknown": it does not
// refuse work by itself, and swap past its limit then refuses as under pressure. Swap page counters
// come from /proc/vmstat. Booted simulators are the running Android emulators.

import { readFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import type { Measured, Pressure } from "../admission.ts";
import type { SwapPages } from "../swap.ts";
import { androidEmulators, type Env, topProcesses } from "./common.ts";

/** Stall shares (percent of the last 10 s) at which the level rises. */
export const PSI_WARN_SOME = 10;
export const PSI_CRITICAL_FULL = 5;

export type LinuxMemory = { total: number; available: number; swap_used: number };

/** /proc/meminfo; values are in kB. */
export function parseMeminfo(text: string): LinuxMemory {
  const kb = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? 0) * 1024;
  return { total: kb("MemTotal"), available: kb("MemAvailable"), swap_used: Math.max(0, kb("SwapTotal") - kb("SwapFree")) };
}

/** /proc/vmstat: the pages moved from (pswpin) and to (pswpout) swap since boot. */
export function parseLinuxVmstat(text: string): SwapPages | undefined {
  const ins = /^pswpin (\d+)$/m.exec(text)?.[1];
  const outs = /^pswpout (\d+)$/m.exec(text)?.[1];
  return ins && outs ? { ins: Number(ins), outs: Number(outs) } : undefined;
}

/** /proc/pressure/memory: "some avg10=..." and "full avg10=..." lines. */
export function parsePsi(text: string | null): Pressure {
  if (!text) return "unknown";
  const avg10 = (kind: string) => Number(new RegExp(`^${kind} avg10=([\\d.]+)`, "m").exec(text)?.[1] ?? Number.NaN);
  const some = avg10("some");
  const full = avg10("full");
  if (Number.isNaN(some)) return "unknown";
  if (full >= PSI_CRITICAL_FULL) return "critical";
  if (some >= PSI_WARN_SOME) return "warn";
  return "normal";
}

const read = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

export function measureLinux(env: Env = process.env): Measured {
  const mem = parseMeminfo(read("/proc/meminfo") ?? "");
  const swapPages = parseLinuxVmstat(read("/proc/vmstat") ?? "");
  return {
    platform: "linux",
    arch: process.arch,
    cores: cpus().length,
    load1: loadavg()[0] ?? 0,
    mem_total: mem.total,
    mem_available: mem.available,
    pressure: parsePsi(read("/proc/pressure/memory")),
    swap_used: mem.swap_used,
    ...(swapPages ? { swap_pages: swapPages } : {}),
    sims_booted: androidEmulators(env),
    top: topProcesses(env),
  };
}
