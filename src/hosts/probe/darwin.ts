// macOS. Memory comes from the kernel's own pressure state, not from free pages: macOS keeps free
// pages low on purpose and fills memory with cache and compressed pages, so "free" says little.
// `sysctl kern.memorystatus_vm_pressure_level` is the level the kernel acts on (1 normal, 2 warn,
// 4 critical), and `kern.memorystatus_level` is the available percentage that `memory_pressure`
// prints as "System-wide memory free percentage". One sysctl call reads both, plus swap. vm_stat
// reads the cumulative swap page counters (a sysctl name that a macOS lacks fails the whole call).

import { cpus, loadavg, totalmem } from "node:os";
import type { Measured, Pressure } from "../admission.ts";
import type { SwapPages } from "../swap.ts";
import { androidEmulators, type Env, spawnText, topProcesses } from "./common.ts";

const LEVELS: Record<string, Pressure> = { "1": "normal", "2": "warn", "4": "critical" };
const UNIT: Record<string, number> = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 };

export type DarwinMemory = { pressure: Pressure; available_percent: number | null; swap_used: number };

/** Output of `sysctl -n kern.memorystatus_vm_pressure_level kern.memorystatus_level vm.swapusage`. */
export function parseDarwinSysctl(text: string): DarwinMemory {
  const [level, percent, swap] = text.split("\n").map((l) => l.trim());
  const used = /used = ([\d.]+)([KMG])/.exec(swap ?? "");
  const pct = Number(percent);
  return {
    pressure: LEVELS[level ?? ""] ?? "unknown",
    available_percent: percent && Number.isFinite(pct) ? pct : null,
    swap_used: used ? Number(used[1]) * UNIT[used[2]!]! : 0,
  };
}

/** `vm_stat` output: the pages moved from (Swapins) and to (Swapouts) swap since boot. */
export function parseDarwinVmStat(text: string): SwapPages | undefined {
  const ins = /^Swapins:\s+(\d+)\./m.exec(text)?.[1];
  const outs = /^Swapouts:\s+(\d+)\./m.exec(text)?.[1];
  return ins && outs ? { ins: Number(ins), outs: Number(outs) } : undefined;
}

export function bootedSimulators(env: Env = process.env): string[] {
  const simctl = (env.HEIJUNKA_SIMCTL || "xcrun simctl").split(" ").filter(Boolean);
  const text = spawnText([...simctl, "list", "devices", "booted", "-j"], env);
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as { devices?: Record<string, { name: string; state: string }[]> };
    return Object.values(parsed.devices ?? {})
      .flat()
      .filter((d) => d.state === "Booted")
      .map((d) => d.name);
  } catch {
    return [];
  }
}

export function measureDarwin(env: Env = process.env): Measured {
  const total = totalmem();
  const mem = parseDarwinSysctl(spawnText(["sysctl", "-n", "kern.memorystatus_vm_pressure_level", "kern.memorystatus_level", "vm.swapusage"], env) ?? "");
  const swapPages = parseDarwinVmStat(spawnText(["vm_stat"], env) ?? "");
  return {
    platform: "darwin",
    arch: process.arch,
    cores: cpus().length,
    load1: loadavg()[0] ?? 0,
    mem_total: total,
    mem_available: mem.available_percent === null ? 0 : (mem.available_percent / 100) * total,
    pressure: mem.pressure,
    swap_used: mem.swap_used,
    ...(swapPages ? { swap_pages: swapPages } : {}),
    sims_booted: [...bootedSimulators(env), ...androidEmulators(env)],
    top: topProcesses(env),
  };
}
