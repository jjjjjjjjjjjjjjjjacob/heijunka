// Compute placement: admission by live load (pure, literal readings), claims under a burst and a
// race, loud refusals and their throttle, placed tasks, the platform probes, and hosts over ssh (a
// fake ssh runs this checkout with a second home).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { STARTER_ROLE_NAMES } from "../src/assets.ts";
import { watchOnce } from "../src/cli/watch.ts";
import type { Host } from "../src/core/schema.ts";
import { admit, GIB, gateCauses, type Measured, rulesFor } from "../src/hosts/admission.ts";
import { checkHere, claimHere, type HostProbe, type HostView, place, refusalOf, viewOf } from "../src/hosts/hosts.ts";
import { activeLeases, activeWaits, attachLease, claimLease, clearGateMark, getLease, type LandingWait, type LeaseRow, markGate, releaseLease, renewGateMark } from "../src/hosts/leases.ts";
import { isGateCommand, needsFor, nestedGate } from "../src/cli/host-commands.ts";
import { parseArgs } from "../src/cli/args.ts";
import { PolicySchema } from "../src/core/schema.ts";
import { reapRuns, runTree, runTreesDir, snapshotSource } from "../src/hosts/commit-runs.ts";
import { holdBeat, spawnGated } from "../src/hosts/hold.ts";
import { measure, UnsupportedPlatform } from "../src/hosts/probe/index.ts";
import { readQueues } from "../src/hosts/queues.ts";
import { parseDarwinSysctl, parseDarwinVmStat } from "../src/hosts/probe/darwin.ts";
import { parseLinuxVmstat, parseMeminfo, parsePsi } from "../src/hosts/probe/linux.ts";
import { parseEmulators, parsePs } from "../src/hosts/probe/common.ts";
import { describeCause, describeHost, recentRefusals, recordRefusal, refusalError, refusalLine } from "../src/hosts/refusals.ts";
import { recordSwap, type SwapPages, type SwapReading, swapRate } from "../src/hosts/swap.ts";
import { resolveProject } from "../src/core/paths.ts";
import type { MailContext } from "../src/mail/mail.ts";
import { handleRequest } from "../src/mcp/server.ts";
import { installStarterRoles } from "../src/roles/roles.ts";
import { openDb } from "../src/store/db.ts";
import { acquireLock, isPidAlive } from "../src/store/repo.ts";
import { createTask, failTask } from "../src/tasks/tasks.ts";
import { tempHome } from "./helpers.ts";
import { realpathSync } from "node:fs";
import { processStarted } from "../src/core/procs.ts";
import { homedir, tmpdir } from "node:os";
import { waitNotice } from "../src/hosts/refusals.ts";

const ROOT = resolve(import.meta.dir, "..");
const MAIN = resolve(ROOT, "src", "cli", "main.ts");
const FAKE_SSH = resolve(import.meta.dir, "fixtures", "fake-ssh.sh");
const NOW = 1_800_000_000_000;
/** The gate script names the test policies give (gates.commands). */
const GATE_NAMES = ["static-checks", "test:integration", "test-integration", "test:parity", "run-parity-suites"];
const GATES_YAML = `gates:\n  commands: [${GATE_NAMES.join(", ")}]\n`;
const MIN = 60_000;
const HOUR = 3_600_000;

const host = (name: string, extra: Partial<Host> = {}): Host => ({ name, ssh: name === "laptop" ? null : name, heijunka: "", limits: {}, costs: {}, caps: {}, ...extra });

function lease(kind: LeaseRow["kind"], acquired_at = NOW - 10 * MIN, extra: Partial<LeaseRow> = {}): LeaseRow {
  return { id: `L${kind}${acquired_at}${extra.label ?? ""}`, kind, host: "x", label: null, holder: "t", task_id: null, acquired_at, expires_at: NOW + 60 * MIN, ...extra };
}

type Reading = {
  cores: number;
  load1: number;
  memGib: number;
  availGib?: number;
  pressure?: Measured["pressure"];
  swapGib?: number;
  swapRate?: SwapPages;
  sims?: string[];
  top?: Measured["top"];
};

function measured(r: Reading): Measured {
  return {
    platform: "darwin",
    cores: r.cores,
    load1: r.load1,
    mem_total: r.memGib * GIB,
    mem_available: (r.availGib ?? r.memGib) * GIB,
    pressure: r.pressure ?? "normal",
    swap_used: (r.swapGib ?? 0) * GIB,
    ...(r.swapRate === undefined ? {} : { swap_rate: r.swapRate }),
    sims_booted: r.sims ?? [],
    top: r.top ?? [],
  };
}

const probe = (r: Reading, leases: LeaseRow[] = []): HostProbe => ({ version: 2, label: "x", ...measured(r), leases, at: NOW });
const live = (name: string, r: Reading, leases: LeaseRow[] = [], extra: Partial<Host> = {}) => viewOf(host(name, extra), probe(r, leases));
const down = (name: string): HostView => ({ name, host: host(name), reachable: false, error: "unreachable (ssh exit 255)" });

/** Admit one unit of `kind` on a 16-core, 64 GB machine with the given changes. */
function admit16(kind: LeaseRow["kind"], r: Partial<Reading>, leases: LeaseRow[] = [], extra: Partial<Host> = {}) {
  const m = measured({ cores: 16, load1: 0, memGib: 64, ...r });
  return admit(kind, m, leases, rulesFor(host("laptop", extra), m.mem_total), NOW);
}
const causes = (a: ReturnType<typeof admit16>) => (a.ok ? [] : a.causes);

describe("admission at and past each limit", () => {
  test("load per core after the admission: 1.00 admits, 1.03 refuses", () => {
    // heavy costs 5 cores: (11 + 5) / 16 = 1.0 and (11.5 + 5) / 16 = 1.03125
    expect(admit16("heavy", { load1: 11 })).toMatchObject({ ok: true, after: { load_per_core: 1 } });
    expect(causes(admit16("heavy", { load1: 11.5 }))).toEqual([{ cause: "load", now: 0.71875, after: 1.03125, limit: 1 }]);
    expect(admit16("heavy", { load1: 24 }, [], { limits: { load_per_core: 2 } }).ok).toBe(true);
  });

  test("memory that stays available: the reserve admits, below it refuses", () => {
    const limits = { mem_reserve_gib: 4 };
    // heavy costs 8 GB: 12 - 8 = 4 (the reserve) and 11.5 - 8 = 3.5
    expect(admit16("heavy", { availGib: 12 }, [], { limits }).ok).toBe(true);
    expect(causes(admit16("heavy", { availGib: 11.5 }, [], { limits }))).toEqual([{ cause: "memory", after: 3.5 * GIB, reserve: 4 * GIB }]);
  });

  test("memory pressure: normal admits by default; warn needs the warn limit; critical never", () => {
    expect(admit16("agent", { pressure: "normal" }).ok).toBe(true);
    expect(causes(admit16("agent", { pressure: "warn" }))).toEqual([{ cause: "pressure", level: "warn", limit: "normal" }]);
    expect(admit16("agent", { pressure: "warn" }, [], { limits: { pressure: "warn" } }).ok).toBe(true);
    expect(causes(admit16("agent", { pressure: "critical" }, [], { limits: { pressure: "warn" } }))).toEqual([{ cause: "pressure", level: "critical", limit: "warn" }]);
    expect(admit16("agent", { pressure: "unknown" }).ok).toBe(true);
  });

  test("swap past the limit refuses while memory pressure is not normal or it pages faster than 64 pages a second, and with no rate yet; the default limit is a quarter of memory", () => {
    const warnOk = { limits: { swap_gib: 2, pressure: "warn" as const } };
    const still = { swapRate: { ins: 0, outs: 0 } };
    const over = { cause: "swap" as const, used: 2.5 * GIB, limit: 2 * GIB };
    expect(admit16("agent", { swapGib: 2, swapRate: { ins: 64, outs: 64 } }, [], warnOk).ok).toBe(true);
    expect(admit16("agent", { swapGib: 2.5, ...still }, [], warnOk).ok).toBe(true);
    expect(admit16("agent", { swapGib: 2.5, swapRate: { ins: 64, outs: 10 } }, [], warnOk).ok).toBe(true);
    expect(causes(admit16("agent", { swapGib: 2.5, swapRate: { ins: 3, outs: 65 } }, [], warnOk))).toEqual([{ ...over, why: "paging", pages_per_s: 65, rate_limit: 64 }]);
    expect(causes(admit16("agent", { swapGib: 2.5, pressure: "warn", ...still }, [], warnOk))).toEqual([{ ...over, why: "pressure", pressure: "warn" }]);
    // Linux without PSI reads "unknown": not normal.
    expect(causes(admit16("agent", { swapGib: 2.5, pressure: "unknown", ...still }, [], warnOk))).toEqual([{ ...over, why: "pressure", pressure: "unknown" }]);
    // No reading 1 to 2 minutes old: swap past the limit refuses, as before rates.
    expect(causes(admit16("agent", { swapGib: 2.5 }, [], warnOk))).toEqual([{ ...over, why: "no rate" }]);
    expect(admit16("agent", { swapGib: 16 }).ok).toBe(true);
    expect(causes(admit16("agent", { swapGib: 17 }))).toEqual([{ cause: "swap", used: 17 * GIB, limit: 16 * GIB, why: "no rate" }]);
  });

  test("paging refuses at any swap size: the review's Studio at 40 GB of swap (limit 48) paging 3,000 pages a second takes no heavy work; with no paging it does", () => {
    const studio = (r: Partial<Reading>) => {
      const m = measured({ cores: 24, load1: 4, memGib: 64, availGib: 20, swapGib: 40, ...r });
      return admit("heavy", m, [], rulesFor(host("studio", { limits: { swap_gib: 48 } }), m.mem_total), NOW);
    };
    expect(causes(studio({ swapRate: { ins: 3_000, outs: 3_000 } }))).toEqual([{ cause: "swap", used: 40 * GIB, limit: 48 * GIB, why: "paging", pages_per_s: 3_000, rate_limit: 64 }]);
    expect(causes(studio({ swapGib: 0, swapRate: { ins: 0, outs: 65 } }))).toEqual([{ cause: "swap", used: 0, limit: 48 * GIB, why: "paging", pages_per_s: 65, rate_limit: 64 }]);
    expect(studio({ swapRate: { ins: 0, outs: 0 } }).ok).toBe(true);
    // Under the limit, no rate and memory pressure stay what they were: not about swap.
    expect(studio({}).ok).toBe(true);
    expect(causes(studio({ pressure: "warn" }))).toEqual([{ cause: "pressure", level: "warn", limit: "normal" }]);
  });

  test("leftover swap alone does not refuse: the Studio on 2026-11-21, 33.6 GB of swap, 0 pages a second in and out, pressure normal, takes heavy work; the same swap while it thrashes does not", () => {
    const studio = (r: Partial<Reading> = {}) => {
      const m = measured({ cores: 24, load1: 7.5, memGib: 64, availGib: 54, swapGib: 33.6, swapRate: { ins: 0, outs: 0 }, ...r });
      return admit("heavy", m, [], rulesFor(host("studio", { limits: { swap_gib: 32 } }), m.mem_total), NOW);
    };
    // (7.5 + 5) / 24 per core; 64 - 10 - 8 = 46 GB available after.
    expect(studio()).toMatchObject({ ok: true, after: { load_per_core: 12.5 / 24, mem_available: 46 * GIB } });
    // A steady 33.6 GB while 2,000 pages a second come in from swap and 1,500 go out.
    expect(causes(studio({ swapRate: { ins: 2_000, outs: 1_500 } }))).toEqual([{ cause: "swap", used: 33.6 * GIB, limit: 32 * GIB, why: "paging", pages_per_s: 2_000, rate_limit: 64 }]);
    expect(causes(studio({ pressure: "warn" }))).toEqual([
      { cause: "pressure", level: "warn", limit: "normal" },
      { cause: "swap", used: 33.6 * GIB, limit: 32 * GIB, why: "pressure", pressure: "warn" },
    ]);
    expect(describeCause({ cause: "swap", used: 33.6 * GIB, limit: 32 * GIB, why: "paging", pages_per_s: 2_000 })).toBe("paging 2000 pages/s (limit 64), with swap 33.6 GB in use");
    expect(describeCause({ cause: "swap", used: 2 * GIB, limit: 32 * GIB, why: "paging", pages_per_s: 65 })).toBe("paging 65 pages/s (limit 64), with swap 2.0 GB in use");
    expect(describeCause({ cause: "swap", used: 33.6 * GIB, limit: 32 * GIB, why: "pressure", pressure: "unknown" })).toBe("swap 33.6 GB in use (limit 32.0 GB) with memory pressure unknown");
    expect(describeCause({ cause: "swap", used: 33.6 * GIB, limit: 32 * GIB, why: "no rate" })).toBe("swap 33.6 GB in use (limit 32.0 GB); no paging rate yet (it needs a reading 1 to 2 minutes old)");
  });

  test("a host's limits set its swap rates: swap_pages_per_s for paging and swap_growth_pages_per_s for growth, and the refusal names the host's limit", () => {
    const own = { limits: { swap_pages_per_s: 500, swap_growth_pages_per_s: 20 } };
    // The defaults refuse both readings; this host's limits admit them.
    expect(causes(admit16("agent", { swapRate: { ins: 400, outs: 0 } }))).toEqual([{ cause: "swap", used: 0, limit: 16 * GIB, why: "paging", pages_per_s: 400, rate_limit: 64 }]);
    expect(admit16("agent", { swapRate: { ins: 400, outs: 0 } }, [], own).ok).toBe(true);
    expect(causes(admit16("heavy", { swapRate: { ins: 0, outs: 10 } }))).toEqual([{ cause: "swap", used: 0, limit: 16 * GIB, why: "growing", pages_per_s: 10, rate_limit: 1 }]);
    expect(admit16("heavy", { swapRate: { ins: 0, outs: 10 } }, [], own).ok).toBe(true);
    const paging = causes(admit16("agent", { swapRate: { ins: 600, outs: 0 } }, [], own));
    expect(paging).toEqual([{ cause: "swap", used: 0, limit: 16 * GIB, why: "paging", pages_per_s: 600, rate_limit: 500 }]);
    expect(describeCause(paging[0]!)).toBe("paging 600 pages/s (limit 500), with swap 0.0 GB in use");
    const growing = causes(admit16("heavy", { swapRate: { ins: 0, outs: 20 } }, [], own));
    expect(describeCause(growing[0]!)).toBe("swap grows: 20.0 pages/s to swap (limit 20 for heavy and sim work), with swap 0.0 GB in use");
  });

  test("after a quiet stretch with no probes, swap past the limit refuses until a reading 1 to 2 minutes old gives a fresh rate", () => {
    const home = tempHome();
    try {
      const rules = rulesFor(host("studio", { limits: { swap_gib: 32 } }), 64 * GIB);
      const probeAt = (minutes: number, pages: SwapPages) => {
        const rate = recordSwap(home.env, pages, NOW + minutes * MIN);
        const m = measured({ cores: 24, load1: 7.5, memGib: 64, availGib: 54, swapGib: 33.6, ...(rate ? { swapRate: rate } : {}) });
        const a = admit("heavy", m, [], rules, NOW + minutes * MIN);
        return [rate, a.ok ? "admitted" : a.causes.map((c) => (c.cause === "swap" ? c.why : c.cause)).join(",")];
      };
      // The Studio's swap counters at 22:20 on 2026-11-21; then nothing probes for 20 minutes.
      const quiet = { ins: 84_091_768, outs: 89_194_070 };
      expect(probeAt(-20, quiet)).toEqual([undefined, "no rate"]);
      // The reading 20 minutes back is too old, and the next is 30 s old: still no rate.
      expect(probeAt(0, quiet)).toEqual([undefined, "no rate"]);
      expect(probeAt(0.5, quiet)).toEqual([undefined, "no rate"]);
      expect(probeAt(1, quiet)).toEqual([{ ins: 0, outs: 0 }, "admitted"]);
      // Two minutes on, at the same swap size, 2,000 pages a second came in and 1,500 went out.
      expect(probeAt(3, { ins: quiet.ins + 2_000 * 120, outs: quiet.outs + 1_500 * 120 })).toEqual([{ ins: 2_000, outs: 1_500 }, "paging"]);
      // The review's burst: no probe for 14.5 minutes, then one minute at 800 pages a second out.
      // Against the reading 14.5 minutes old it would read 55 a second and admit; it gives no rate.
      const burst = { ins: quiet.ins + 2_000 * 120, outs: quiet.outs + 1_500 * 120 + 800 * 60 };
      expect(probeAt(17.5, burst)).toEqual([undefined, "no rate"]);
      expect(probeAt(18.5, { ...burst, outs: burst.outs + 800 * 60 })).toEqual([{ ins: 0, outs: 800 }, "paging"]);
    } finally {
      home.cleanup();
    }
  });

  test("swap rate: pages a second against the newest reading 1 to 2 minutes old; an older one, or one from before a reboot, gives none", () => {
    const at = (minutesAgo: number, ins: number, outs: number): SwapReading => ({ at: NOW - minutesAgo * MIN, ins, outs });
    // (7000 - 1000) / 120 s and (9200 - 2000) / 120 s, from the reading 2 minutes old.
    expect(swapRate([at(20, 0, 0), at(10, 100, 100), at(2, 1_000, 2_000), at(0.5, 5_000, 5_000)], { ins: 7_000, outs: 9_200 }, NOW)).toEqual({ ins: 50, outs: 60 });
    expect(swapRate([at(0.5, 0, 0)], { ins: 10, outs: 10 }, NOW)).toBeUndefined();
    expect(swapRate([at(1.5, 9_000_000, 9_000_000)], { ins: 12, outs: 40 }, NOW)).toBeUndefined();
    // A burst of the last minute is not spread over older quiet minutes.
    expect(swapRate([at(14.5, 0, 0)], { ins: 0, outs: 800 * 60 }, NOW)).toBeUndefined();
    expect(swapRate([at(2.5, 0, 0), at(1, 0, 0)], { ins: 0, outs: 800 * 60 }, NOW)).toEqual({ ins: 0, outs: 800 });
  });

  test("each host keeps its own swap readings in its state directory, one file per 30 s; a file that is not a reading is skipped", () => {
    const home = tempHome();
    try {
      expect(recordSwap(home.env, { ins: 100, outs: 200 }, NOW - 100_000)).toBeUndefined();
      writeFileSync(join(home.dir, "state", "swap-readings", "1.json"), "not json");
      expect(recordSwap(home.env, { ins: 400, outs: 200 }, NOW)).toEqual({ ins: 3, outs: 0 });
      expect(readdirSync(join(home.dir, "state", "swap-readings")).sort()).toEqual(["1.json", "59999996.json", "60000000.json"]);
    } finally {
      home.cleanup();
    }
  });

  test("two probes at once never rewrite each other's readings: four processes record four slots", async () => {
    const home = tempHome();
    try {
      const swap = resolve(ROOT, "src", "hosts", "swap.ts");
      const writers = Array.from({ length: 4 }, (_, i) =>
        Bun.spawn([process.execPath, "-e", `const { recordSwap } = await import(${JSON.stringify(swap)}); recordSwap(${JSON.stringify(home.env)}, { ins: ${i}, outs: ${i} }, ${NOW + i * 30_000});`], { stderr: "inherit" }),
      );
      await Promise.all(writers.map((w) => w.exited));
      const dir = join(home.dir, "state", "swap-readings");
      const kept = readdirSync(dir).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as SwapReading);
      expect(kept.sort((x, y) => x.at - y.at)).toEqual(Array.from({ length: 4 }, (_, i) => ({ at: NOW + i * 30_000, ins: i, outs: i })));
    } finally {
      home.cleanup();
    }
  });

  test("booted simulators: the limit admits, one more refuses; leased and booted count once", () => {
    const limits = { sims: 2 };
    expect(admit16("sim", { sims: ["iPhone 17"] }, [], { limits }).ok).toBe(true);
    expect(causes(admit16("sim", { sims: ["iPhone 17", "iPad"] }, [], { limits }))).toEqual([{ cause: "sims", after: 3, limit: 2 }]);
    // One sim lease whose simulator is booted: 1 held, not 2.
    expect(admit16("sim", { sims: ["iPhone 17"] }, [lease("sim")], { limits }).ok).toBe(true);
    // The default is one simulator per 16 GB: 64 GB gives 4.
    expect(causes(admit16("sim", { sims: ["a", "b", "c", "d"] }))).toEqual([{ cause: "sims", after: 5, limit: 4 }]);
  });

  test("a hard cap per kind is unset by default; set, it counts live leases", () => {
    const four = [lease("heavy"), lease("heavy", NOW - 20 * MIN), lease("heavy", NOW - 30 * MIN), lease("heavy", NOW - 40 * MIN)];
    expect(admit16("heavy", { cores: 64 }, four).ok).toBe(true);
    expect(causes(admit16("heavy", { cores: 64 }, four, { caps: { heavy: 4 } }))).toEqual([{ cause: "cap", kind: "heavy", after: 5, cap: 4 }]);
    expect(admit16("heavy", { cores: 64 }, four.slice(1), { caps: { heavy: 4 } }).ok).toBe(true);
  });

  test("every cause shows at once", () => {
    expect(causes(admit16("heavy", { load1: 40, availGib: 5, pressure: "warn" })).map((c) => c.cause)).toEqual(["load", "memory", "pressure"]);
  });
});

describe("committed cost of live leases", () => {
  const heavies = (n: number, at: number) => Array.from({ length: n }, (_, i) => lease("heavy", at, { label: String(i) }));

  test("a burst stops before load shows: leases younger than 3 minutes add to the measured load", () => {
    // Idle 16 cores: (0 + 5k + 5) / 16. Two starting leases admit a third (0.9375); three do not (1.25).
    expect(admit16("heavy", {}, heavies(2, NOW - MIN))).toMatchObject({ ok: true, starting: { cores: 10, mem: 16 * GIB }, reserved: { cores: 10, mem: 16 * GIB } });
    expect(causes(admit16("heavy", {}, heavies(3, NOW - MIN)))).toEqual([{ cause: "load", now: 0, after: 1.25, limit: 1 }]);
    // Other load on the host adds to starting leases: (6 + 10 + 5) / 16.
    expect(causes(admit16("heavy", { load1: 6 }, heavies(2, NOW - MIN)))).toEqual([{ cause: "load", now: 0.375, after: 1.3125, limit: 1 }]);
  });

  test("a quiet lease keeps its room for its whole life; measured load past the reservations decides", () => {
    // Three 2-hour-old leases on an idle host: their gates have not run yet, but 15 cores stay reserved.
    expect(causes(admit16("heavy", {}, heavies(3, NOW - 2 * HOUR)))).toEqual([{ cause: "load", now: 0, after: 1.25, limit: 1 }]);
    expect(admit16("heavy", {}, heavies(2, NOW - 2 * HOUR))).toMatchObject({ ok: true, starting: { cores: 0 }, reserved: { cores: 10 }, after: { load_per_core: 0.9375 } });
    // Running gates show in load1 and are not counted twice: load 10 from those two leases, (10 + 5) / 16.
    expect(admit16("heavy", { load1: 10 }, heavies(2, NOW - 2 * HOUR))).toMatchObject({ ok: true, after: { load_per_core: 0.9375 } });
    // Load past the reservations refuses: (15 + 5) / 16.
    expect(causes(admit16("heavy", { load1: 15 }, heavies(2, NOW - 2 * HOUR)))).toEqual([{ cause: "load", now: 0.9375, after: 1.25, limit: 1 }]);
    // Memory reserves the same way: 64 GB, 60 available, five old heavy leases reserve 40 GB: 64 - 40 - 8 = 16 GB after.
    expect(admit16("heavy", { availGib: 60 }, heavies(5, NOW - 2 * HOUR), { costs: { heavy: { cores: 1, mem_gib: 8 } } })).toMatchObject({ ok: true, after: { mem_available: 16 * GIB } });
  });

  test("one heavy task every 4 minutes on a 24-core host at load 6: the fifth is refused, so the gates of the admitted four fit in 24 cores", () => {
    const m = measured({ cores: 24, load1: 6, memGib: 64, availGib: 50 });
    const rules = rulesFor(host("build-box"), m.mem_total);
    const held: LeaseRow[] = [];
    const placements: string[] = [];
    for (let i = 0; i < 12; i++) {
      const at = NOW - (12 - i) * 4 * MIN;
      const a = admit("heavy", m, held, rules, at);
      if (a.ok) held.push(lease("heavy", at, { label: `unit ${i}`, task_id: `t${i}`, expires_at: at + 6 * HOUR }));
      placements.push(`${a.ok ? "admitted" : `refused ${a.causes.map((c) => c.cause).join(",")}`} ${a.after.load_per_core.toFixed(4)}`);
    }
    expect(placements).toEqual([
      "admitted 0.4583",
      "admitted 0.4583",
      "admitted 0.6250",
      "admitted 0.8333",
      ...Array.from({ length: 8 }, () => "refused load 1.0417"),
    ]);
    // The four leases reserve 20 cores: their gates at 5 cores each run at 20 / 24 = 0.83 per core.
    expect(held).toHaveLength(4);
  });
});

describe("landings go first", () => {
  // The Studio on a busy night: load 30 on 24 cores, 12 of 64 GB available, four agents' heavy runs.
  const studio = (r: Partial<Reading> = {}) => measured({ cores: 24, load1: 30, memGib: 64, availGib: 12, swapGib: 33, swapRate: { ins: 0, outs: 0 }, ...r });
  const rules = rulesFor(host("studio", { limits: { swap_gib: 48 } }), 64 * GIB);
  const agents = [1, 2, 3, 4].map((i) => lease("heavy", NOW - 20 * MIN, { label: `agent ${i}` }));
  const train = (n: number, extra: Partial<LeaseRow> = {}) => lease("heavy", NOW - 5 * MIN, { label: `landq train ${n}`, landing: 1, ...extra });
  const waiting = (label: string, expires_at = NOW + 30_000): LandingWait => ({ holder: "landq", label, host: "studio", since: NOW - 30_000, expires_at });
  const said = (a: ReturnType<typeof admit>) => (a.ok ? "admitted" : a.causes.map(describeCause).join("; "));

  test("a busy host admits a landing and refuses an ordinary heavy run", () => {
    expect(said(admit("heavy", studio(), agents, rules, NOW))).toBe(
      "load 1.25 per core, 1.46 with this work (limit 1.00); 4.0 GB memory available with this work (reserve 6.4 GB)",
    );
    // The landing still costs a heavy run: (30 + 5) / 24 per core after it, and no headroom left.
    expect(admit("heavy", studio(), agents, rules, NOW, { landing: true })).toMatchObject({ ok: true, after: { load_per_core: 35 / 24, mem_available: 4 * GIB } });
    // Past a heavy cap too.
    const capped = rulesFor(host("studio", { limits: { swap_gib: 48 }, caps: { heavy: 3 } }), 64 * GIB);
    expect(said(admit("heavy", studio({ load1: 2, availGib: 60 }), agents.slice(0, 3), capped, NOW))).toBe("4 heavy leases with this one (cap 3)");
    expect(admit("heavy", studio({ load1: 2, availGib: 60 }), agents.slice(0, 3), capped, NOW, { landing: true }).ok).toBe(true);
  });

  test("one landing at a time: a second landing waits for the live one; ordinary heavy work waits while a landing runs or waits; agent and sim work do not", () => {
    const idle = studio({ load1: 2, availGib: 60 });
    expect(said(admit("heavy", idle, [train(1)], rules, NOW, { landing: true }))).toBe("a landing runs here (landings go first, one at a time)");
    expect(said(admit("heavy", idle, [train(1)], rules, NOW))).toBe("a landing runs here (landings go first, one at a time)");
    expect(said(admit("agent", idle, [train(1)], rules, NOW))).toBe("admitted");
    expect(said(admit("sim", idle, [train(1)], rules, NOW))).toBe("admitted");
    // An expired landing holds nothing.
    expect(said(admit("heavy", idle, [train(1, { expires_at: NOW })], rules, NOW, { landing: true }))).toBe("admitted");
    // A waiting landing holds ordinary heavy work back, never another landing.
    expect(said(admit("heavy", idle, [], rules, NOW, { waits: [waiting("landq train 2")] }))).toBe("a landing waits for room here (landings go first, one at a time)");
    expect(said(admit("heavy", idle, [], rules, NOW, { landing: true, waits: [waiting("landq train 2")] }))).toBe("admitted");
    expect(said(admit("agent", idle, [], rules, NOW, { waits: [waiting("landq train 2")] }))).toBe("admitted");
    expect(said(admit("heavy", idle, [train(1)], rules, NOW, { waits: [waiting("a"), waiting("b")] }))).toBe(
      "a landing runs here and 2 landings wait for room here (landings go first, one at a time)",
    );
    // A wait that has not been asked again for a minute is over.
    expect(said(admit("heavy", idle, [], rules, NOW, { waits: [waiting("landq train 2", NOW)] }))).toBe("admitted");
  });

  test("paging refuses a landing, and so does memory pressure past its limit; swap past its limit needs a quiet rate first", () => {
    const landing = (r: Partial<Reading>) => said(admit("heavy", studio(r), agents, rules, NOW, { landing: true }));
    expect(landing({ swapRate: { ins: 3_000, outs: 10 } })).toBe("paging 3000 pages/s (limit 64), with swap 33.0 GB in use");
    expect(landing({ pressure: "warn" })).toBe("memory pressure warn (limit normal)");
    expect(landing({ swapGib: 50, swapRate: undefined })).toBe("swap 50.0 GB in use (limit 48.0 GB); no paging rate yet (it needs a reading 1 to 2 minutes old)");
    expect(landing({ swapGib: 50 })).toBe("admitted");
  });
});

describe("one full gate per host", () => {
  // An idle Studio: load 2 on 24 cores, 60 of 64 GB available, no swap in motion.
  const studio = (r: Partial<Reading> = {}) => measured({ cores: 24, load1: 2, memGib: 64, availGib: 60, swapRate: { ins: 0, outs: 0 }, ...r });
  const rules = rulesFor(host("studio"), 64 * GIB);
  const gateLease = (extra: Partial<LeaseRow> = {}) => lease("heavy", NOW - 5 * MIN, { label: "static-checks", gate: 1, ...extra });
  const said = (a: ReturnType<typeof admit>) => (a.ok ? "admitted" : a.causes.map(describeCause).join("; "));

  test("a gate waits for the gate that runs; ordinary heavy, sim and agent work go beside it under the load limit", () => {
    expect(said(admit("heavy", studio(), [], rules, NOW, { gate: true }))).toBe("admitted");
    expect(said(admit("heavy", studio(), [gateLease()], rules, NOW, { gate: true }))).toBe("a full gate runs here (one full gate per host at a time)");
    expect(said(admit("heavy", studio(), [gateLease()], rules, NOW))).toBe("admitted");
    expect(said(admit("agent", studio(), [gateLease()], rules, NOW))).toBe("admitted");
    expect(said(admit("sim", studio(), [gateLease()], rules, NOW))).toBe("admitted");
    // An expired gate holds nothing.
    expect(said(admit("heavy", studio(), [gateLease({ expires_at: NOW })], rules, NOW, { gate: true }))).toBe("admitted");
    // Ordinary heavy work beside a gate still meets the load limit: the gate's load shows, (20 + 5) / 24 > 1.
    expect(said(admit("heavy", studio({ load1: 20 }), [gateLease()], rules, NOW))).toBe("load 0.83 per core, 1.04 with this work (limit 1.00)");
  });

  test("a landing is a gate: a gate waits for a landing, and a landing waits for a gate that runs, then goes first", () => {
    const train = lease("heavy", NOW - 5 * MIN, { label: "landq train 1", landing: 1 });
    // The landing's own cause says it; no second line for the same lease.
    expect(said(admit("heavy", studio(), [train], rules, NOW, { gate: true }))).toBe("a landing runs here (landings go first, one at a time)");
    expect(said(admit("heavy", studio(), [gateLease()], rules, NOW, { landing: true }))).toBe("a full gate runs here (one full gate per host at a time)");
    // The refused landing waits there, and then even a gate waits behind it.
    const waits: LandingWait[] = [{ holder: "landq", label: "landq train 2", host: "studio", since: NOW - 30_000, expires_at: NOW + 30_000 }];
    expect(said(admit("heavy", studio(), [], rules, NOW, { gate: true, waits }))).toBe("a landing waits for room here (landings go first, one at a time)");
    // A landing still goes past load: a busy host with no gate admits it.
    expect(said(admit("heavy", studio({ load1: 40 }), [], rules, NOW, { landing: true }))).toBe("admitted");
  });

  test("two gate claims at once on one host: the second waits, inside the claim's transaction", () => {
    const home = tempHome();
    try {
      const db = openDb(join(home.dir, "hub.db"));
      const quiet = { HEIJUNKA_MEASURE_FILE: measureFile(home.dir, "quiet", { cores: 24, load1: 2, memGib: 64 }) };
      const claim = (label: string, gate: boolean) => {
        const r = claimHere(db, { limits: {}, costs: {}, caps: {} }, { kind: "heavy", host: "studio", holder: "agent", ttlMs: 10 * MIN, label, gate }, quiet, NOW);
        return r.ok ? `${r.lease.gate ? "gate" : "heavy"} ${r.lease.label}` : r.admission.ok ? "" : r.admission.causes.map(describeCause).join("; ");
      };
      expect(claim("static-checks a", true)).toBe("gate static-checks a");
      expect(claim("static-checks b", true)).toBe("a full gate runs here (one full gate per host at a time)");
      expect(claim("build", false)).toBe("heavy build");
      expect(activeLeases(db, NOW).map((l) => [l.label, l.gate])).toEqual([
        ["static-checks a", 1],
        ["build", 0],
      ]);
    } finally {
      home.cleanup();
    }
  });

  describe("a gate under a lease taken for other work marks that lease", () => {
    let home: ReturnType<typeof tempHome>;
    let db: ReturnType<typeof openDb>;
    let quiet: Record<string, string>;
    beforeEach(() => {
      home = tempHome();
      db = openDb(join(home.dir, "hub.db"));
      quiet = { HEIJUNKA_MEASURE_FILE: measureFile(home.dir, "quiet", { cores: 24, load1: 2, memGib: 64 }) };
    });
    afterEach(() => home.cleanup());

    const take = (label: string, extra: { gate?: boolean; landing?: boolean } = {}) =>
      claimHere(db, { limits: {}, costs: {}, caps: {} }, { kind: "heavy", host: "studio", holder: "agent", ttlMs: HOUR, label, ...extra }, quiet, NOW);
    const unit = (label: string) => {
      const r = take(label);
      if (!r.ok) throw new Error(`no lease for ${label}`);
      return r.lease.id;
    };
    const mark = (id: string, now = NOW) => {
      const r = markGate(db, id, now + 10 * MIN, (leases, waits) => gateCauses(leases, waits, now), now);
      return r === null ? "not live" : r.ok ? (r.marked ? "marked" : "a gate already") : r.causes.map(describeCause).join("; ");
    };
    const stored = (id: string) => db.query<{ gate: number; gate_until: number | null }, [string]>("SELECT gate, gate_until FROM leases WHERE id = ?1").get(id);

    test("one mark per host: a second gate under another lease or under the same lease is refused, and so is a fresh gate claim; a cleared mark lets the next gate go", () => {
      const [a, b] = [unit("unit a"), unit("unit b")];
      expect(mark(a)).toBe("marked");
      expect(mark(b)).toBe("a full gate runs here (one full gate per host at a time)");
      expect(mark(a)).toBe("a full gate runs here (one full gate per host at a time)");
      const fresh = take("static-checks", { gate: true });
      expect(fresh.ok ? "admitted" : fresh.admission.ok ? "" : fresh.admission.causes.map(describeCause).join("; ")).toBe("a full gate runs here (one full gate per host at a time)");
      expect(activeLeases(db, NOW).map((l) => [l.label, l.gate, l.gate_until])).toEqual([
        ["unit a", 1, NOW + 10 * MIN],
        ["unit b", 0, null],
      ]);
      clearGateMark(db, a, NOW + 10 * MIN);
      expect(stored(a)).toEqual({ gate: 0, gate_until: null });
      expect(mark(b)).toBe("marked");
      expect(mark("01NOSUCHLEASE")).toBe("not live");
      expect(mark(b, NOW + HOUR)).toBe("not live");
    });

    test("a lease taken as a gate or a landing holds the host's gate already: it needs no mark, and its end clears nothing; a landing that runs or waits holds a mark back", () => {
      const a = unit("unit a");
      const gate = take("static-checks", { gate: true });
      if (!gate.ok) throw new Error("no gate lease");
      expect(mark(gate.lease.id)).toBe("a gate already");
      clearGateMark(db, gate.lease.id, NOW + 10 * MIN);
      expect(stored(gate.lease.id)).toEqual({ gate: 1, gate_until: null });
      // The refused landing waits on the host, and the wait holds the mark back after the gate ends.
      expect(take("train 1", { landing: true }).ok).toBe(false);
      releaseLease(db, gate.lease.id);
      expect(mark(a)).toBe("a landing waits for room here (landings go first, one at a time)");
      const train = take("train 1", { landing: true });
      if (!train.ok) throw new Error("no landing");
      expect(mark(train.lease.id)).toBe("a gate already");
      expect(mark(a)).toBe("a landing runs here (landings go first, one at a time)");
      releaseLease(db, train.lease.id);
      expect(mark(a)).toBe("marked");
    });

    test("a holder that dies leaves no gate: its mark lapses 10 min after the last beat, reads show none, the next gate goes, and the reaper clears it", async () => {
      const [a, b] = [unit("unit a"), unit("unit b")];
      expect(mark(a)).toBe("marked");
      // A hold's beat keeps its mark; a lease with no mark gets none from a beat.
      expect(holdBeat(db, a, NOW + 10 * MIN, NOW + MIN)).toBe(NOW + 11 * MIN);
      expect(renewGateMark(db, b, NOW + 10 * MIN, NOW + 11 * MIN)).toBe(false);
      expect([stored(a), stored(b)]).toEqual([
        { gate: 1, gate_until: NOW + 11 * MIN },
        { gate: 0, gate_until: null },
      ]);
      const lapsed = NOW + 11 * MIN;
      expect(activeLeases(db, lapsed - 1).map((l) => l.gate)).toEqual([1, 0]);
      expect(activeLeases(db, lapsed).map((l) => l.gate)).toEqual([0, 0]);
      expect(getLease(db, a, lapsed)!.gate).toBe(0);
      expect(mark(b, lapsed)).toBe("marked");
      await watchOnce(db, home.env, { retries: new Map(), lastReverify: Number.MAX_SAFE_INTEGER, lastSample: Number.MAX_SAFE_INTEGER }, lapsed);
      expect([stored(a), stored(b)]).toEqual([
        { gate: 0, gate_until: null },
        { gate: 1, gate_until: lapsed + 10 * MIN },
      ]);
    });

    test("a lease taken as a gate or a landing runs one gate at a time: a second hold is refused while the stored hold lives, the stored hold itself goes again, and a stored hold that died holds nothing", () => {
      const gate = take("static-checks", { gate: true });
      if (!gate.ok) throw new Error("no gate lease");
      const [first, second] = [{ pid: 4001, started: "first" }, { pid: 4002, started: "second" }];
      const live = new Set([first.pid, second.pid]);
      const alive = (h: { pid: number }) => live.has(h.pid);
      const markAs = (id: string, holder: typeof first) => {
        const r = markGate(db, id, NOW + 10 * MIN, (leases, waits) => gateCauses(leases, waits, NOW), NOW, holder, alive);
        return r === null ? "not live" : r.ok ? "runs" : r.causes.map(describeCause).join("; ");
      };
      const holdOf = (id: string) => db.query<{ gate_pid: number | null }, [string]>("SELECT gate_pid FROM leases WHERE id = ?1").get(id)!.gate_pid;
      expect(markAs(gate.lease.id, first)).toBe("runs");
      expect(markAs(gate.lease.id, second)).toBe("a full gate runs here (one full gate per host at a time)");
      expect(holdOf(gate.lease.id)).toBe(first.pid);
      expect(markAs(gate.lease.id, first)).toBe("runs");
      live.delete(first.pid);
      expect(markAs(gate.lease.id, second)).toBe("runs");
      expect(holdOf(gate.lease.id)).toBe(second.pid);
      releaseLease(db, gate.lease.id);
      const train = take("train 1", { landing: true });
      if (!train.ok) throw new Error("no landing");
      // A landing names no hold of its own: the first gate under it is stored, and the next waits for it.
      expect(markAs(train.lease.id, second)).toBe("runs");
      live.add(first.pid);
      expect(markAs(train.lease.id, first)).toBe("a full gate runs here (one full gate per host at a time)");
    });

    test("a mark that lapsed is not renewed, even by its own hold", () => {
      const a = unit("unit a");
      expect(mark(a)).toBe("marked");
      expect(holdBeat(db, a, NOW + 10 * MIN, NOW + 10 * MIN)).toBe(null);
      expect(renewGateMark(db, a, NOW + 10 * MIN, NOW + 21 * MIN, NOW + 11 * MIN)).toBe(false);
      expect(stored(a)).toEqual({ gate: 1, gate_until: NOW + 10 * MIN });
    });

    test("a hold whose mark lapsed and was taken by another gate under the lease renews and clears nothing of the new mark", () => {
      const a = unit("unit a");
      expect(mark(a)).toBe("marked");
      const mine = NOW + 10 * MIN;
      // The first hold stalls past its mark; a second gate under the same lease marks it again.
      const lapsed = NOW + 10 * MIN;
      expect(mark(a, lapsed)).toBe("marked");
      const theirs = lapsed + 10 * MIN;
      expect(holdBeat(db, a, mine, lapsed + MIN)).toBe(null);
      clearGateMark(db, a, mine);
      expect(stored(a)).toEqual({ gate: 1, gate_until: theirs });
      expect(mark(a, lapsed + MIN)).toBe("a full gate runs here (one full gate per host at a time)");
      // The second hold's own end clears its mark.
      clearGateMark(db, a, theirs);
      expect(stored(a)).toEqual({ gate: 0, gate_until: null });
    });
  });

  test("a run is nested in a gate only when it names the hold the lease stores, that hold still has the start time the lease stores, and it is an ancestor", () => {
    // This test's parent stands in for the gate's hold: it is an ancestor of this process.
    const hold = process.ppid;
    const started = processStarted(hold);
    expect(started).not.toBeNull();
    const lease: LeaseRow = { id: "L1", kind: "heavy", host: "laptop", label: null, holder: "agent", task_id: null, acquired_at: NOW, expires_at: NOW + HOUR, gate: 1, gate_until: NOW + 10 * MIN, gate_pid: hold, gate_started: started };
    const env = { HEIJUNKA_GATE: "L1@laptop", HEIJUNKA_GATE_HOLDER: String(hold) };
    expect(nestedGate(env, lease)).toBe(true);
    // The env names a holder that the lease does not store, either way round.
    expect(nestedGate(env, { ...lease, gate_pid: process.pid })).toBe(false);
    expect(nestedGate({ ...env, HEIJUNKA_GATE_HOLDER: String(process.pid) }, lease)).toBe(false);
    // The stored pid now names another process: its start time differs.
    expect(nestedGate(env, { ...lease, gate_started: "Thu Jan  1 00:00:00 1970" })).toBe(false);
    expect(nestedGate(env, { ...lease, gate_started: null })).toBe(false);
    // A lease that holds no gate now, or another lease.
    expect(nestedGate(env, { ...lease, gate: 0 })).toBe(false);
    expect(nestedGate({ ...env, HEIJUNKA_GATE: "L2@laptop" }, lease)).toBe(false);
    // The stored hold is no ancestor of this process.
    const other = Bun.spawn(["sleep", "5"]);
    try {
      const otherStarted = processStarted(other.pid);
      expect(nestedGate({ ...env, HEIJUNKA_GATE_HOLDER: String(other.pid) }, { ...lease, gate_pid: other.pid, gate_started: otherStarted })).toBe(false);
    } finally {
      other.kill("SIGKILL");
    }
  });

  test("a command names a full gate by one of the policy's gate scripts, anywhere in it; with none, no command does", () => {
    const gates = [
      "bun run static-checks",
      "bun scripts/static-checks.ts --only lint",
      "bun run test:integration",
      "bun run test:integration:api",
      "bun run test:integration:the-dish:docker",
      "bun --no-env-file scripts/test-integration.ts",
      "bun run test:parity",
      "bun scripts/run-parity-suites.ts",
      "sh -c 'cd apps/x && bun run test:parity'",
    ];
    const others = ["bun run test", "bun run test:unit", "bun run static-checks-report", "bun run test:parity-report", "bun run pre-test:parity", "bun scripts/run-parity-suites-list.ts", "bun run test:integrations"];
    expect(gates.filter((c) => !isGateCommand(c.split(" "), GATE_NAMES))).toEqual([]);
    expect(others.filter((c) => isGateCommand(c.split(" "), GATE_NAMES))).toEqual([]);
    // A policy that names no gate scripts (the default): only --gate makes a gate.
    expect(gates.filter((c) => isGateCommand(c.split(" "), []))).toEqual([]);
    // A name is a word, not a pattern.
    expect(isGateCommand(["make", "check.all"], ["check.all"])).toBe(true);
    expect(isGateCommand(["make", "checkxall"], ["check.all"])).toBe(false);
  });
});

describe("memory and swap", () => {
  // The night of 2026-11-24, both hosts under the load limit: the laptop has 110 of 128 GB free, the Studio 52 of 64.
  const laptop = (r: Partial<Reading> = {}) => live("laptop", { cores: 16, load1: 8, memGib: 128, availGib: 110, swapRate: { ins: 0, outs: 0 }, ...r });
  const studio = (r: Partial<Reading> = {}) => live("studio", { cores: 24, load1: 2, memGib: 64, availGib: 52, swapRate: { ins: 0, outs: 0 }, ...r });
  const said = (a: ReturnType<typeof admit16>) => (a.ok ? "admitted" : a.causes.map(describeCause).join("; "));

  test("normalized headroom decides across hosts with different RAM sizes (heavy, sim, and agent); a refused host never wins", () => {
    // laptop (8 + 5) / 16 leaves 0.1875 headroom; studio (2 + 5) / 24 leaves 0.6528 normalized headroom.
    // Normalized min(cpuRoom, memRoom) sends work to studio rather than overloading laptop just for raw RAM bytes.
    expect(place("heavy", [studio(), laptop()])).toMatchObject({ ok: true, host: "studio" });
    expect(place("sim", [studio(), laptop()])).toMatchObject({ ok: true, host: "studio" });
    expect(place("agent", [studio(), laptop()])).toMatchObject({ ok: true, host: "studio" });
    // When laptop has more normalized headroom (idle 32 cores), laptop wins.
    expect(place("heavy", [studio({ load1: 16 }), viewOf(host("laptop"), probe({ cores: 32, load1: 2, memGib: 128, availGib: 110 }))])).toMatchObject({ host: "laptop" });
    // A host that refuses never wins: at load 12 the laptop has no room for (12 + 5) / 16.
    expect(place("heavy", [studio(), laptop({ load1: 12 })])).toMatchObject({ ok: true, host: "studio" });
  });

  test("a run that waits in a work queue still goes to the shorter queue first, and normalized headroom decides between equal queues", () => {
    const queued = (v: ReturnType<typeof laptop>, n: number) => viewOf(v.host, { ...v.probe, queues: [{ name: "ports", queued: n, lease_ids: [] }] });
    expect(place("heavy", [queued(laptop(), 1), queued(studio(), 0)], { inQueue: true })).toMatchObject({ ok: true, host: "studio" });
    expect(place("heavy", [queued(studio(), 1), queued(laptop(), 1)], { inQueue: true })).toMatchObject({ ok: true, host: "studio" });
  });

  test("a gate goes to the other host while one host runs a gate", () => {
    const gate = lease("heavy", NOW - 5 * MIN, { label: "static-checks", gate: 1 });
    const busyLaptop = viewOf(host("laptop"), probe({ cores: 16, load1: 8, memGib: 128, availGib: 110 }, [gate]));
    expect(place("heavy", [studio(), busyLaptop], { gate: true })).toMatchObject({ ok: true, host: "studio" });
    // Ordinary heavy work picks the host with greater normalized headroom.
    expect(place("heavy", [studio(), busyLaptop])).toMatchObject({ ok: true, host: "studio" });
    const both = place("heavy", [viewOf(host("studio"), probe({ cores: 24, load1: 2, memGib: 64 }, [gate])), busyLaptop], { gate: true });
    expect(both.ok ? [] : both.refusals.map(describeHost)).toEqual([
      "studio: a full gate runs here (one full gate per host at a time); 1 heavy lease: static-checks (gate, t)",
      "laptop: a full gate runs here (one full gate per host at a time); 1 heavy lease: static-checks (gate, t)",
    ]);
  });

  test("swap that grows (a page a second or more to swap) refuses heavy and sim work at any swap size; agent work, and swap read back in, do not", () => {
    expect(said(admit16("heavy", { swapGib: 2, swapRate: { ins: 0, outs: 1 } }))).toBe("swap grows: 1.0 pages/s to swap (limit 1 for heavy and sim work), with swap 2.0 GB in use");
    expect(said(admit16("sim", { swapGib: 2, swapRate: { ins: 0, outs: 30 } }))).toBe("swap grows: 30.0 pages/s to swap (limit 1 for heavy and sim work), with swap 2.0 GB in use");
    expect(said(admit16("heavy", { swapGib: 2, swapRate: { ins: 0, outs: 0.9 } }))).toBe("admitted");
    expect(said(admit16("agent", { swapGib: 2, swapRate: { ins: 0, outs: 30 } }))).toBe("admitted");
    // The Studio at 00:20 on 2026-11-24: 118 pages/s read back from 1.9 GB of swap, none written. Swap shrinks.
    expect(said(admit16("heavy", { swapGib: 1.9, swapRate: { ins: 50, outs: 0 } }))).toBe("admitted");
    // Paging past 64 pages a second still refuses every kind first.
    expect(said(admit16("agent", { swapGib: 2, swapRate: { ins: 0, outs: 65 } }))).toBe("paging 65 pages/s (limit 64), with swap 2.0 GB in use");
    // No rate yet: growth is unknown, and swap under its limit does not refuse.
    expect(said(admit16("heavy", { swapGib: 2 }))).toBe("admitted");
    // Placement passes over a host whose swap grows.
    expect(place("heavy", [laptop({ swapRate: { ins: 0, outs: 5 } }), studio()])).toMatchObject({ ok: true, host: "studio" });
  });
});

describe("placement", () => {
  const roomy = { memGib: 64 };
  test("build-box at load 70 on 24 cores and laptop at load 9 on 16 cores: heavy goes to laptop", () => {
    expect(place("heavy", [live("build-box", { cores: 24, load1: 70, ...roomy }), live("laptop", { cores: 16, load1: 9, memGib: 128 })])).toMatchObject({
      ok: true,
      host: "laptop",
      headroom: 0.125,
    });
  });

  test("the host with the most headroom left wins; ties keep policy order", () => {
    // build-box (6 + 5) / 24 leaves 0.5417; laptop (2 + 5) / 16 leaves 0.5625.
    expect(place("heavy", [live("build-box", { cores: 24, load1: 6, ...roomy }), live("laptop", { cores: 16, load1: 2, ...roomy })])).toMatchObject({ host: "laptop", headroom: 0.5625 });
    // Memory can bind first: laptop has 12 GB available, 4 after the run, under the 6.4 GB reserve.
    expect(place("heavy", [live("build-box", { cores: 24, load1: 6, ...roomy }), live("laptop", { cores: 16, load1: 2, memGib: 64, availGib: 12 })])).toMatchObject({ host: "build-box" });
    expect(place("agent", [live("build-box", { cores: 16, load1: 4, ...roomy }), live("laptop", { cores: 16, load1: 4, ...roomy })])).toMatchObject({ host: "build-box" });
  });

  test("no fixed slot count: the cores and the policy's costs set how many leases fit", () => {
    const old = Array.from({ length: 4 }, (_, i) => lease("heavy", NOW - 30 * MIN, { label: String(i) }));
    // 24 cores: four heavy leases reserve 20; a fifth would make 25.
    expect(place("heavy", [live("build-box", { cores: 24, load1: 10, ...roomy }, old)])).toMatchObject({ ok: false });
    // 32 cores take the fifth: (20 + 5) / 32.
    expect(place("heavy", [live("build-box", { cores: 32, load1: 10, ...roomy }, old)])).toMatchObject({ ok: true, host: "build-box", headroom: 0.21875 });
    // A policy that costs a heavy run 3 cores: (12 + 3) / 24.
    expect(place("heavy", [live("build-box", { cores: 24, load1: 10, memGib: 128 }, old, { costs: { heavy: { cores: 3, mem_gib: 8 } } })])).toMatchObject({ ok: true, headroom: 0.375 });
  });

  test("an unreachable host is skipped; no room anywhere gives each host's causes", () => {
    expect(place("heavy", [down("build-box"), live("laptop", { cores: 16, load1: 9, ...roomy })])).toMatchObject({ ok: true, host: "laptop" });
    const refused = place("heavy", [down("build-box"), live("laptop", { cores: 16, load1: 20, ...roomy })]);
    expect(refused.ok ? null : refused.refusals.map((r) => [r.host, r.causes.map((c) => c.cause)])).toEqual([
      ["build-box", ["down"]],
      ["laptop", ["load"]],
    ]);
  });
});

describe("capabilities", () => {
  const roomy = { cores: 16, load1: 2, memGib: 64 };
  const withCaps = (name: string, capabilities: Record<string, boolean> | undefined, r = roomy) => viewOf(host(name), { ...probe(r), ...(capabilities ? { capabilities } : {}) });

  test("a host that lacks a needed capability is refused with cause needs; the work goes to a host that has it, even with less headroom", () => {
    const views = [withCaps("laptop", { docker: false, xcode: true }), withCaps("build-box", { docker: true, xcode: true }, { cores: 16, load1: 8, memGib: 64 })];
    expect(place("heavy", views)).toMatchObject({ ok: true, host: "laptop" });
    expect(place("heavy", views, { needs: ["docker"] })).toMatchObject({ ok: true, host: "build-box" });
    // A probe with no result for a name (no checks sent, or an older heijunka) lacks it too.
    const refused = place("heavy", [withCaps("laptop", { docker: false }), withCaps("build-box", undefined)], { needs: ["docker", "xcode"] });
    expect(refused.ok ? null : refused.refusals.map((r) => [r.host, r.causes])).toEqual([
      ["laptop", [{ cause: "needs", missing: ["docker", "xcode"] }]],
      ["build-box", [{ cause: "needs", missing: ["docker", "xcode"] }]],
    ]);
    // A busy host that also lacks it names both causes.
    const both = place("heavy", [withCaps("laptop", { docker: false }, { cores: 16, load1: 20, memGib: 64 })], { needs: ["docker"] });
    expect(both.ok ? null : both.refusals[0]!.causes.map((c) => c.cause)).toEqual(["load", "needs"]);
    expect(describeCause({ cause: "needs", missing: ["docker"] })).toBe("lacks docker: the capability check failed there");
    expect(describeCause({ cause: "needs", missing: ["docker", "xcode"] })).toBe("lacks docker, xcode: the capability checks failed there");
  });

  test("rules map a word of a heavy or sim command to the capabilities it needs; --needs adds names; a name with no check is a usage error", () => {
    const caps = {
      checks: { docker: "docker info", xcode: "xcodebuild -version", android: "adb version" },
      rules: [
        { when: "xcodebuild", needs: ["xcode"] },
        { when: "assembleDebug", needs: ["android"] },
        { when: "test:integration", needs: ["docker"] },
      ],
    };
    const needs = (argv: string[], kind: LeaseRow["kind"], command: string[]) => needsFor(caps, parseArgs(argv, ["needs"]), kind, command);
    expect(needs([], "heavy", ["xcodebuild", "-scheme", "App", "build"])).toEqual({ xcode: "xcodebuild -version" });
    expect(needs([], "sim", ["sh", "-c", "cd android && ./gradlew assembleDebug"])).toEqual({ android: "adb version" });
    expect(needs([], "heavy", ["bun", "run", "test:integration"])).toEqual({ docker: "docker info" });
    // A word inside another word is not the word.
    expect(needs([], "heavy", ["bun", "run", "test:integration-lite"])).toEqual({});
    expect(needs([], "heavy", ["bun", "run", "xcodebuilder"])).toEqual({});
    // Agent work takes no rules; --needs adds names to any kind, once each.
    expect(needs([], "agent", ["xcodebuild"])).toEqual({});
    expect(needs(["--needs", "docker,xcode"], "heavy", ["xcodebuild"])).toEqual({ docker: "docker info", xcode: "xcodebuild -version" });
    expect(needs(["--needs", "docker,gpu,tpu"], "heavy", ["true"])).toEqual({ error: "--needs names no capability check: gpu, tpu. The policy's capabilities.checks: docker, xcode, android." });
  });

  test("a policy rule that needs a name with no check does not load", () => {
    const parsed = PolicySchema.shape.capabilities.safeParse({ checks: { docker: "docker info" }, rules: [{ when: "xcodebuild", needs: ["xcode"] }] });
    expect(parsed.success).toBe(false);
    expect(PolicySchema.shape.capabilities.parse(undefined)).toEqual({ checks: {}, rules: [] });
  });

  test("a probe runs each check it is sent and reports a boolean; each result holds for 60 s, keyed by name and command", async () => {
    const home = tempHome();
    try {
      const count = join(home.dir, "count");
      const checks = { yes: `echo x >> ${count}; true`, no: "exit 3", slow: "sleep 30" };
      const started = Date.now();
      expect(await checkHere(home.env, checks, NOW)).toEqual({ yes: true, no: false, slow: false });
      // The checks run at once, and one that runs past 10 s fails.
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(readFileSync(count, "utf8")).toBe("x\n");
      expect(await checkHere(home.env, { yes: checks.yes }, NOW + 59_000)).toEqual({ yes: true });
      expect(readFileSync(count, "utf8")).toBe("x\n");
      expect(await checkHere(home.env, { yes: checks.yes }, NOW + 60_000)).toEqual({ yes: true });
      expect(readFileSync(count, "utf8")).toBe("x\nx\n");
      // A changed command is a new check.
      expect(await checkHere(home.env, { yes: `${checks.yes} ` }, NOW + 60_000)).toEqual({ yes: true });
      expect(readFileSync(count, "utf8")).toBe("x\nx\nx\n");
      // `hosts --self --checks` reports them in the probe; with none, the probe has no capabilities.
      const self = (extra: string[]) =>
        JSON.parse(Bun.spawnSync([process.execPath, MAIN, "hosts", "--self", "--json", ...extra], { env: cleanEnv({ HEIJUNKA_HOME: home.dir, HEIJUNKA_MEASURE_FILE: measureFile(home.dir, "m", roomy) }), stdout: "pipe" }).stdout.toString()) as HostProbe;
      expect(self(["--checks", JSON.stringify({ yes: "true", no: "false" })]).capabilities).toEqual({ yes: true, no: false });
      expect(self([]).capabilities).toBeUndefined();
    } finally {
      home.cleanup();
    }
  }, 30_000);
});

describe("work queues", () => {
  const ports = (queued: number, lease_ids: string[] = []) => [{ name: "ports", queued, lease_ids }];
  const queuedProbe = (name: string, r: Reading, queued: number, leases: LeaseRow[] = []) => viewOf(host(name), { ...probe(r, leases), queues: ports(queued) });

  test("a queued run whose ticket names no live heavy lease counts as one: 3 queued fit with one more run on 24 cores, 4 do not", () => {
    const heavyWith = (queues: ReturnType<typeof ports>, leases: LeaseRow[] = [], extra: Partial<Host> = {}) => {
      const m = { ...measured({ cores: 24, load1: 2, memGib: 64 }), queues };
      return admit("heavy", m, leases, rulesFor(host("laptop", extra), m.mem_total), NOW);
    };
    // Three queued runs reserve 15 cores: (15 + 5) / 24.
    expect(heavyWith(ports(3))).toMatchObject({ ok: true, reserved: { cores: 15 }, after: { load_per_core: 20 / 24 } });
    expect(causes(heavyWith(ports(4))).map((c) => c.cause)).toEqual(["load"]);
    // A run under a lease names it in its ticket and counts once: three leases that each cover one.
    const runs = Array.from({ length: 3 }, (_, i) => lease("heavy", NOW - 30 * MIN, { label: String(i) }));
    expect(heavyWith(ports(3, runs.map((l) => l.id)), runs)).toMatchObject({ ok: true, reserved: { cores: 15 } });
    // A lease that no ticket names (a build) covers none: one build and three queued runs reserve 20 cores.
    expect(causes(heavyWith(ports(3), runs.slice(0, 1))).map((c) => c.cause)).toEqual(["load"]);
    expect(heavyWith(ports(2), runs.slice(0, 1))).toMatchObject({ ok: true, reserved: { cores: 15 } });
    // A ticket that names an expired lease counts as a run of its own.
    const expired = lease("heavy", NOW - 30 * MIN, { label: "gone", expires_at: NOW - MIN });
    expect(heavyWith(ports(1, [expired.id]), [expired])).toMatchObject({ ok: true, reserved: { cores: 5 } });
    // A heavy cap counts them as leases.
    expect(causes(heavyWith(ports(2), [], { caps: { heavy: 2 } }))).toEqual([{ cause: "cap", kind: "heavy", after: 3, cap: 2 }]);
  });

  test("the queue runs one at a time, so agent and sim work do not count it: 10 queued runs still admit an agent", () => {
    const m = { ...measured({ cores: 16, load1: 4, memGib: 64 }), queues: ports(10) };
    const rules = rulesFor(host("laptop"), m.mem_total);
    expect(admit("agent", m, [], rules, NOW)).toMatchObject({ ok: true, reserved: { cores: 0 }, after: { load_per_core: 5 / 16 } });
    expect(admit("sim", m, [], rules, NOW)).toMatchObject({ ok: true, after: { load_per_core: 8 / 16 } });
    expect(causes(admit("heavy", m, [], rules, NOW)).map((c) => c.cause)).toEqual(["load", "memory"]);
  });

  test("a run that waits in a queue goes to the host with less heavy work, even with less headroom; a build and other kinds go by headroom", () => {
    const views = [queuedProbe("build-box", { cores: 24, load1: 2, memGib: 64 }, 2), queuedProbe("laptop", { cores: 16, load1: 8, memGib: 64 }, 0)];
    // laptop: (8 + 5) / 16 leaves 0.1875; build-box leaves 0.375 behind two queued runs.
    expect(place("heavy", views, { inQueue: true })).toMatchObject({ ok: true, host: "laptop", headroom: 0.1875 });
    // A build waits in no queue: normalized headroom decides (build-box 0.375 > laptop 0.1875).
    expect(place("heavy", views)).toMatchObject({ ok: true, host: "build-box" });
    expect(place("agent", views)).toMatchObject({ ok: true, host: "build-box" });
    // Equal heavy work: the most headroom wins.
    const even = [queuedProbe("build-box", { cores: 24, load1: 2, memGib: 64 }, 1), queuedProbe("laptop", { cores: 16, load1: 8, memGib: 64 }, 1)];
    expect(place("heavy", even, { inQueue: true })).toMatchObject({ ok: true, host: "build-box" });
  });

  test("a burst of three test-port runs spreads across two hosts: each run's lease counts before the run writes its ticket", () => {
    // The Studio holds a landing's integration run (a ticket, no lease); the laptop's queue is empty.
    const hosts = {
      studio: { r: { cores: 24, load1: 6, memGib: 64 }, queued: 1, leases: [] as LeaseRow[] },
      laptop: { r: { cores: 16, load1: 2, memGib: 64 }, queued: 0, leases: [] as LeaseRow[] },
    };
    const burst = (inQueue: boolean) => {
      for (const h of Object.values(hosts)) h.leases = [];
      return Array.from({ length: 3 }, (_, i) => {
        const placed = place("heavy", Object.entries(hosts).map(([name, h]) => queuedProbe(name, h.r, h.queued, h.leases)), { inQueue });
        if (!placed.ok) return "refused";
        hosts[placed.host as keyof typeof hosts].leases.push(lease("heavy", NOW, { label: `run ${i}` }));
        return placed.host;
      });
    };
    // laptop 0 against studio 1; then 1 each, and studio leaves more headroom (11 / 24 against 12 / 16); then laptop 1 against studio 2.
    expect(burst(true)).toEqual(["laptop", "studio", "laptop"]);
  });

  test("a host that reads no queues (an older heijunka, or no queues: in its policy) cannot be compared: headroom decides", () => {
    // 56 GB, so both keep 48 GB after the run and free memory does not decide.
    const older = live("laptop", { cores: 16, load1: 8, memGib: 56 });
    // build-box (5 reserved + 5) / 24 leaves 0.58 behind one queued run; laptop (8 + 5) / 16 leaves 0.1875.
    expect(place("heavy", [queuedProbe("build-box", { cores: 24, load1: 2, memGib: 64 }, 1), older], { inQueue: true })).toMatchObject({ ok: true, host: "build-box" });
  });

  test("a refusal names the queued runs behind its load", () => {
    const refused = place("heavy", [queuedProbe("build-box", { cores: 24, load1: 2, memGib: 64 }, 4)]);
    expect(refused.ok ? [] : refused.refusals.map(describeHost)).toEqual(["build-box: load 0.08 per core, 1.04 with this work (limit 1.00); 4 queued runs in its work queues"]);
  });

  test("a queue directory: a ticket counts while its process lives, a stopped holder too; a dead or reused pid, a stopped waiter, a waiter not renewed for 5 minutes and other files count none; a missing directory is unknown", async () => {
    const home = tempHome();
    const paused = Bun.spawn(["sleep", "60"]);
    try {
      const dir = join(home.dir, "tickets");
      mkdirSync(dir, { recursive: true });
      const gone = Bun.spawn(["true"]);
      await gone.exited;
      process.kill(paused.pid, "SIGSTOP");
      const startedOf = (pid: number) => Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], { env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).stdout.toString().trim();
      writeFileSync(join(dir, "1-live.json"), JSON.stringify({ pid: process.pid, who: "integration", lease: "k3v9x2@studio" }));
      writeFileSync(join(dir, "2-live-started.json"), JSON.stringify({ pid: process.pid, started: startedOf(process.pid), state: "waiting" }));
      writeFileSync(join(dir, "3-reused.json"), JSON.stringify({ pid: process.pid, started: "Thu Jan  1 00:00:00 1970" }));
      writeFileSync(join(dir, "4-stopped.json"), JSON.stringify({ pid: paused.pid, state: "waiting" }));
      // A stopped holder keeps the resource, so every waiter still waits for it.
      writeFileSync(join(dir, "4-stopped-holder.json"), JSON.stringify({ pid: paused.pid, state: "holding" }));
      writeFileSync(join(dir, "5-dead.json"), JSON.stringify({ pid: gone.pid }));
      writeFileSync(join(dir, ".6-live.json.tmp"), JSON.stringify({ pid: process.pid }));
      writeFileSync(join(dir, "7.json"), "not json");
      writeFileSync(join(dir, "8.txt"), JSON.stringify({ pid: process.pid }));
      // Six minutes since the last renewal: a waiter that old hangs, and a holder that old still holds.
      writeFileSync(join(dir, "9-hung.json"), JSON.stringify({ pid: process.pid, state: "waiting" }));
      writeFileSync(join(dir, "10-holder.json"), JSON.stringify({ pid: process.pid, state: "holding" }));
      const renewed = new Date(Date.now() - 6 * MIN);
      for (const file of ["9-hung.json", "10-holder.json"]) utimesSync(join(dir, file), renewed, renewed);
      expect(readQueues([{ name: "ports", dir }])).toEqual([{ name: "ports", queued: 4, lease_ids: ["k3v9x2"] }]);
      // A directory that does not exist yet counts as 0 waiters; an unreadable path (here a file) makes queues unknown.
      expect(readQueues([{ name: "ports", dir }, { name: "none", dir: join(dir, "missing") }])).toEqual([
        { name: "ports", queued: 4, lease_ids: ["k3v9x2"] },
        { name: "none", queued: 0, lease_ids: [] },
      ]);
      expect(readQueues([{ name: "ports", dir }, { name: "typo", dir: join(dir, "7.json") }])).toBeNull();
    } finally {
      paused.kill("SIGKILL");
      home.cleanup();
    }
  });
});

describe("platform probes", () => {
  test("macOS: the kernel pressure level, the available percentage and swap from one sysctl call", () => {
    expect(parseDarwinSysctl("2\n37\ntotal = 4096.00M  used = 1536.50M  free = 2559.50M  (encrypted)\n")).toEqual({
      pressure: "warn",
      available_percent: 37,
      swap_used: 1536.5 * 1024 ** 2,
    });
    expect(parseDarwinSysctl("4\n5\ntotal = 0.00M  used = 0.00M  free = 0.00M  (encrypted)\n")).toEqual({ pressure: "critical", available_percent: 5, swap_used: 0 });
    expect(parseDarwinSysctl("")).toEqual({ pressure: "unknown", available_percent: null, swap_used: 0 });
  });

  test("swap page counters: vm_stat's Swapins and Swapouts on macOS, pswpin and pswpout on Linux", () => {
    const vmStat = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPageins:                                   465680708.\nPageouts:                                     500654.\nSwapins:                                    84091768.\nSwapouts:                                   89194070.\n";
    expect(parseDarwinVmStat(vmStat)).toEqual({ ins: 84_091_768, outs: 89_194_070 });
    expect(parseDarwinVmStat("Pageins: 1.\n")).toBeUndefined();
    expect(parseLinuxVmstat("pgpgin 10\npswpin 120\npswpout 4500\n")).toEqual({ ins: 120, outs: 4_500 });
    expect(parseLinuxVmstat("")).toBeUndefined();
  });

  test("Linux: MemAvailable, swap and PSI from /proc", () => {
    const meminfo = "MemTotal:       65536000 kB\nMemFree:         1000000 kB\nMemAvailable:   32768000 kB\nSwapTotal:       8000000 kB\nSwapFree:        6000000 kB\n";
    expect(parseMeminfo(meminfo)).toEqual({ total: 65536000 * 1024, available: 32768000 * 1024, swap_used: 2000000 * 1024 });
    const psi = (some: number, full: number) => `some avg10=${some} avg60=0.00 avg300=0.00 total=1\nfull avg10=${full} avg60=0.00 avg300=0.00 total=1\n`;
    expect(parsePsi(psi(0.5, 0))).toBe("normal");
    expect(parsePsi(psi(12.3, 1))).toBe("warn");
    expect(parsePsi(psi(40, 6))).toBe("critical");
    expect(parsePsi(null)).toBe("unknown");
  });

  test("the process list: heaviest CPU first, command names without paths", () => {
    const ps = "  72446 587.9 6600160 node (vitest)\n    1   0.1  20000 /sbin/launchd\n 8145  27.1 1954496 /Users/someone/.local/bin/claude\n";
    expect(parsePs(ps)).toEqual([
      { pid: 72446, cpu: 587.9, rss: 6600160 * 1024, command: "node (vitest)" },
      { pid: 8145, cpu: 27.1, rss: 1954496 * 1024, command: "claude" },
      { pid: 1, cpu: 0.1, rss: 20000 * 1024, command: "launchd" },
    ]);
  });

  test("running Android emulators count as booted simulators, by AVD", () => {
    const ps = [
      "/home/someone/Android/Sdk/emulator/qemu/linux-x86_64/qemu-system-x86_64 -netdelay none -netspeed full -avd Pixel_8 -no-window",
      "/opt/homebrew/share/android-commandlinetools/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd Tablet_API_35",
      "/home/someone/Android/Sdk/emulator/emulator -avd Pixel_8 -no-window",
      "grep -avd Pixel_8",
    ].join("\n");
    expect(parseEmulators(ps)).toEqual(["android:Pixel_8", "android:Tablet_API_35"]);
    expect(parseEmulators("")).toEqual([]);
  });

  test("another platform says it is not supported yet", () => {
    expect(() => measure({}, "win32")).toThrow(new UnsupportedPlatform("win32"));
    expect(new UnsupportedPlatform("win32").message).toBe("heijunka cannot measure win32 hosts yet (supported: darwin, linux)");
  });
});

/** A temp home with the starter roles, a git repo `app`, and a policy with these hosts. */
function workspace(hostsYaml: string | null) {
  const home = tempHome();
  mkdirSync(join(home.dir, "config"), { recursive: true });
  writeFileSync(join(home.dir, "config", "policy.yaml"), `router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\n${GATES_YAML}${hostsYaml ?? ""}`);
  installStarterRoles(STARTER_ROLE_NAMES, { env: home.env });
  const repo = join(home.dir, "app");
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "base");
  return { home, repo };
}

function measureFile(dir: string, name: string, r: Reading): string {
  const file = join(dir, `${name}.measure.json`);
  writeFileSync(file, JSON.stringify(measured(r)));
  return file;
}

const messagesTo = (db: ReturnType<typeof openDb>, to: string) => db.query<{ body: string; kind: string }, [string]>("SELECT body, kind FROM messages WHERE to_id = ?1 ORDER BY id").all(to);

describe("loud refusals", () => {
  let ws: ReturnType<typeof workspace>;
  beforeEach(() => {
    ws = workspace(null);
  });
  afterEach(() => ws.home.cleanup());

  const ctx = (): MailContext => ({
    db: openDb(join(ws.home.dir, "state", "hub.db")),
    project: resolveProject(ws.repo),
    env: ws.home.env,
    me: { id: "backend@app", harness: "claude", sessionId: null, mode: "heijunka", depth: 0, threadId: null, isolation: null },
  });

  const busy = live(
    "build-box",
    { cores: 24, load1: 72, memGib: 64, availGib: 20, pressure: "warn", top: [{ pid: 1, command: "node (vitest)", cpu: 588.4, rss: 6.3 * GIB }] },
    [lease("heavy", NOW - 12 * MIN, { label: "unit a", holder: "orchestrator@app on laptop" }), lease("heavy", NOW - 30 * MIN, { holder: "backend@app" })],
  );
  const refusals = () => {
    const placed = place("heavy", [busy, down("laptop")]);
    if (placed.ok) throw new Error("expected a refusal");
    return placed.refusals;
  };

  test("the caller's error and the orchestrator's notice name the bottleneck host, its causes and its consumers", () => {
    const c = ctx();
    const { notice } = recordRefusal(c, { kind: "heavy", label: "gate", hosts: refusals() }, NOW);
    expect(refusalError("heavy", "gate", refusals(), notice)).toBe(
      [
        'no host can admit heavy work "gate".',
        "build-box: load 3.00 per core, 3.21 with this work (limit 1.00); memory pressure warn (limit normal); 2 heavy leases: unit a (orchestrator@app on laptop), no label (backend@app)",
        "laptop: unreachable (ssh exit 255)",
        "Heijunka told orchestrator@app. Try again later, or add --wait.",
      ].join("\n"),
    );
    expect(messagesTo(c.db, "orchestrator@app")).toEqual([
      {
        kind: "event",
        body: [
          "Placement refused: no host can admit heavy work.",
          "Asked by: backend@app. Label: gate. The call failed with exit 75.",
          "build-box: load 3.00 per core, 3.21 with this work (limit 1.00); memory pressure warn (limit normal).",
          "  2 heavy leases: unit a (orchestrator@app on laptop, 12 min), no label (backend@app, 30 min).",
          "  Top processes: node (vitest) 588% CPU 6.3 GB.",
          "laptop: unreachable (ssh exit 255).",
          "Tell the owner which host is the bottleneck and why. Free a host, or wait.",
          "Heijunka sends this notice once per host and cause per 10 minutes.",
        ].join("\n"),
      },
    ]);
  });

  test("a caller that waits sees once why no host admits its work, and for how long it waits", () => {
    expect(waitNotice("heavy", "gate", refusals(), HOUR)).toBe(
      [
        'no host has room for heavy work "gate" now. It waits up to 60 min and starts on the first host with room.',
        "build-box: load 3.00 per core, 3.21 with this work (limit 1.00); memory pressure warn (limit normal); 2 heavy leases: unit a (orchestrator@app on laptop), no label (backend@app)",
        "laptop: unreachable (ssh exit 255)",
      ].join("\n"),
    );
  });

  test("one notice per host and cause per 10 minutes; a new cause notifies at once; every refusal is kept", () => {
    const c = ctx();
    recordRefusal(c, { kind: "heavy", label: "gate", hosts: refusals() }, NOW);
    const again = recordRefusal(c, { kind: "heavy", label: "gate 2", hosts: refusals() }, NOW + 3 * MIN);
    expect(again.notice).toEqual({ to: "orchestrator@app", state: "throttled", agoMs: 3 * MIN });
    expect(refusalError("heavy", null, refusals(), again.notice).split("\n").at(-1)).toBe(
      "orchestrator@app got this notice 3 min ago; repeats wait 10 minutes. Try again later, or add --wait.",
    );
    expect(messagesTo(c.db, "orchestrator@app")).toHaveLength(1);
    // A cause that was not in the first notice: swap on build-box.
    const swapping = viewOf(busy.host, { ...busy.probe, swap_used: 30 * GIB });
    const withSwap = place("heavy", [swapping]);
    recordRefusal(c, { kind: "heavy", label: null, hosts: withSwap.ok ? [] : withSwap.refusals }, NOW + 4 * MIN);
    expect(messagesTo(c.db, "orchestrator@app")).toHaveLength(2);
    // Ten minutes after the first notice the same causes notify again.
    expect(recordRefusal(c, { kind: "heavy", label: null, hosts: refusals() }, NOW + 11 * MIN).notice).toEqual({ to: "orchestrator@app", state: "sent" });
    expect(messagesTo(c.db, "orchestrator@app")).toHaveLength(3);
    const kept = recentRefusals(c.db, NOW);
    expect(kept.map((r) => [r.at - NOW, r.notice_to])).toEqual([
      [11 * MIN, "orchestrator@app"],
      [4 * MIN, "orchestrator@app"],
      [3 * MIN, null],
      [0, "orchestrator@app"],
    ]);
    expect(refusalLine(kept[3]!)).toMatch(/^\d\d:\d\d {2}heavy for backend@app "gate": build-box load, pressure; laptop down$/);
  });

  test("the throttle is per recipient: one project's notice never silences another project's", () => {
    const web = join(ws.home.dir, "web");
    mkdirSync(web);
    Bun.spawnSync(["git", "-C", web, "init", "-q"]);
    const app = ctx();
    const other = { ...ctx(), project: resolveProject(web) };
    expect(recordRefusal(app, { kind: "heavy", label: null, hosts: refusals() }, NOW).notice).toEqual({ to: "orchestrator@app", state: "sent" });
    const fromWeb = recordRefusal(other, { kind: "heavy", label: null, hosts: refusals() }, NOW + 3 * MIN).notice;
    expect(fromWeb).toEqual({ to: "orchestrator@web", state: "sent" });
    expect(refusalError("heavy", null, refusals(), fromWeb).split("\n").at(-1)).toBe("Heijunka told orchestrator@web. Try again later, or add --wait.");
    expect(messagesTo(app.db, "orchestrator@web")).toHaveLength(1);
    // Each project's next refusal is throttled by its own notice and names its own orchestrator.
    expect(recordRefusal(app, { kind: "heavy", label: null, hosts: refusals() }, NOW + 4 * MIN).notice).toEqual({ to: "orchestrator@app", state: "throttled", agoMs: 4 * MIN });
    expect(recordRefusal(other, { kind: "heavy", label: null, hosts: refusals() }, NOW + 5 * MIN).notice).toEqual({ to: "orchestrator@web", state: "throttled", agoMs: 2 * MIN });
    expect(messagesTo(app.db, "orchestrator@app")).toHaveLength(1);
  });

  test("the orchestrator's own refusal goes to the owner", () => {
    const c = { ...ctx(), me: { ...ctx().me, id: "orchestrator@app" } };
    expect(recordRefusal(c, { kind: "heavy", label: null, hosts: refusals() }, NOW).notice).toEqual({ to: "user", state: "sent" });
  });
});

describe("lease store", () => {
  let home: ReturnType<typeof tempHome>;
  beforeEach(() => {
    home = tempHome();
  });
  afterEach(() => home.cleanup());

  test("eight processes race on an idle 10-core host: the committed cost lets exactly two heavy claims in", async () => {
    const env = cleanEnv({ HEIJUNKA_HOME: home.dir, HEIJUNKA_MEASURE_FILE: measureFile(home.dir, "idle", { cores: 10, load1: 0, memGib: 64 }) });
    openDb(join(home.dir, "state", "hub.db")).close();
    const procs = Array.from({ length: 8 }, (_, i) =>
      Bun.spawn([process.execPath, MAIN, "lease", "claim", "--kind", "heavy", "--ttl", "1h", "--name", "build-box", "--holder", `racer-${i}`, "--rules", "{}", "--json"], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const codes = await Promise.all(procs.map((p) => p.exited));
    expect(codes.filter((c) => c === 0).length).toBe(2);
    expect(codes.filter((c) => c === 75).length).toBe(6);
    const db = openDb(join(home.dir, "state", "hub.db"));
    expect(activeLeases(db).map((l) => [l.kind, l.host])).toEqual([
      ["heavy", "build-box"],
      ["heavy", "build-box"],
    ]);
  });

  test("a claim that starts inside another claim's judgment cannot slip in: the count and the insert are one step", () => {
    const file = join(home.dir, "state", "hub.db");
    const a = openDb(file);
    const b = openDb(file);
    b.exec("PRAGMA busy_timeout = 0");
    const m = measured({ cores: 16, load1: 0, memGib: 64 });
    const capOne = rulesFor(host("laptop", { caps: { heavy: 1 } }), m.mem_total);
    const judge = (leases: LeaseRow[]) => admit("heavy", m, leases, capOne, NOW);
    const input = { kind: "heavy" as const, host: "laptop", ttlMs: 3_600_000, now: NOW };
    let inner = "";
    const outer = claimLease(a, { ...input, holder: "outer" }, (leases) => {
      try {
        inner = claimLease(b, { ...input, holder: "inner" }, judge).ok ? "won" : "refused";
      } catch (error) {
        inner = (error as Error).message;
      }
      return judge(leases);
    });
    expect(inner).toBe("database is locked");
    expect(outer.ok).toBe(true);
    expect(activeLeases(a, NOW).map((l) => l.holder)).toEqual(["outer"]);
  });

  test("a landing that its host refuses waits there for a minute: ordinary heavy claims wait behind it until it gets its lease or stops asking", () => {
    const db = openDb(join(home.dir, "state", "hub.db"));
    const on = (r: Reading) => cleanEnv({ HEIJUNKA_HOME: home.dir, HEIJUNKA_MEASURE_FILE: measureFile(home.dir, `m${r.load1}${r.swapRate?.ins ?? ""}`, r) });
    const paging = on({ cores: 24, load1: 2, memGib: 64, swapRate: { ins: 900, outs: 0 } });
    const quiet = on({ cores: 24, load1: 2, memGib: 64, swapRate: { ins: 0, outs: 0 } });
    const claim = (landing: boolean, label: string, env: Record<string, string | undefined>, at: number) => {
      const r = claimHere(db, { limits: {}, costs: {}, caps: {} }, { kind: "heavy", host: "studio", holder: "landq", ttlMs: 10 * MIN, label, landing }, env, at);
      return r.ok ? `${r.lease.landing ? "landing" : "heavy"} ${r.lease.label}` : r.admission.ok ? "" : r.admission.causes.map(describeCause).join("; ");
    };
    expect(claim(true, "train 1", paging, NOW)).toBe("paging 900 pages/s (limit 64), with swap 0.0 GB in use");
    expect(activeWaits(db, NOW)).toEqual([{ holder: "landq", label: "train 1", host: "studio", since: NOW, expires_at: NOW + MIN }]);
    expect(claim(false, "agent", quiet, NOW + 10_000)).toBe("a landing waits for room here (landings go first, one at a time)");
    // Each refusal keeps it waiting a minute more, from when it first waited.
    expect(claim(true, "train 1", paging, NOW + 50_000)).toBe("paging 900 pages/s (limit 64), with swap 0.0 GB in use");
    expect(activeWaits(db, NOW + 50_000)).toEqual([{ holder: "landq", label: "train 1", host: "studio", since: NOW, expires_at: NOW + 50_000 + MIN }]);
    expect(claim(false, "agent", quiet, NOW + 100_000)).toBe("a landing waits for room here (landings go first, one at a time)");
    // The landing gets its lease: its wait ends, and ordinary heavy work waits for the landing that runs.
    expect(claim(true, "train 1", quiet, NOW + 105_000)).toBe("landing train 1");
    expect(activeWaits(db, NOW + 105_000)).toEqual([]);
    expect(claim(false, "agent", quiet, NOW + 106_000)).toBe("a landing runs here (landings go first, one at a time)");
    // A second landing waits for the first, then stops asking: a minute later ordinary heavy work goes again.
    const first = activeLeases(db, NOW + 106_000).find((l) => l.label === "train 1")!;
    expect(claim(true, "train 2", quiet, NOW + 107_000)).toBe("a landing runs here (landings go first, one at a time)");
    db.query("DELETE FROM leases WHERE id = ?1").run(first.id);
    expect(claim(false, "agent", quiet, NOW + 107_000 + MIN - 1)).toBe("a landing waits for room here (landings go first, one at a time)");
    expect(claim(false, "agent", quiet, NOW + 107_000 + MIN)).toBe("heavy agent");
  });

  test("a lease that another task holds does not attach to a second task", () => {
    const db = openDb(join(home.dir, "state", "hub.db"));
    const yes = () => admit("agent", measured({ cores: 16, load1: 0, memGib: 64 }), [], rulesFor(host("laptop"), 64 * GIB), NOW);
    const held = claimLease(db, { kind: "agent", host: "laptop", holder: "t", ttlMs: HOUR, taskId: "TASK1", now: NOW }, yes);
    if (!held.ok) throw new Error("claim failed");
    expect(attachLease(db, held.lease.id, "TASK2", NOW)).toBeNull();
    expect(getLease(db, held.lease.id)?.task_id).toBe("TASK1");
    expect(attachLease(db, held.lease.id, "TASK1", NOW)?.task_id).toBe("TASK1");
  });

  test("watch deletes expired leases and landing waits, and keeps live ones", async () => {
    const db = openDb(join(home.dir, "state", "hub.db"));
    const yes = () => admit("sim", measured({ cores: 16, load1: 0, memGib: 64 }), [], rulesFor(host("laptop"), 64 * GIB), NOW);
    const kept = claimLease(db, { kind: "sim", host: "laptop", holder: "t", ttlMs: 3_600_000, now: NOW }, yes);
    const old = claimLease(db, { kind: "sim", host: "laptop", holder: "t", ttlMs: 1000, now: NOW }, yes);
    if (!kept.ok || !old.ok) throw new Error("claims failed");
    // A landing refused at NOW waits until NOW + 1 min; each attempt's label is a row of its own.
    const no = () => admit("heavy", measured({ cores: 16, load1: 0, memGib: 64, pressure: "critical" }), [], rulesFor(host("laptop"), 64 * GIB), NOW, { landing: true });
    expect(claimLease(db, { kind: "heavy", host: "laptop", holder: "q", ttlMs: MIN, label: "train 1", landing: true, now: NOW }, no).ok).toBe(false);
    const waits = () => db.query<{ label: string }, []>("SELECT label FROM landing_waits").all().map((w) => w.label);
    const report = await watchOnce(db, home.env, { retries: new Map(), lastReverify: Number.MAX_SAFE_INTEGER, lastSample: Number.MAX_SAFE_INTEGER }, NOW + 5000);
    expect(report.pruned).toEqual([old.lease.id]);
    expect(activeLeases(db, NOW + 5000).map((l) => l.id)).toEqual([kept.lease.id]);
    expect(waits()).toEqual(["train 1"]);
    await watchOnce(db, home.env, { retries: new Map(), lastReverify: Number.MAX_SAFE_INTEGER, lastSample: Number.MAX_SAFE_INTEGER }, NOW + MIN);
    expect(waits()).toEqual([]);
  });
});

describe("tasks hold leases", () => {
  let ws: ReturnType<typeof workspace>;
  let file: string;
  beforeEach(() => {
    ws = workspace("hosts:\n  - { name: laptop, ssh: null }\n");
    // 8 cores at load 2: a heavy task (5 cores) leaves (2 + 5) / 8; a second one starting would need 12 / 8.
    file = measureFile(ws.home.dir, "laptop", { cores: 8, load1: 2, memGib: 64 });
  });
  afterEach(() => ws.home.cleanup());

  const ctx = (): MailContext => ({
    db: openDb(join(ws.home.dir, "state", "hub.db")),
    project: resolveProject(ws.repo),
    env: { ...ws.home.env, HEIJUNKA_MEASURE_FILE: file, HEIJUNKA_HOST_LABEL: "laptop" },
    me: { id: "orchestrator@app", harness: "claude", sessionId: null, mode: "heijunka", depth: 0, threadId: null, isolation: null },
  });

  test("a host without headroom refuses a write task loudly; the lease ends with the task", async () => {
    const c = ctx();
    const first = await createTask(c, { to: "backend", brief: "Change a.txt.", doneWhen: "a.txt changed.", evidence: ["diff"] });
    expect(activeLeases(c.db).map((l) => [l.kind, l.host, l.task_id, l.label])).toEqual([["heavy", "laptop", first.task.id, "task: Change a.txt."]]);
    const refused = createTask(c, { to: "frontend", brief: "Change b.txt.", doneWhen: "b.txt changed.", evidence: ["diff"] });
    await expect(refused).rejects.toThrow(
      [
        'no host can admit heavy work "task: Change b.txt.".',
        "laptop: load 0.25 per core, 1.50 with this work (limit 1.00); 1 heavy lease: task: Change a.txt. (orchestrator@app)",
        "Heijunka told user. Try again later, or add --wait.",
        "Place the task with heijunka send --task (it places on any host with room). See heijunka hosts.",
      ].join("\n"),
    );
    // A read-only task takes an agent lease: (2 + 5 + 1) / 8 = 1.0 still admits.
    const research = await createTask(c, { to: "researcher", brief: "Find the docs.", doneWhen: "Docs linked.", evidence: ["url"] });
    expect(activeLeases(c.db).map((l) => [l.kind, l.task_id])).toEqual([
      ["heavy", first.task.id],
      ["agent", research.task.id],
    ]);
    failTask(c.db, first.task.id, "orchestrator@app", "dropped");
    expect(activeLeases(c.db).map((l) => [l.kind, l.task_id])).toEqual([["agent", research.task.id]]);
  });

  test("a task lease renews while its owner runs, expires after its owner dies, and ends with a task closed elsewhere", async () => {
    const c = ctx();
    const t0 = Date.now();
    const at = (hours: number) => t0 + hours * HOUR;
    const running = await createTask(c, { to: "backend", brief: "Long work.", doneWhen: "Done.", evidence: ["diff"] });
    const orphan = await createTask(c, { to: "researcher", brief: "Read the docs.", doneWhen: "Read.", evidence: ["url"] });
    const orphanLease = activeLeases(c.db).find((l) => l.task_id === orphan.task.id)!.id;
    const dead = Bun.spawnSync(["true"]).pid;
    acquireLock(c.db, running.task.owner_id, process.pid);
    acquireLock(c.db, orphan.task.owner_id, dead);
    const env = { ...c.env, HEIJUNKA_WATCH_STRANDED_MS: String(100 * HOUR) };
    const state = { retries: new Map(), lastReverify: Number.MAX_SAFE_INTEGER, lastSample: Number.MAX_SAFE_INTEGER };
    const pruned: string[] = [];
    for (const hours of [1, 2, 3, 4, 5, 6, 7]) pruned.push(...(await watchOnce(c.db, env, state, at(hours))).pruned);
    // 7 h in, the running task's lease is live for 6 h more; the dead owner's lease expired at 6 h.
    expect(activeLeases(c.db, at(7)).map((l) => [l.task_id, l.expires_at])).toEqual([[running.task.id, at(13)]]);
    expect(pruned).toEqual([orphanLease]);

    // A heijunka without lease support closed the task: the next watch releases its lease.
    c.db.query("UPDATE tasks SET status = 'closed' WHERE id = ?1").run(running.task.id);
    const report = await watchOnce(c.db, env, state, at(8));
    expect(report.renewed).toEqual([]);
    expect(activeLeases(c.db, at(8))).toEqual([]);

  });

  test("MCP task_create places the task by default and returns a refusal as an error", async () => {
    const c = ctx();
    const lines: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => {
      lines.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    const call = (id: number, to: string, brief: string) =>
      handleRequest(() => c, { jsonrpc: "2.0", id, method: "tools/call", params: { name: "task_create", arguments: { to, brief, done_when: "Done.", evidence: ["diff"] } } });
    try {
      await call(1, "backend", "Change a.txt.");
      await call(2, "frontend", "Change b.txt.");
    } finally {
      process.stdout.write = write;
    }
    const [ok, refused] = lines.map((l) => JSON.parse(l).result);
    expect(ok.content[0].text).toMatch(/^Task [0-9A-Z]{26} for backend@app \(worktree, branch heijunka\/[0-9a-z]{8}\) on laptop \(lease [0-9A-Z]{26}@laptop\)\. /);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text.split("\n").slice(0, 2)).toEqual([
      'no host can admit heavy work "task: Change b.txt.".',
      "laptop: load 0.25 per core, 1.50 with this work (limit 1.00); 1 heavy lease: task: Change a.txt. (orchestrator@app on laptop)",
    ]);
  });
});

/** The parent env without harness or heijunka variables. */
function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("CLAUDE") && !k.startsWith("CODEX") && !k.startsWith("HEIJUNKA_")) env[k] = v;
  return { ...env, ...extra };
}

describe("snapshots of a work tree", () => {
  let home: ReturnType<typeof tempHome>;
  let repo: string;
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();
  beforeEach(() => {
    home = tempHome();
    repo = join(home.dir, "repo");
    mkdirSync(join(repo, "sub"), { recursive: true });
    git("init", "-q");
    writeFileSync(join(repo, ".gitignore"), "ignored.txt\n");
    writeFileSync(join(repo, "a.txt"), "one\n");
    writeFileSync(join(repo, "b.txt"), "one\n");
    writeFileSync(join(repo, "gone.txt"), "one\n");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
  });
  afterEach(() => home.cleanup());

  test("staged, unstaged and untracked files go in, a deleted file goes out, an ignored file stays out; the caller's index, HEAD and files stay as they were", async () => {
    writeFileSync(join(repo, "a.txt"), "staged\n");
    git("add", "a.txt");
    writeFileSync(join(repo, "b.txt"), "unstaged\n");
    writeFileSync(join(repo, "sub", "new.txt"), "untracked\n");
    writeFileSync(join(repo, "ignored.txt"), "ignored\n");
    rmSync(join(repo, "gone.txt"));
    const index = readFileSync(join(repo, ".git", "index"));
    const before = { head: git("rev-parse", "HEAD"), status: git("status", "--porcelain", "--ignored"), refs: git("for-each-ref") };
    const snap = await snapshotSource(join(repo, "sub"));
    if ("error" in snap) throw new Error(snap.error);
    expect(snap).toMatchObject({ dir: join(repo, "sub"), repo: realpathSync(repo), subdir: "sub", changed: 4 });
    expect(git("rev-parse", `${snap.sha}^`)).toBe(before.head);
    expect(git("ls-tree", "-r", "--name-only", snap.sha).split("\n")).toEqual([".gitignore", "a.txt", "b.txt", "sub/new.txt"]);
    expect(["a.txt", "b.txt", "sub/new.txt"].map((f) => git("show", `${snap.sha}:${f}`))).toEqual(["staged", "unstaged", "untracked"]);
    expect(readFileSync(join(repo, ".git", "index"))).toEqual(index);
    expect({ head: git("rev-parse", "HEAD"), status: git("status", "--porcelain", "--ignored"), refs: git("for-each-ref") }).toEqual(before);
    expect(readFileSync(join(repo, "ignored.txt"), "utf8")).toBe("ignored\n");
  });

  test("a clean tree is HEAD itself; a directory outside any work tree is an error", async () => {
    expect(await snapshotSource(repo)).toMatchObject({ sha: git("rev-parse", "HEAD"), changed: 0 });
    // An ignored file alone leaves the tree clean.
    writeFileSync(join(repo, "ignored.txt"), "ignored\n");
    expect(await snapshotSource(repo)).toMatchObject({ sha: git("rev-parse", "HEAD"), changed: 0 });
    const plain = join(home.dir, "plain");
    mkdirSync(plain);
    expect(await snapshotSource(plain)).toEqual({ error: `${plain} is not in a git work tree.`, outside: true });
  });
});

describe("run trees", () => {
  const dotted = (path: string) => path.split("/").some((part) => part.startsWith("."));
  /** A repository with one commit, for work trees. */
  const repoIn = (dir: string) => {
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
    git("init", "-q");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base");
    return { repo, git };
  };
  const id = (name: string) => `${name.padEnd(26, "0")}-0123abcd`;

  test.if(process.platform === "darwin")("the default hub makes its run trees in ~/Library/Caches/heijunka/run-trees, a path with no dot directory (Biome's !**/.local/** ignored every file of a tree under ~/.local/state); a hub with its own state directory (HEIJUNKA_HOME, HEIJUNKA_STATE_HOME or XDG_STATE_HOME) keeps them there", () => {
    const home = tempHome();
    try {
      const caches = join(homedir(), "Library", "Caches", "heijunka", "run-trees");
      expect([runTreesDir({}), dotted(runTreesDir({}))]).toEqual([caches, false]);
      // An XDG_STATE_HOME that names the default directory is the default hub.
      expect(runTreesDir({ XDG_STATE_HOME: join(homedir(), ".local", "state") })).toBe(caches);
      expect(runTreesDir({ HEIJUNKA_HOME: join(home.dir, "hub2") })).toBe(join(home.dir, "hub2", "state", "run-trees"));
      expect(runTreesDir({ HEIJUNKA_STATE_HOME: join(home.dir, "s") })).toBe(join(home.dir, "s", "run-trees"));
      expect(runTreesDir({ XDG_STATE_HOME: join(home.dir, "x") })).toBe(join(home.dir, "x", "heijunka", "run-trees"));
      expect(runTree({ XDG_STATE_HOME: join(home.dir, "x") }, "R1")).toBe(join(realpathSync(join(home.dir, "x", "heijunka", "run-trees")), "heijunka-run-R1"));
    } finally {
      home.cleanup();
    }
  });

  test("on Linux the default hub makes its run trees in /var/tmp/heijunka-<uid>/run-trees, a path with no dot directory; a hub with its own state directory keeps them there", () => {
    const home = tempHome();
    try {
      const linux = join("/var/tmp", `heijunka-${process.getuid?.() ?? 0}`, "run-trees");
      expect([runTreesDir({}, "linux"), dotted(runTreesDir({}, "linux"))]).toEqual([linux, false]);
      expect(runTreesDir({ HEIJUNKA_HOME: join(home.dir, "hub2") }, "linux")).toBe(join(home.dir, "hub2", "state", "run-trees"));
    } finally {
      home.cleanup();
    }
  });

  test("two hubs that differ only by XDG_STATE_HOME never share a run-trees directory: one hub's reaper leaves the other's tree", async () => {
    const home = tempHome();
    const [envA, envB] = [{ XDG_STATE_HOME: join(home.dir, "a") }, { XDG_STATE_HOME: join(home.dir, "b") }];
    try {
      expect(runTreesDir(envA)).toBe(join(home.dir, "a", "heijunka", "run-trees"));
      expect(runTreesDir(envB)).toBe(join(home.dir, "b", "heijunka", "run-trees"));
      const { repo, git } = repoIn(home.dir);
      const tree = runTree(envA, id("01R6HUBA"));
      git("worktree", "add", "-q", "--detach", tree, "HEAD");
      expect(await reapRuns(openDb(join(home.dir, "b", "heijunka", "hub.db")), envB, [repo])).toEqual([]);
      expect(existsSync(join(tree, ".git"))).toBe(true);
      // Hub A knows its own tree (no note and no live lease there: over).
      expect(await reapRuns(openDb(join(home.dir, "a", "heijunka", "hub.db")), envA, [repo])).toEqual([id("01R6HUBA")]);
      expect(existsSync(tree)).toBe(false);
    } finally {
      home.cleanup();
    }
  });

  test("MX5: reaper prunes stale git worktree registrations after run-trees directory is externally deleted", async () => {
    const home = tempHome();
    const env = { XDG_STATE_HOME: join(home.dir, "cache-gone") };
    try {
      const { repo, git } = repoIn(home.dir);
      const runId = id("01MX5GONE");
      const tree = runTree(env, runId);
      git("worktree", "add", "-q", "--detach", tree, "HEAD");
      // Simulate external cache eviction wiping the entire run-trees directory.
      rmSync(runTreesDir(env), { recursive: true, force: true });
      expect(existsSync(runTreesDir(env))).toBe(false);
      // Git still reports the missing worktree until pruned.
      expect(git("worktree", "list", "--porcelain").stdout.toString()).toContain(`heijunka-run-${runId}`);
      const db = openDb(join(home.dir, "cache-gone", "heijunka", "hub.db"));
      expect(await reapRuns(db, env, [repo])).toEqual([runId]);
      expect(git("worktree", "list", "--porcelain").stdout.toString()).not.toContain(`heijunka-run-${runId}`);
    } finally {
      home.cleanup();
    }
  });

  /** A process's start as a holder notes it: `TZ=UTC LC_ALL=C ps -o lstart=`. */
  const startOf = (pid: number) => Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], { env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).stdout.toString().trim();

  test("the reaper ends a dead holder's groups only when a group's leader is the process the holder noted, also a group the command started once the command's own group is gone; a group id that now names another process, or a note with no start (an older holder's), leaves the group alone", async () => {
    const home = tempHome();
    const env = { XDG_STATE_HOME: join(home.dir, "a") };
    const sleepers = [0, 1, 2, 3].map(() => spawn("sleep", ["30"], { detached: true, stdio: "ignore" }));
    try {
      const { repo } = repoIn(home.dir);
      const gone = Bun.spawnSync(["true"]).pid;
      const [run, later, older, orphan] = sleepers.map((s) => s.pid!) as [number, number, number, number];
      const notes = join(home.dir, "a", "heijunka", "commit-runs");
      mkdirSync(notes, { recursive: true });
      const note = (name: string, fields: object) => writeFileSync(join(notes, `${id(name)}.json`), JSON.stringify({ repo: realpathSync(repo), holder: gone, ...fields }));
      note("01R7RUN", { groups: [{ group: run, started: startOf(run) }] });
      note("01R7LATER", { groups: [{ group: later, started: "Thu Jan  1 00:00:00 2000" }] });
      note("01R7OLDER", { group: older });
      // The command exited first: its group is gone, and the group it started runs on.
      note("01R7ORPHAN", { groups: [{ group: gone, started: "Thu Jan  1 00:00:00 2000" }, { group: orphan, started: startOf(orphan) }] });
      await reapRuns(openDb(join(home.dir, "a", "heijunka", "hub.db")), env, [repo]);
      expect([run, later, older, orphan].map(isPidAlive)).toEqual([false, true, true, false]);
      // The noted groups are gone, or name a later process: those runs are over. The older note keeps its run.
      expect(readdirSync(notes)).toEqual([`${id("01R7OLDER")}.json`]);
    } finally {
      for (const s of sleepers) s.kill("SIGKILL");
      home.cleanup();
    }
  });

  test("the reaper ends the runs of dead holders at the same time, not one after another", async () => {
    const home = tempHome();
    const env = { XDG_STATE_HOME: join(home.dir, "a") };
    // Each group takes 3 s to stop, as a gate runner that removes its containers does.
    const slow = [0, 1, 2].map(() => spawn("sh", ["-c", "trap 'sleep 3; exit 0' TERM; while :; do sleep 0.1; done"], { detached: true, stdio: "ignore" }));
    try {
      const { repo } = repoIn(home.dir);
      const gone = Bun.spawnSync(["true"]).pid;
      const notes = join(home.dir, "a", "heijunka", "commit-runs");
      mkdirSync(notes, { recursive: true });
      for (const [i, s] of slow.entries()) writeFileSync(join(notes, `${id(`01R8SLOW${i}`)}.json`), JSON.stringify({ repo: realpathSync(repo), holder: gone, groups: [{ group: s.pid, started: startOf(s.pid!) }] }));
      const from = Date.now();
      await reapRuns(openDb(join(home.dir, "a", "heijunka", "hub.db")), env, [repo]);
      const took = Date.now() - from;
      expect(slow.map((s) => isPidAlive(s.pid!))).toEqual([false, false, false]);
      expect([took >= 3_000, took < 6_000]).toEqual([true, true]);
      expect(readdirSync(notes)).toEqual([]);
    } finally {
      for (const s of slow) {
        try {
          process.kill(-s.pid!, "SIGKILL");
        } catch {}
      }
      home.cleanup();
    }
  }, 20_000);

  test.if(process.platform === "darwin")("the default hub's reaper still removes a tree that 1bd3857 made in ~/.local/state/heijunka/run-trees, and one in the new directory, once their leases are not live, then removes the old directory once it is empty (a live run's tree keeps it); another hub's tree stays", () => {
    const home = tempHome();
    try {
      const { repo, git } = repoIn(home.dir);
      const oldDir = join(home.dir, ".local", "state", "heijunka", "run-trees");
      const trees = {
        old: join(oldDir, `heijunka-run-${id("01R5OLD")}`),
        // A 1bd3857 run still live through the upgrade: its holder (this test) noted it.
        live: join(oldDir, `heijunka-run-${id("01R6LIVE")}`),
        now: join(home.dir, "Library", "Caches", "heijunka", "run-trees", `heijunka-run-${id("01R5NEW")}`),
        other: join(home.dir, "hub2", "state", "run-trees", `heijunka-run-${id("01R5OTHER")}`),
      };
      for (const tree of Object.values(trees)) {
        mkdirSync(join(tree, ".."), { recursive: true });
        git("worktree", "add", "-q", "--detach", tree, "HEAD");
      }
      // paths.ts reads homedir(), so the default hub of this HOME runs in a process of its own.
      const reap = () => {
        const script = `import { reapRuns } from ${JSON.stringify(resolve(ROOT, "src", "hosts", "commit-runs.ts"))};
import { paths } from ${JSON.stringify(resolve(ROOT, "src", "core", "paths.ts"))};
import { openDb } from ${JSON.stringify(resolve(ROOT, "src", "store", "db.ts"))};
console.log(JSON.stringify((await reapRuns(openDb(paths().db), process.env, [process.argv[1]])).sort()));`;
        const env = cleanEnv({ HOME: home.dir });
        delete env.XDG_STATE_HOME;
        const r = Bun.spawnSync([process.execPath, "-e", script, repo], { env, stdout: "pipe", stderr: "pipe" });
        expect(r.stderr.toString()).toBe("");
        return JSON.parse(r.stdout.toString());
      };
      const notes = join(home.dir, ".local", "state", "heijunka", "commit-runs");
      mkdirSync(notes, { recursive: true });
      writeFileSync(join(notes, `${id("01R6LIVE")}.json`), JSON.stringify({ repo: realpathSync(repo), holder: process.pid }));
      expect(reap()).toEqual([id("01R5NEW"), id("01R5OLD")]);
      // The old directory stays while a live tree is in it.
      expect([existsSync(trees.old), existsSync(trees.now), existsSync(trees.other), existsSync(join(trees.live, ".git")), existsSync(oldDir)]).toEqual([false, false, true, true, true]);
      rmSync(join(notes, `${id("01R6LIVE")}.json`));
      expect(reap()).toEqual([id("01R6LIVE")]);
      expect([existsSync(trees.live), existsSync(oldDir)]).toEqual([false, false]);
    } finally {
      home.cleanup();
    }
  });
});

describe("hosts over ssh", () => {
  let here: ReturnType<typeof workspace>;
  let far: ReturnType<typeof tempHome>;
  let idle: string;
  let busy: string;

  beforeEach(() => {
    here = workspace("hosts:\n  - { name: laptop, ssh: null }\n  - { name: build-box, ssh: build-box }\n");
    far = tempHome();
    for (const dir of [here.home.dir, far.dir]) {
      const bin = join(dir, "user", ".local", "bin", "heijunka");
      mkdirSync(join(dir, "user", ".local", "bin"), { recursive: true });
      writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${MAIN}" "$@"\n`);
      chmodSync(bin, 0o755);
    }
    mkdirSync(join(far.dir, "config"), { recursive: true });
    installStarterRoles(STARTER_ROLE_NAMES, { env: far.env });
    writeFileSync(join(far.dir, "config", "policy.yaml"), `router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\n${GATES_YAML}`);
    idle = measureFile(here.home.dir, "idle", { cores: 24, load1: 2, memGib: 64 });
    busy = measureFile(here.home.dir, "busy", { cores: 16, load1: 20, memGib: 128, top: [{ pid: 7, command: "node (vitest)", cpu: 900, rss: 4 * GIB }] });
  });
  afterEach(() => {
    here.home.cleanup();
    far.cleanup();
  });

  const envFor = (extra: Record<string, string>) =>
    cleanEnv({
      HEIJUNKA_HOME: here.home.dir,
      HEIJUNKA_HOST_LABEL: "laptop",
      HEIJUNKA_NO_NOTIFY: "1",
      HEIJUNKA_MEASURE_FILE: busy,
      HEIJUNKA_SSH: FAKE_SSH,
      FAKE_SSH_HOME: join(far.dir, "user"),
      FAKE_SSH_HEIJUNKA_HOME: far.dir,
      FAKE_SSH_LABEL: "build-box",
      FAKE_SSH_MEASURE_FILE: idle,
      ...extra,
    });

  function heijunka(args: string[], extra: Record<string, string> = {}) {
    const r = Bun.spawnSync([process.execPath, MAIN, ...args], { cwd: here.repo, env: envFor(extra), stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  }

  const started = (args: string[], extra: Record<string, string> = {}) =>
    Bun.spawn([process.execPath, MAIN, ...args], { cwd: here.repo, env: envFor(extra), stdout: "pipe", stderr: "pipe" });

  /** The line that a command wrote to `file` once it started. */
  async function lineIn(file: string): Promise<string> {
    for (let i = 0; i < 200; i++) {
      if (existsSync(file) && readFileSync(file, "utf8").endsWith("\n")) return readFileSync(file, "utf8").trim();
      await Bun.sleep(25);
    }
    throw new Error(`no line in ${file}`);
  }

  /** The pid that a command wrote to `file` once it started. */
  const pidIn = async (file: string) => Number(await lineIn(file));

  /** Wait until `leases()` is empty. At each look, a lease that is gone means the command is gone. */
  async function leaseEndsAfter(pid: number, leases: () => LeaseRow[], withinMs: number): Promise<number> {
    const from = Date.now();
    for (;;) {
      if (!leases().length) {
        expect(isPidAlive(pid)).toBe(false);
        return Date.now() - from;
      }
      if (Date.now() - from > withinMs) throw new Error(`lease still held after ${withinMs} ms; command alive: ${isPidAlive(pid)}`);
      await Bun.sleep(25);
    }
  }

  const hereLeases = () => activeLeases(openDb(join(here.home.dir, "state", "hub.db")));

  const farLeases = () => activeLeases(openDb(join(far.dir, "state", "hub.db")));

  test("each host reads the work queues of its own policy: a run that waits in a queue goes to the host with less heavy work", () => {
    const tickets = join(far.dir, "user", "tickets");
    mkdirSync(tickets, { recursive: true });
    for (const name of ["a", "b"]) writeFileSync(join(tickets, `${name}.json`), JSON.stringify({ pid: process.pid }));
    writeFileSync(join(far.dir, "config", "policy.yaml"), "router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\nqueues:\n  - { name: ports, dir: ~/tickets }\n");
    // laptop at (8 + 5) / 16 admits heavy work with less headroom than build-box. Its 48 GB keep 40 GB after
    // the run, as build-box's 64 GB do behind its two queued runs, so free memory does not decide.
    const roomy = { HEIJUNKA_MEASURE_FILE: measureFile(here.home.dir, "roomy", { cores: 16, load1: 8, memGib: 48 }) };
    const ranOn = (...flags: string[]) => / on (\S+): /.exec(heijunka(["run", "--kind", "heavy", ...flags, "--dir", here.repo, "--", "true"], roomy).stderr)?.[1];
    expect(heijunka(["hosts"], roomy).stdout.split("\n").slice(0, 3)).toEqual([
      "host       reach  load/core      mem avail  pressure  swap  leases h/s/a  sims  queued  admits",
      "laptop     ok     0.50 (8.0/16)  48/48 GB   normal    0 GB  0/0/0         0     -       all",
      "build-box  ok     0.08 (2.0/24)  64/64 GB   normal    0 GB  0/0/0         0     2       all",
    ]);
    // laptop reads no queue, so the queues cannot be compared: headroom sends the run to build-box.
    expect(ranOn("--in-queue")).toBe("build-box");
    // A queue directory that does not exist yet counts as 0 waiters so queue ranking still works.
    const hereQueue = join(here.home.dir, "here-tickets");
    appendFileSync(join(here.home.dir, "config", "policy.yaml"), `queues:\n  - { name: ports, dir: ${hereQueue} }\n`);
    expect(heijunka(["hosts"], roomy).stdout.split("\n")[1]).toBe("laptop     ok     0.50 (8.0/16)  48/48 GB   normal    0 GB  0/0/0         0     0       all");
    expect(ranOn("--in-queue")).toBe("laptop");
    mkdirSync(hereQueue);
    expect(heijunka(["hosts"], roomy).stdout.split("\n")[1]).toBe("laptop     ok     0.50 (8.0/16)  48/48 GB   normal    0 GB  0/0/0         0     0       all");
    expect(ranOn("--in-queue")).toBe("laptop");
    // A build waits in no queue: free memory ties, so headroom.
    expect(ranOn()).toBe("build-box");
    for (const name of ["a", "b"]) rmSync(join(tickets, `${name}.json`));
    expect(ranOn("--in-queue")).toBe("build-box");
  }, 30_000);

  test("run --landing goes first on a busy host: a second landing and ordinary heavy work wait behind it, and hosts and lease ls show both", async () => {
    const leaseFile = join(here.home.dir, "landing.lease");
    // build-box at load 20 on 16 cores takes no ordinary heavy work; the landing goes anyway.
    const first = started(["run", "--kind", "heavy", "--landing", "--host", "build-box", "--label", "train 1", "--dir", here.repo, "--", "sh", "-c", `echo $HEIJUNKA_LEASE > ${leaseFile}; exec sleep 30`], { FAKE_SSH_MEASURE_FILE: busy });
    const ref = await lineIn(leaseFile);
    expect(ref).toMatch(/^[0-9A-Z]{26}@build-box$/);
    const [held] = (JSON.parse(heijunka(["lease", "ls", "--json"]).stdout) as { leases: (LeaseRow & { ref: string })[] }).leases;
    expect([held!.ref, held!.label, held!.landing]).toEqual([ref, "train 1", 1]);
    const holder = held!.holder;
    // build-box is idle now: only the landing holds ordinary heavy work back.
    const heavy = heijunka(["lease", "acquire", "--kind", "heavy", "--host", "build-box", "--label", "agent gate"]);
    expect(heavy.code).toBe(75);
    expect(heavy.stderr).toContain(`\nbuild-box: a landing runs here (landings go first, one at a time); 1 heavy lease: train 1 (landing, ${holder})\n`);
    const second = heijunka(["lease", "acquire", "--kind", "heavy", "--landing", "--host", "build-box", "--label", "train 2"]);
    expect(second.code).toBe(75);
    expect(second.stderr).toContain("\nbuild-box: a landing runs here (landings go first, one at a time); 1 heavy lease:");
    expect(heijunka(["hosts"]).stdout.split("\n").filter((l) => l.startsWith("build-box"))).toEqual([
      "build-box  ok     0.08 (2.0/24)   64/64 GB    normal    0 GB  1/0/0         0     -       sim, agent",
      `build-box: a landing runs: train 1 (${holder}, 0 min); a landing waits: train 2 (${holder}, 0 min).`,
      "build-box takes no heavy work: a landing runs here and a landing waits for room here (landings go first, one at a time).",
    ]);
    // The clock is the CLI's local time; the test runner's time zone can differ.
    expect(heijunka(["lease", "ls"]).stdout.split("\n").slice(0, 2).map((l) => l.replace(/\d\d:\d\d/, "<hh:mm>"))).toEqual([
      `${ref}  heavy  until <hh:mm>  landing  train 1  (${holder})`,
      `waiting landing on build-box since <hh:mm>  train 2  (${holder})`,
    ]);
    const { waits } = JSON.parse(heijunka(["lease", "ls", "--json"]).stdout) as { waits: LandingWait[] };
    expect(waits.map((w) => [w.host, w.label, w.holder])).toEqual([["build-box", "train 2", holder]]);
    first.kill("SIGTERM");
    expect(await first.exited).toBe(143);
    expect(await new Response(first.stderr).text()).toMatch(/^heijunka: lease [0-9A-Z]{26}@build-box on build-box: heavy, a landing \(it goes first\), no headroom left, expires \d\d:\d\d$/m);
    // The first landing is gone; the second still waits, so ordinary heavy work still waits.
    expect(heijunka(["lease", "acquire", "--kind", "heavy", "--host", "build-box"]).stderr).toContain("build-box: a landing waits for room here (landings go first, one at a time)");
    const won = heijunka(["lease", "acquire", "--kind", "heavy", "--landing", "--host", "build-box", "--label", "train 2", "--json"]);
    expect(won.code).toBe(0);
    const train2 = (JSON.parse(won.stdout) as { ref: string; lease: LeaseRow }).lease;
    expect([train2.label, train2.landing]).toEqual(["train 2", 1]);
    expect(heijunka(["lease", "acquire", "--kind", "heavy", "--host", "build-box"]).stderr).toContain("build-box: a landing runs here (landings go first, one at a time)");
    heijunka(["lease", "release", `${train2.id}@build-box`]);
    expect(heijunka(["lease", "acquire", "--kind", "heavy", "--host", "build-box"]).code).toBe(0);
  }, 30_000);

  test("a heavy run whose command names a full gate takes a gate lease: a second gate waits, other heavy work goes, and hosts and lease ls show it", async () => {
    const leaseFile = join(here.home.dir, "gate.lease");
    // laptop (load 20 on 16 cores) takes no heavy work, so every run goes to build-box.
    const first = started(["run", "--kind", "heavy", "--label", "gate 1", "--dir", here.repo, "--", "sh", "-c", `echo $HEIJUNKA_LEASE > ${leaseFile}; exec sleep 30 # bun run static-checks`]);
    const ref = await lineIn(leaseFile);
    const [held] = (JSON.parse(heijunka(["lease", "ls", "--json"]).stdout) as { leases: (LeaseRow & { ref: string })[] }).leases;
    expect([held!.ref, held!.label, held!.gate, held!.landing]).toEqual([ref, "gate 1", 1, 0]);
    const holder = held!.holder;
    for (const command of [["bun", "run", "test:integration"], ["bun", "scripts/static-checks.ts", "--only", "lint"], ["bun", "--no-env-file", "scripts/test-integration.ts"]]) {
      const second = heijunka(["run", "--kind", "heavy", "--label", "gate 2", "--dir", here.repo, "--", ...command]);
      expect([second.code, second.stdout]).toEqual([75, ""]);
      expect(second.stderr).toContain(`\nbuild-box: a full gate runs here (one full gate per host at a time); 1 heavy lease: gate 1 (gate, ${holder})\n`);
    }
    // --gate marks a command that names no gate.
    expect(heijunka(["run", "--kind", "heavy", "--gate", "--dir", here.repo, "--", "true"]).code).toBe(75);
    // Other heavy work goes beside the gate.
    const build = heijunka(["run", "--kind", "heavy", "--dir", here.repo, "--", "echo", "built"]);
    expect([build.code, build.stdout]).toEqual([0, "built\n"]);
    expect(heijunka(["hosts"]).stdout.split("\n").filter((l) => l.startsWith("build-box"))).toEqual([
      "build-box  ok     0.08 (2.0/24)   64/64 GB    normal    0 GB  1/0/0         0     -       all",
      `build-box: a full gate runs: gate 1 (${holder}, 0 min).`,
    ]);
    expect(heijunka(["lease", "ls"]).stdout.split("\n")[0]!.replace(/\d\d:\d\d/, "<hh:mm>")).toBe(`${ref}  heavy  until <hh:mm>  gate  gate 1  (${holder})`);
    first.kill("SIGTERM");
    expect(await first.exited).toBe(143);
    expect(await new Response(first.stderr).text()).toMatch(/^heijunka: lease [0-9A-Z]{26}@build-box on build-box: heavy, a full gate \(one per host at a time\), \d+% headroom left, expires \d\d:\d\d$/m);
    // The gate is gone, so the next one goes.
    const next = heijunka(["run", "--kind", "heavy", "--dir", here.repo, "--", "sh", "-c", "echo ran # static-checks"]);
    expect([next.code, next.stdout]).toEqual([0, "ran\n"]);
    expect(farLeases()).toEqual([]);
  }, 30_000);

  test("a full gate is heavy work; an older heijunka there claims it as ordinary heavy work, so this side releases that lease and the host counts as down for the gate", () => {
    expect(heijunka(["run", "--kind", "agent", "--gate", "--", "true"])).toEqual({ code: 1, stdout: "", stderr: "heijunka: A full gate is heavy work: give --kind heavy with --gate.\n" });
    expect(heijunka(["lease", "claim", "--kind", "sim", "--gate", "--name", "laptop", "--holder", "t", "--json"])).toEqual({ code: 1, stdout: "", stderr: "heijunka: A full gate is heavy work: give --kind heavy with --gate.\n" });
    // The older heijunka (8251ee1) takes --gate as a flag it does not know, and its lease has no gate field.
    writeFileSync(
      join(far.dir, "user", ".local", "bin", "heijunka"),
      `#!/bin/sh\nfor a in "$@"; do shift; [ "$a" = --gate ] || set -- "$@" "$a"; done\nif [ "$1 $2" = "lease claim" ]; then "${process.execPath}" "${MAIN}" "$@" | sed 's/,"gate":[01]//'; exit 0; fi\nexec "${process.execPath}" "${MAIN}" "$@"\n`,
    );
    const r = heijunka(["run", "--kind", "heavy", "--label", "gate 1", "--dir", here.repo, "--", "bun", "run", "static-checks"]);
    expect([r.code, r.stdout]).toEqual([75, ""]);
    expect(r.stderr.split("\n").slice(0, 3)).toEqual([
      'heijunka: no host can admit heavy work "gate 1".',
      "laptop: load 1.25 per core, 1.56 with this work (limit 1.00)",
      "build-box: its heijunka has no one-gate-per-host rule (--gate); update it",
    ]);
    expect([farLeases(), hereLeases()]).toEqual([[], []]);
    // Ordinary heavy work still goes there.
    expect(heijunka(["run", "--kind", "heavy", "--dir", here.repo, "--", "true"]).code).toBe(0);
  });

  describe("a gate under a unit's lease", () => {
    const unitLease = () => JSON.parse(heijunka(["lease", "acquire", "--kind", "heavy", "--json"]).stdout) as { ref: string; lease: LeaseRow };
    /** A gate command that notes its start and end in `log`, then holds the gate for `seconds`. */
    const gateCommand = (log: string, tag: string, seconds: number) => ["sh", "-c", `echo ${tag} start >> ${log}; sleep ${seconds}; echo ${tag} end >> ${log} # bun run static-checks`];
    const marks = () => farLeases().map((l) => [`${l.id}@build-box`, l.gate, l.gate_until === null ? null : "until"]);

    test("two gates under two unit leases on one host at once: one marks its lease and runs, the other exits 75 and runs nothing; both leases stay, with no mark", async () => {
      const [a, b] = [unitLease(), unitLease()];
      expect([a.lease.host, b.lease.host]).toEqual(["build-box", "build-box"]);
      const log = join(here.home.dir, "gates.log");
      const runs = [a, b].map((u, i) => started(["run", "--lease", u.ref, "--dir", here.repo, "--", ...gateCommand(log, `gate${i}`, 4)]));
      const codes = await Promise.all(runs.map((r) => r.exited));
      const errs = await Promise.all(runs.map((r) => new Response(r.stderr).text()));
      expect(codes.toSorted()).toEqual([0, 75]);
      const lost = codes.indexOf(75);
      const won = 1 - lost;
      expect(readFileSync(log, "utf8")).toBe(`gate${won} start\ngate${won} end\n`);
      expect(errs[lost]).toContain(`heijunka: no room for a full gate under lease ${[a, b][lost]!.lease.id}: a full gate runs here (one full gate per host at a time). Nothing ran; give --wait to wait for it.\n`);
      expect(marks()).toEqual([
        [a.ref, 0, null],
        [b.ref, 0, null],
      ]);
    }, 30_000);

    test("with --wait, the second gate waits for the first gate's end, then runs; lease ls shows the mark while the gate runs", async () => {
      const [a, b] = [unitLease(), unitLease()];
      const log = join(here.home.dir, "gates.log");
      const first = started(["run", "--lease", a.ref, "--dir", here.repo, "--", ...gateCommand(log, "a", 3)], { HEIJUNKA_HOLD_BEAT_MS: "100" });
      await lineIn(log);
      expect(marks()).toEqual([
        [a.ref, 1, "until"],
        [b.ref, 0, null],
      ]);
      // The holder's beat keeps the mark while the gate runs.
      const until = farLeases()[0]!.gate_until!;
      await Bun.sleep(300);
      expect(farLeases()[0]!.gate_until!).toBeGreaterThan(until);
      expect(heijunka(["lease", "ls"]).stdout.split("\n")[0]).toMatch(new RegExp(`^${a.ref}  heavy  until \\d\\d:\\d\\d  gate  `));
      const second = heijunka(["run", "--lease", b.ref, "--wait=1m", "--dir", here.repo, "--", ...gateCommand(log, "b", 0)], { HEIJUNKA_WAIT_STEP_MS: "200" });
      expect(await first.exited).toBe(0);
      expect(second.code).toBe(0);
      expect(second.stderr).toContain(`heijunka: a full gate under lease ${b.lease.id} waits up to 1 min: a full gate runs here (one full gate per host at a time).\n`);
      expect(readFileSync(log, "utf8")).toBe("a start\na end\nb start\nb end\n");
      expect(marks()).toEqual([
        [a.ref, 0, null],
        [b.ref, 0, null],
      ]);
    }, 30_000);

    test("a gate nested in the gate under a lease runs under the same mark; a gate beside it under that lease waits, and other work under it runs", async () => {
      const unit = JSON.parse(heijunka(["lease", "acquire", "--kind", "heavy", "--host", "laptop", "--json"], { HEIJUNKA_MEASURE_FILE: idle }).stdout) as { ref: string };
      const begun = join(here.home.dir, "outer.begun");
      const inner = `"${process.execPath}" "${MAIN}" run -- sh -c 'echo inner $HEIJUNKA_GATE # bun run test:integration'`;
      const outer = started(["run", "--lease", unit.ref, "--dir", here.repo, "--", "sh", "-c", `${inner}; touch ${begun}; sleep 3 # bun run static-checks`], { HEIJUNKA_MEASURE_FILE: idle });
      for (let i = 0; i < 200 && !existsSync(begun); i++) await Bun.sleep(25);
      const beside = heijunka(["run", "--lease", unit.ref, "--dir", here.repo, "--", "bun", "run", "test:parity"], { HEIJUNKA_MEASURE_FILE: idle });
      expect([beside.code, beside.stdout]).toEqual([75, ""]);
      expect(beside.stderr).toContain("a full gate runs here (one full gate per host at a time)");
      const other = heijunka(["run", "--lease", unit.ref, "--dir", here.repo, "--", "echo", "built"], { HEIJUNKA_MEASURE_FILE: idle });
      expect([other.code, other.stdout]).toEqual([0, "built\n"]);
      expect(await outer.exited).toBe(0);
      expect(await new Response(outer.stdout).text()).toBe(`inner ${unit.ref}\n`);
      expect(hereLeases().map((l) => [`${l.id}@laptop`, l.gate, l.gate_until])).toEqual([[unit.ref, 0, null]]);
    }, 30_000);

    test("a gate nested two levels under the gate under a lease runs under the same mark, past the nested-run lock the level between holds", async () => {
      const unit = JSON.parse(heijunka(["lease", "acquire", "--kind", "heavy", "--host", "laptop", "--json"], { HEIJUNKA_MEASURE_FILE: idle }).stdout) as { ref: string };
      // build-box does not answer, so a fresh lease for the inner gate has nowhere to go.
      const run = `FAKE_SSH_EXIT=255 "${process.execPath}" "${MAIN}" run`;
      const level2 = `${run} -- sh -c "echo level2 \\$HEIJUNKA_LEASE # bun run test:parity"`;
      const level1 = `${run} -- sh -c '${level2} # bun run test:integration'`;
      const r = heijunka(["run", "--lease", unit.ref, "--dir", here.repo, "--", "sh", "-c", `${level1} # bun run static-checks`], { HEIJUNKA_MEASURE_FILE: idle });
      expect([r.code, r.stdout]).toEqual([0, `level2 ${unit.ref}\n`]);
      expect(r.stderr).not.toContain("takes a lease of its own");
      expect(hereLeases().map((l) => [`${l.id}@laptop`, l.gate, l.gate_until])).toEqual([[unit.ref, 0, null]]);
    }, 30_000);

    test("a caller that sets HEIJUNKA_GATE itself still waits for the host's gate: its gate under a lease exits 75 while another gate runs there", async () => {
      const [a, b] = [unitLease(), unitLease()];
      const log = join(here.home.dir, "gates.log");
      const first = started(["run", "--lease", a.ref, "--dir", here.repo, "--", ...gateCommand(log, "a", 3)]);
      await lineIn(log);
      for (const holder of [String(first.pid), String(process.pid), "abc"]) {
        const forged = heijunka(["run", "--lease", b.ref, "--dir", here.repo, "--", ...gateCommand(log, "b", 0)], { HEIJUNKA_GATE: b.ref, HEIJUNKA_GATE_HOLDER: holder });
        expect([forged.code, forged.stdout]).toEqual([75, ""]);
        expect(forged.stderr).toContain("a full gate runs here (one full gate per host at a time)");
      }
      expect(await first.exited).toBe(0);
      expect(readFileSync(log, "utf8")).toBe("a start\na end\n");
    }, 30_000);

    test("a caller that names an ancestor of its own as the gate's hold, under the lease that holds the mark, still waits: --lease and HEIJUNKA_LEASE both exit 75", async () => {
      const a = unitLease();
      const log = join(here.home.dir, "gates.log");
      const first = started(["run", "--lease", a.ref, "--dir", here.repo, "--", ...gateCommand(log, "a", 3)]);
      await lineIn(log);
      // This test's process is an ancestor of each forged run, but not the hold the lease names.
      const forge = { HEIJUNKA_GATE: a.ref, HEIJUNKA_GATE_HOLDER: String(process.pid) };
      for (const [args, extra] of [
        [["--lease", a.ref], forge],
        [[], { ...forge, HEIJUNKA_LEASE: a.ref }],
      ] as const) {
        const forged = heijunka(["run", ...args, "--dir", here.repo, "--", ...gateCommand(log, "b", 0)], extra);
        expect([forged.code, forged.stdout]).toEqual([75, ""]);
        expect(forged.stderr).toContain("a full gate runs here (one full gate per host at a time)");
      }
      expect(farLeases().map((l) => [l.gate, l.gate_pid === null ? null : "hold", l.gate_started === null ? null : "started"])).toEqual([[1, "hold", "started"]]);
      expect(await first.exited).toBe(0);
      expect(readFileSync(log, "utf8")).toBe("a start\na end\n");
      expect(farLeases().map((l) => [l.gate, l.gate_until, l.gate_pid, l.gate_started])).toEqual([[0, null, null, null]]);
    }, 30_000);

    test("two gates nested side by side in one gate: one runs, the other exits 75 and runs nothing; with --wait, the second runs after the first", async () => {
      const unit = JSON.parse(heijunka(["lease", "acquire", "--kind", "heavy", "--host", "laptop", "--json"], { HEIJUNKA_MEASURE_FILE: idle }).stdout) as { ref: string };
      const log = join(here.home.dir, "gates.log");
      const inner = (tag: string, wait: string) =>
        `HEIJUNKA_WAIT_STEP_MS=100 "${process.execPath}" "${MAIN}" run ${wait} -- sh -c \"echo ${tag} start >> ${log}; sleep 1; echo ${tag} end >> ${log} # bun run test:integration\"; echo ${tag} \$? >> ${log}.codes`;
      const outer = (wait: string) => ["sh", "-c", `(${inner("x", wait)}) & sleep 0.5; (${inner("y", wait)}) & wait # bun run static-checks`];
      const r = heijunka(["run", "--lease", unit.ref, "--dir", here.repo, "--", ...outer("")], { HEIJUNKA_MEASURE_FILE: idle });
      expect(r.code).toBe(0);
      expect(readFileSync(log, "utf8")).toBe("x start\nx end\n");
      expect(readFileSync(`${log}.codes`, "utf8").split("\n").filter(Boolean).toSorted()).toEqual(["x 0", "y 75"]);
      expect(r.stderr).toContain(`heijunka: no room for a full gate nested in the gate under lease ${unit.ref}: another nested gate runs there (one at a time). Nothing ran; give --wait to wait for it.`);
      rmSync(log);
      rmSync(`${log}.codes`);
      const waited = heijunka(["run", "--lease", unit.ref, "--dir", here.repo, "--", ...outer("--wait=1m")], { HEIJUNKA_MEASURE_FILE: idle });
      expect(waited.code).toBe(0);
      expect(readFileSync(log, "utf8")).toBe("x start\nx end\ny start\ny end\n");
      expect(readFileSync(`${log}.codes`, "utf8").split("\n").filter(Boolean).toSorted()).toEqual(["x 0", "y 0"]);
      expect(waited.stderr).not.toContain("takes a lease of its own");
      expect(hereLeases().map((l) => [`${l.id}@laptop`, l.gate, l.gate_until])).toEqual([[unit.ref, 0, null]]);
    }, 30_000);

    test("a hold that loses its gate mark says so, and the gate runs on", async () => {
      const a = unitLease();
      const log = join(here.home.dir, "gates.log");
      const first = started(["run", "--lease", a.ref, "--dir", here.repo, "--", ...gateCommand(log, "a", 2)], { HEIJUNKA_HOLD_BEAT_MS: "100" });
      await lineIn(log);
      // Another gate under the lease took the mark after this hold's lapsed.
      openDb(join(far.dir, "state", "hub.db")).query("UPDATE leases SET gate_until = gate_until + 1").run();
      expect(await first.exited).toBe(0);
      const said = (await new Response(first.stderr).text()).split("\n").filter((l) => l.includes("lost its gate mark"));
      expect(said).toEqual([`heijunka: lease ${a.lease.id} lost its gate mark (it lapsed, or the lease ended); the gate runs on, but this host no longer counts it, so another gate can start here.`]);
      expect(readFileSync(log, "utf8")).toBe("a start\na end\n");
    }, 30_000);

    test("--lease with a gate lease's ref runs no second gate beside the gate lease's own command: it exits 75, and with --wait it waits for that command and exits 69 when the lease ends with it; a gate nested in that command by --lease runs in it, one at a time", async () => {
      const leaseFile = join(here.home.dir, "gate.lease");
      const log = join(here.home.dir, "gates.log");
      const run = `HEIJUNKA_WAIT_STEP_MS=100 "${process.execPath}" "${MAIN}" run --lease "$HEIJUNKA_LEASE"`;
      const inner = (tag: string) => `${run} -- sh -c "echo ${tag} start >> ${log}; sleep 1; echo ${tag} end >> ${log} # bun run test:integration"; echo ${tag} $? >> ${log}.codes`;
      const own = `echo $HEIJUNKA_LEASE > ${leaseFile}; echo g1 start >> ${log}; sleep 2; (${inner("x")}) & sleep 0.5; (${inner("y")}) & wait; echo g1 end >> ${log}`;
      const first = started(["run", "--kind", "heavy", "--gate", "--label", "gate 1", "--dir", here.repo, "--", "sh", "-c", own]);
      const ref = await lineIn(leaseFile);
      const beside = heijunka(["run", "--lease", ref, "--dir", here.repo, "--", ...gateCommand(log, "g2", 0)]);
      expect([beside.code, beside.stdout]).toEqual([75, ""]);
      expect(beside.stderr).toContain(`heijunka: no room for a full gate under lease ${ref.split("@")[0]}: a full gate runs here (one full gate per host at a time). Nothing ran; give --wait to wait for it.\n`);
      const waited = heijunka(["run", "--lease", ref, "--wait=1m", "--dir", here.repo, "--", ...gateCommand(log, "g3", 0)], { HEIJUNKA_WAIT_STEP_MS: "200" });
      expect(await first.exited).toBe(0);
      // g3 waited for g1's command (its nested gates included), and its lease ended with it.
      expect(waited.code).toBe(69);
      expect(readFileSync(log, "utf8")).toBe("g1 start\nx start\nx end\ng1 end\n");
      expect(readFileSync(`${log}.codes`, "utf8").split("\n").filter(Boolean).toSorted()).toEqual(["x 0", "y 75"]);
    }, 30_000);

    test("--lease with a landing's ref runs no second gate beside a gate that runs under the landing; once that gate ends, the next one goes", async () => {
      const leaseFile = join(here.home.dir, "landing.lease");
      const log = join(here.home.dir, "gates.log");
      const landing = started(["run", "--kind", "heavy", "--landing", "--host", "build-box", "--label", "train", "--dir", here.repo, "--", "sh", "-c", `echo $HEIJUNKA_LEASE > ${leaseFile}; exec sleep 30`]);
      const ref = await lineIn(leaseFile);
      // A merge train's gate: it runs under the landing from outside the landing's hold (HEIJUNKA_LEASE).
      const train = started(["run", "--dir", here.repo, "--", ...gateCommand(log, "g1", 3)], { HEIJUNKA_LEASE: ref });
      await lineIn(log);
      const beside = heijunka(["run", "--lease", ref, "--dir", here.repo, "--", ...gateCommand(log, "g2", 0)]);
      expect([beside.code, beside.stdout]).toEqual([75, ""]);
      expect(beside.stderr).toContain("a full gate runs here (one full gate per host at a time)");
      expect(await train.exited).toBe(0);
      const next = heijunka(["run", "--lease", ref, "--dir", here.repo, "--", ...gateCommand(log, "g3", 0)]);
      expect(next.code).toBe(0);
      expect(readFileSync(log, "utf8")).toBe("g1 start\ng1 end\ng3 start\ng3 end\n");
      landing.kill("SIGTERM");
      expect(await landing.exited).toBe(143);
    }, 30_000);

    test("an older heijunka there ignores --gate when it holds: this side stops the run at once with 69, and the lease stays", () => {
      const unit = unitLease();
      writeFileSync(
        join(far.dir, "user", ".local", "bin", "heijunka"),
        `#!/bin/sh\nfor a in "$@"; do shift; case "$a" in --gate|--wait=*) ;; *) set -- "$@" "$a" ;; esac; done\nexec "${process.execPath}" "${MAIN}" "$@"\n`,
      );
      const r = heijunka(["run", "--lease", unit.ref, "--dir", here.repo, "--", "sh", "-c", "sleep 2; echo ran # bun run static-checks"]);
      expect([r.code, r.stdout]).toEqual([69, ""]);
      expect(r.stderr).toContain(`heijunka: the heijunka on build-box cannot mark lease ${unit.ref} a full gate (--gate), so it would run the gate beside others; the run stopped. Update heijunka there.\n`);
      expect(farLeases().map((l) => `${l.id}@build-box`)).toEqual([unit.ref]);
    }, 30_000);
  });

  test("a landing is heavy work on one named host", () => {
    expect(heijunka(["lease", "acquire", "--kind", "heavy", "--landing"])).toEqual({ code: 1, stdout: "", stderr: "heijunka: A landing waits for room on one host: give --host <name> with --landing.\n" });
    expect(heijunka(["run", "--kind", "agent", "--landing", "--host", "build-box", "--", "true"])).toEqual({ code: 1, stdout: "", stderr: "heijunka: A landing is heavy work: give --kind heavy with --landing.\n" });
    // The host side refuses it too: a sim landing would pass the simulator limit and hold heavy work back.
    expect(heijunka(["lease", "claim", "--kind", "sim", "--landing", "--name", "laptop", "--holder", "t", "--json"])).toEqual({ code: 1, stdout: "", stderr: "heijunka: A landing is heavy work: give --kind heavy with --landing.\n" });
    expect([farLeases(), hereLeases()]).toEqual([[], []]);
  });

  test("an older heijunka there claims a landing as ordinary heavy work: this side releases that lease (once more when the first release fails), and the host counts as down for the landing", () => {
    // The older heijunka takes --landing as a flag it does not know, its lease has no landing field
    // (24a5951 has no such column), and its first release fails.
    const failed = join(far.dir, "release-failed");
    writeFileSync(
      join(far.dir, "user", ".local", "bin", "heijunka"),
      `#!/bin/sh\nif [ "$1 $2" = "lease release" ] && [ ! -e "${failed}" ]; then touch "${failed}"; echo 'database is locked' >&2; exit 1; fi\nfor a in "$@"; do shift; [ "$a" = --landing ] || set -- "$@" "$a"; done\nif [ "$1 $2" = "lease claim" ]; then "${process.execPath}" "${MAIN}" "$@" | sed 's/,"landing":[01]//'; exit 0; fi\nexec "${process.execPath}" "${MAIN}" "$@"\n`,
    );
    const r = heijunka(["run", "--kind", "heavy", "--landing", "--host", "build-box", "--label", "train 1", "--dir", here.repo, "--", "echo", "ran"]);
    expect([r.code, r.stdout]).toEqual([75, ""]);
    expect(r.stderr.split("\n").slice(0, 2)).toEqual(['heijunka: no host can admit heavy work "train 1".', "build-box: its heijunka has no landing priority (--landing); update it"]);
    expect(farLeases()).toEqual([]);
  });

  test("a lease on the other machine lives in its hub; ls shows it; release removes it", () => {
    const got = heijunka(["lease", "acquire", "--kind", "heavy", "--label", "gate", "--json"]);
    expect(got.code).toBe(0);
    const acquired = JSON.parse(got.stdout) as { ref: string; lease: LeaseRow; headroom: number };
    // laptop is at 1.25 per core; build-box at (2 + 5) / 24 keeps 0.7083 of its headroom.
    expect(acquired).toMatchObject({ lease: { kind: "heavy", host: "build-box", label: "gate" } });
    expect(acquired.headroom.toFixed(4)).toBe("0.7083");
    expect(acquired.ref).toBe(`${acquired.lease.id}@build-box`);
    expect(farLeases().map((l) => l.id)).toEqual([acquired.lease.id]);

    const ls = heijunka(["lease", "ls", "--json"]);
    expect((JSON.parse(ls.stdout) as { leases: { ref: string }[] }).leases.map((l) => l.ref)).toEqual([acquired.ref]);

    expect(heijunka(["lease", "release", acquired.ref]).stdout).toBe(`released ${acquired.ref}\n`);
    expect(farLeases()).toEqual([]);
    expect(heijunka(["lease", "release", acquired.ref]).stdout).toBe(`lease ${acquired.ref} is already gone\n`);
  });

  test("no room anywhere: exit 75, the bottleneck in the error, one notice, and the refusal in heijunka hosts", () => {
    const full = heijunka(["lease", "acquire", "--kind", "heavy", "--label", "gate"], { FAKE_SSH_EXIT: "255" });
    expect(full.code).toBe(75);
    expect(full.stderr).toBe(
      [
        'heijunka: no host can admit heavy work "gate".',
        "laptop: load 1.25 per core, 1.56 with this work (limit 1.00)",
        "build-box: unreachable (ssh exit 255)",
        "Heijunka told orchestrator@app. Try again later, or add --wait.",
        "",
      ].join("\n"),
    );
    const db = openDb(join(here.home.dir, "state", "hub.db"));
    const [notice] = messagesTo(db, "orchestrator@app");
    expect(notice!.body.split("\n").slice(0, 4)).toEqual([
      "Placement refused: no host can admit heavy work.",
      "Asked by: user. Label: gate. The call failed with exit 75.",
      "laptop: load 1.25 per core, 1.56 with this work (limit 1.00).",
      "  Top processes: node (vitest) 900% CPU 4.0 GB.",
    ]);
    const second = heijunka(["lease", "acquire", "--kind", "heavy"], { FAKE_SSH_EXIT: "255" });
    expect(second.stderr.split("\n").at(-2)).toBe("orchestrator@app got this notice 0 min ago; repeats wait 10 minutes. Try again later, or add --wait.");
    expect(messagesTo(db, "orchestrator@app")).toHaveLength(1);

    const hosts = heijunka(["hosts"], { FAKE_SSH_EXIT: "255" });
    expect(hosts.code).toBe(0);
    const lines = hosts.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe("host       reach                             load/core       mem avail   pressure  swap  leases h/s/a  sims  queued  admits");
    expect(lines[1]).toBe("laptop     ok                                1.25 (20.0/16)  128/128 GB  normal    0 GB  0/0/0         0     -       none: load");
    expect(lines[2]).toBe("build-box  down: unreachable (ssh exit 255)                                                                          none");
    expect(lines[3]).toBe("laptop takes no heavy work: load 1.25 per core, 1.56 with this work (limit 1.00).");
    expect(lines[5]).toBe("refusals in the last hour (2):");
    expect(lines[6]).toMatch(/^ {2}\d\d:\d\d {2}heavy for user: laptop load; build-box down$/);
    expect(lines[7]).toMatch(/^ {2}\d\d:\d\d {2}heavy for user "gate": laptop load; build-box down$/);
  });

  test("send --task places the task by default: it opens on the host with headroom; failing it frees the lease", () => {
    const sent = heijunka(["send", "backend", "--task", "--done-when", "a.txt says two.", "--evidence", "diff", "--no-route", "--no-wake", "Change a.txt to say two."]);
    expect(sent.stderr).toBe("");
    expect(sent.code).toBe(0);
    expect(sent.stdout).toMatch(/^on build-box \(lease [0-9A-Z]{26}@build-box\): task [0-9A-Z]{26} for backend@app \(worktree, heijunka\/[0-9a-z]{8} in /);
    const [held] = farLeases();
    const taskId = /task ([0-9A-Z]{26})/.exec(sent.stdout)![1]!;
    expect(held).toMatchObject({ kind: "heavy", host: "build-box", task_id: taskId, label: "task: Change a.txt to say two." });

    const farHeijunka = (args: string[]) =>
      Bun.spawnSync([process.execPath, MAIN, ...args], { cwd: here.repo, env: cleanEnv({ HEIJUNKA_HOME: far.dir, HEIJUNKA_MEASURE_FILE: idle }), stdout: "pipe", stderr: "pipe" });
    expect(farHeijunka(["task", "fail", taskId, "--reason", "test"]).exitCode).toBe(0);
    expect(farLeases()).toEqual([]);

    // A pinned host is an option: laptop has no headroom, so the pinned send fails with 75.
    const pinned = heijunka(["send", "backend", "--task", "--host", "laptop", "--done-when", "x.", "--evidence", "diff", "--no-route", "--no-wake", "Change a.txt."]);
    expect(pinned.code).toBe(75);
    expect(pinned.stderr.split("\n")[1]).toBe("laptop: load 1.25 per core, 1.56 with this work (limit 1.00)");
  });

  test("run admits one command, streams its output, returns its exit code and releases; --lease pins the host", () => {
    const r = heijunka(["run", "--dir", here.repo, "--", "sh", "-c", "pwd; echo out; exit 3"]);
    expect(r.code).toBe(3);
    expect(r.stdout).toBe(`${here.repo}\nout\n`);
    expect(r.stderr).toMatch(/^heijunka: lease [0-9A-Z]{26}@build-box on build-box: heavy, 71% headroom left, expires \d\d:\d\d\n$/);
    expect(farLeases()).toEqual([]);

    // A gate under a unit's lease uses that lease's room: no second lease, and the unit's lease stays.
    const unit = JSON.parse(heijunka(["lease", "acquire", "--kind", "heavy", "--json"]).stdout) as { ref: string; lease: LeaseRow };
    const gate = heijunka(["run", "--lease", unit.ref, "--dir", here.repo, "--", "sh", "-c", "echo gate; exit 4"]);
    expect(gate).toEqual({ code: 4, stdout: "gate\n", stderr: `heijunka: running under lease ${unit.ref} on build-box\n` });
    expect(farLeases()).toEqual([{ ...unit.lease, expires_at: farLeases()[0]!.expires_at }]);
    expect(farLeases()[0]!.expires_at).toBeGreaterThanOrEqual(unit.lease.expires_at);
  });

  test("the command sees its lease as HEIJUNKA_LEASE, so a work-queue ticket can name it, here and on another machine", () => {
    const runs: Record<string, string>[] = [{}, { HEIJUNKA_MEASURE_FILE: measureFile(here.home.dir, "roomy", { cores: 64, load1: 0, memGib: 256 }) }];
    const seen = runs.map((extra) => {
      const r = heijunka(["run", "--dir", here.repo, "--", "sh", "-c", "echo $HEIJUNKA_LEASE"], extra);
      return [r.stdout, `${/^heijunka: lease (\S+) on /.exec(r.stderr)?.[1]}\n`, r.stdout.trim().split("@")[1]];
    });
    expect(seen.map(([sees, ref]) => sees === ref)).toEqual([true, true]);
    expect(seen.map(([, , on]) => on)).toEqual(["build-box", "laptop"]);
  });

  test("run on another machine: when this side is killed or stopped, the command there ends within 5 s, then the lease", async () => {
    for (const signal of ["SIGKILL", "SIGTERM", "SIGHUP"] as const) {
      const file = join(far.dir, `${signal}.pid`);
      const proc = started(["run", "--host", "build-box", "--dir", here.repo, "--", "sh", "-c", `echo $$ > ${file}; exec sleep 30`]);
      const pid = await pidIn(file);
      expect(farLeases()).toHaveLength(1);
      proc.kill(signal);
      expect(await leaseEndsAfter(pid, farLeases, 5000)).toBeLessThan(5000);
      expect(await proc.exited).toBe(signal === "SIGKILL" ? 137 : signal === "SIGTERM" ? 143 : 129);
    }
  });

  test("run here: when run is killed (even by SIGKILL) or stopped, the command and its group end, then the lease", async () => {
    for (const signal of ["SIGKILL", "SIGHUP"] as const) {
      const file = join(here.home.dir, `${signal}.pid`);
      const proc = started(["run", "--host", "laptop", "--dir", here.repo, "--", "sh", "-c", `sleep 30 & echo $! > ${file}; wait`], { HEIJUNKA_MEASURE_FILE: idle });
      const pid = await pidIn(file);
      expect(hereLeases()).toHaveLength(1);
      proc.kill(signal);
      expect(await leaseEndsAfter(pid, hereLeases, 5000)).toBeLessThan(5000);
      expect(await proc.exited).toBe(signal === "SIGKILL" ? 137 : 129);
    }
  });

  test("a shared ssh master at its session limit: probe, claim, hold and release retry once on a connection of their own", () => {
    const log = join(here.home.dir, "ssh.log");
    const full = { FAKE_SSH_MUX_FULL: "1", FAKE_SSH_LOG: log };
    const r = heijunka(["run", "--host", "build-box", "--dir", here.repo, "--", "echo", "ran"], full);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("ran\n");
    expect(r.stderr.split("\n").slice(1)).toEqual([
      "mux_client_request_session: session request failed: Session open refused by peer",
      "heijunka: the shared ssh connection refused a session; retrying on a connection of its own.",
      "",
    ]);
    expect(farLeases()).toEqual([]);
    // probe, claim and hold: each refused once on the shared master, then run on its own connection.
    expect(readFileSync(log, "utf8")).toBe("mux\nown\nmux\nown\nmux\nown\n");

    const got = JSON.parse(heijunka(["lease", "acquire", "--host", "build-box", "--kind", "agent", "--json"], full).stdout) as { ref: string };
    expect(heijunka(["lease", "release", got.ref], full)).toEqual({ code: 0, stdout: `released ${got.ref}\n`, stderr: "" });
    expect(farLeases()).toEqual([]);
  });

  test("every ssh call, git's push of a commit too, gives up after four missed keepalives 15 s apart (60 s), so a Mac that went to sleep ends the call", () => {
    const log = join(here.home.dir, "ssh-options.log");
    expect(heijunka(["hosts"], { FAKE_SSH_OPTS_LOG: log }).code).toBe(0);
    expect(heijunka(["run", "--host", "build-box", "--dir", here.repo, "--", "true"], { FAKE_SSH_OPTS_LOG: log }).code).toBe(0);
    Bun.spawnSync(["git", "clone", "-q", here.repo, join(far.dir, "user", "app")]);
    expect(heijunka(["run", "--host", "build-box", "--commit", "HEAD", "--dir", here.repo, "--", "true"], { FAKE_SSH_OPTS_LOG: log, HOME: here.home.dir }).code).toBe(0);
    const kinds = { probe: /'hosts' '--self'/, claim: /'lease' 'claim'/, hold: /'lease' 'hold'/, usage: /'run'$/, push: /^git-receive-pack / };
    const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => {
      const [options, command] = line.split(" :: ") as [string, string];
      return { kind: Object.entries(kinds).find(([, re]) => re.test(command))?.[0] ?? command, keepalive: options.includes("-o ServerAliveInterval=15 -o ServerAliveCountMax=4") };
    });
    expect([...new Set(calls.map((c) => c.kind))].sort()).toEqual(["claim", "hold", "probe", "push", "usage"]);
    expect(calls.filter((c) => !c.keepalive)).toEqual([]);
  }, 30_000);

  test("run of a missing command releases its lease and exits 127, here and on another machine", () => {
    const there = heijunka(["run", "--host", "build-box", "--dir", here.repo, "--", "no-such-command-rp"]);
    expect(there.code).toBe(127);
    expect(there.stderr.split("\n").at(-2)).toBe(`heijunka: cannot run no-such-command-rp in ${here.repo}: command not found`);
    expect(farLeases()).toEqual([]);

    const local = heijunka(["run", "--host", "laptop", "--dir", here.repo, "--", "no-such-command-rp"], { HEIJUNKA_MEASURE_FILE: idle });
    expect(local.code).toBe(127);
    expect(local.stderr.split("\n").at(-2)).toBe(`heijunka: cannot run no-such-command-rp in ${here.repo}: command not found`);
    expect(hereLeases()).toEqual([]);
  });

  test("a holder that cannot start the command exits 69: its lease is not live there, or the directory does not exist there", () => {
    expect(heijunka(["lease", "hold", "01NOSUCHLEASE0000000000000", "--", "true"])).toEqual({
      code: 69,
      stdout: "",
      stderr: "heijunka: lease 01NOSUCHLEASE0000000000000 is not live on this machine (unknown, expired or released). Nothing ran.\n",
    });
    // The repository is under this side's home, so the far side looks under its own home, where it is missing.
    const r = heijunka(["run", "--host", "build-box", "--dir", here.repo, "--", "touch", "ran"], { HOME: here.home.dir });
    expect(r.code).toBe(69);
    expect(r.stderr.split("\n").at(-2)).toBe(`heijunka: cannot run touch: ${join(far.dir, "user", "app")} does not exist on this machine.`);
    expect(farLeases()).toEqual([]);
  });

  test("run against an older heijunka there (no lease hold): exit 69, and this side releases the lease, once more when the first release fails", () => {
    const bin = join(far.dir, "user", ".local", "bin", "heijunka");
    const failed = join(far.dir, "release-failed");
    writeFileSync(
      bin,
      `#!/bin/sh\ncase "$1 $2" in\n  "lease hold") echo 'usage: heijunka lease ...' >&2; exit 2;;\n  "lease release") if [ ! -e "${failed}" ]; then touch "${failed}"; echo 'database is locked' >&2; exit 1; fi;;\nesac\nexec "${process.execPath}" "${MAIN}" "$@"\n`,
    );
    const r = heijunka(["run", "--host", "build-box", "--dir", here.repo, "--", "echo", "ran"]);
    expect(r.code).toBe(69);
    expect(r.stdout).toBe("");
    const ref = /lease (\S+) on build-box/.exec(r.stderr)![1]!;
    expect(r.stderr.split("\n").slice(1)).toEqual(["usage: heijunka lease ...", `heijunka: could not release ${ref}: database is locked; trying once more.`, ""]);
    expect(farLeases()).toEqual([]);
  });

  test("a run that needs a capability goes to the host whose check passes there; a host whose heijunka has no checks is down for it", () => {
    appendFileSync(join(here.home.dir, "config", "policy.yaml"), `capabilities:\n  checks:\n    docker: test "$HEIJUNKA_HOST_LABEL" = build-box\n  rules:\n    - { when: compose-up, needs: [docker] }\n`);
    const idleHere = { HEIJUNKA_MEASURE_FILE: idle };
    expect(heijunka(["run", "--", "echo", "ran"], idleHere).stderr).toMatch(/on laptop:/);
    expect(heijunka(["run", "--needs", "docker", "--", "echo", "ran"], idleHere)).toMatchObject({ code: 0, stdout: "ran\n", stderr: expect.stringMatching(/on build-box:/) });
    // A rule's word in the command needs it too.
    expect(heijunka(["run", "--", "sh", "-c", "echo compose-up"], idleHere).stderr).toMatch(/on build-box:/);
    expect(heijunka(["run", "--needs", "gpu", "--", "true"], idleHere)).toEqual({ code: 2, stdout: "", stderr: "heijunka: --needs names no capability check: gpu. The policy's capabilities.checks: docker.\n" });
    // An older heijunka there takes --checks as an unknown flag and probes without them.
    writeFileSync(join(far.dir, "user", ".local", "bin", "heijunka"), `#!/bin/sh\ncase "$4" in --checks) exec "${process.execPath}" "${MAIN}" hosts --self --json;; esac\nexec "${process.execPath}" "${MAIN}" "$@"\n`);
    const r = heijunka(["run", "--needs", "docker", "--", "echo", "ran"], idleHere);
    expect(r.code).toBe(75);
    expect(r.stderr.split("\n").slice(0, 3)).toEqual([
      'heijunka: no host can admit heavy work "echo ran".',
      "laptop: lacks docker: the capability check failed there",
      "build-box: its heijunka cannot check capabilities (--checks); update heijunka there",
    ]);
    expect(heijunka(["run", "--", "echo", "ran"], idleHere).code).toBe(0);
    expect(farLeases()).toEqual([]);
  }, 30_000);

  describe("run --commit", () => {
    // Ephemeral run-trees tests explicitly disable warm pooling (warm pool itself is tested in universal-fleet.test.ts).
    const heijunka = (args: string[], extra: Record<string, string> = {}) => {
      const r = Bun.spawnSync([process.execPath, MAIN, ...args], { cwd: here.repo, env: envFor({ HEIJUNKA_WARM_POOL: "0", ...extra }), stdout: "pipe", stderr: "pipe" });
      return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    };
    const started = (args: string[], extra: Record<string, string> = {}) =>
      Bun.spawn([process.execPath, MAIN, ...args], { cwd: here.repo, env: envFor({ HEIJUNKA_WARM_POOL: "0", ...extra }), stdout: "pipe", stderr: "pipe" });
    const sh = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();
    /** The far machine's clone of the repo: the same path under its home (HOME is here.home.dir on this side). */
    const farRepo = () => join(far.dir, "user", "app");
    /** Where the far hub makes its run trees. */
    const farTrees = () => realpathSync(join(far.dir, "state", "run-trees"));
    const report = "pwd; git rev-parse HEAD; cat a.txt b.txt; git status --porcelain | wc -l | tr -d ' '; echo lease=$HEIJUNKA_LEASE";
    let second: string;

    beforeEach(() => {
      Bun.spawnSync(["git", "clone", "-q", here.repo, farRepo()]);
      writeFileSync(join(here.repo, "b.txt"), "two\n");
      sh(here.repo, "add", "b.txt");
      sh(here.repo, "commit", "-qm", "second");
      second = sh(here.repo, "rev-parse", "HEAD");
      // An uncommitted edit: a run of the commit never sees it.
      writeFileSync(join(here.repo, "a.txt"), "edited\n");
    });

    const worktrees = (repo: string) => sh(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree "));

    test("on another machine: the commit travels to its clone and runs in a clean tree; the tree and the ref go after", () => {
      expect(sh(farRepo(), "cat-file", "-t", second)).toBe("");
      const r = heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "sh", "-c", report], { HOME: here.home.dir });
      expect(r.code).toBe(0);
      const lease = /lease ([0-9A-Z]{26}@build-box) on build-box/.exec(r.stderr)![1]!;
      const [tree, ...rest] = r.stdout.split("\n");
      expect(tree).toMatch(new RegExp(`^${farTrees()}/heijunka-run-${lease.split("@")[0]}-[0-9a-f]{8}$`));
      expect(rest.join("\n")).toBe(`${second}\none\ntwo\n0\nlease=${lease}\n`);
      expect(worktrees(farRepo())).toEqual([`worktree ${realpathSync(farRepo())}`]);
      expect(sh(farRepo(), "for-each-ref", "refs/heijunka")).toBe("");
      expect(existsSync(tree!)).toBe(false);
      expect(farLeases()).toEqual([]);
      expect(readFileSync(join(here.repo, "a.txt"), "utf8")).toBe("edited\n");
    }, 30_000);

    test("a worktree that exists only here (a temp dir, or .claude/worktrees) runs on the other machine from its repository's clone", () => {
      const scratch = join(realpathSync(tmpdir()), `heijunka-scratch-${process.pid}-${Date.now()}`);
      const nested = join(here.repo, ".claude", "worktrees", "agent-x");
      try {
        for (const [i, wt] of [scratch, nested].entries()) {
          sh(here.repo, "worktree", "add", "-q", "-b", `wt${i}`, wt, "HEAD");
          writeFileSync(join(wt, "c.txt"), `wt${i}\n`);
          sh(wt, "add", "c.txt");
          sh(wt, "commit", "-qm", `wt${i}`);
          const sha = sh(wt, "rev-parse", "HEAD");
          const r = heijunka(["run", "--commit", "HEAD", "--dir", wt, "--", "sh", "-c", "git rev-parse HEAD; cat c.txt"], { HOME: here.home.dir });
          expect(r.code).toBe(0);
          expect(r.stderr).toMatch(/lease [0-9A-Z]{26}@build-box on build-box/);
          expect(r.stdout).toBe(`${sha}\nwt${i}\n`);
        }
        expect(existsSync(join(farRepo(), ".claude"))).toBe(false);
        expect(worktrees(farRepo())).toHaveLength(1);
        expect(sh(farRepo(), "for-each-ref", "refs/heijunka")).toBe("");
      } finally {
        sh(here.repo, "worktree", "remove", "--force", scratch);
      }
    }, 30_000);

    test("here: the run makes its clean tree from this repository and removes it; a failing command keeps its exit code", () => {
      const r = heijunka(["run", "--host", "laptop", "--commit", second, "--dir", here.repo, "--", "sh", "-c", `${report}; exit 5`], { HEIJUNKA_MEASURE_FILE: idle });
      expect(r.code).toBe(5);
      const lease = /lease ([0-9A-Z]{26}@laptop) on laptop/.exec(r.stderr)![1]!;
      expect(r.stdout.split("\n").slice(1).join("\n")).toBe(`${second}\none\ntwo\n0\nlease=${lease}\n`);
      expect(worktrees(here.repo)).toHaveLength(1);
      expect(hereLeases()).toEqual([]);
      expect(sh(here.repo, "status", "--porcelain")).toBe("M a.txt");
    }, 30_000);

    test("two commit runs under one lease at once each get their own tree; neither removes the other's", async () => {
      const unit = JSON.parse(heijunka(["lease", "acquire", "--host", "laptop", "--kind", "heavy", "--json"], { HEIJUNKA_MEASURE_FILE: idle }).stdout) as { ref: string };
      const slow = started(["run", "--lease", unit.ref, "--commit", second, "--dir", here.repo, "--", "sh", "-c", "pwd; sleep 2; cat b.txt"]);
      await Bun.sleep(700);
      const quick = heijunka(["run", "--lease", unit.ref, "--commit", second, "--dir", here.repo, "--", "sh", "-c", "pwd; cat b.txt"]);
      expect(quick.code).toBe(0);
      expect(await slow.exited).toBe(0);
      const slowOut = await new Response(slow.stdout).text();
      expect(slowOut.split("\n")[1]).toBe("two");
      expect(quick.stdout.split("\n")[1]).toBe("two");
      expect(slowOut.split("\n")[0]).not.toBe(quick.stdout.split("\n")[0]);
      expect(worktrees(here.repo)).toHaveLength(1);
    }, 30_000);

    describe("dependencies", () => {
      /** Commit a package.json whose `dep` is the local package in `dir`, with the bun.lock that bun writes for it. */
      const commitDeps = (dir: string, lock = true) => {
        mkdirSync(join(here.repo, dir), { recursive: true });
        writeFileSync(join(here.repo, dir, "package.json"), JSON.stringify({ name: "dep", version: "1.0.0" }));
        writeFileSync(join(here.repo, dir, "v.txt"), `${dir}\n`);
        writeFileSync(join(here.repo, "package.json"), JSON.stringify({ name: "app", dependencies: { dep: `file:./${dir}` } }));
        if (lock) expect(Bun.spawnSync([process.execPath, "install"], { cwd: here.repo, stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0);
        sh(here.repo, "add", "package.json", "bun.lock", dir);
        sh(here.repo, "commit", "-qm", dir);
        return sh(here.repo, "rev-parse", "HEAD");
      };

      test("here: a clean tree with a bun.lock gets its commit's dependencies before the command; a commit that changes the lockfile gets the new ones", () => {
        const one = commitDeps("dep1");
        const two = commitDeps("dep2");
        for (const [sha, dir] of [[one, "dep1"], [two, "dep2"]] as const) {
          const r = heijunka(["run", "--host", "laptop", "--commit", sha, "--dir", here.repo, "--", "sh", "-c", "cat node_modules/dep/v.txt; exit 4"], { HEIJUNKA_MEASURE_FILE: idle });
          expect([r.code, r.stdout]).toEqual([4, `${dir}\n`]);
          expect(r.stderr).toMatch(/^heijunka: installed the dependencies of bun\.lock \(bun install --frozen-lockfile, [\d.]+ s\)$/m);
        }
        expect(worktrees(here.repo)).toHaveLength(1);
        expect(hereLeases()).toEqual([]);
      }, 30_000);

      test("on another machine: the clean tree there gets the dependencies, and the install prints nothing on the command's stdout", () => {
        const sha = commitDeps("dep1");
        const r = heijunka(["run", "--commit", sha, "--dir", here.repo, "--", "cat", "node_modules/dep/v.txt"], { HOME: here.home.dir });
        expect([r.code, r.stdout]).toEqual([0, "dep1\n"]);
        expect(r.stderr).toMatch(/lease [0-9A-Z]{26}@build-box on build-box/);
        expect([worktrees(farRepo()), farRefs(), farLeases()]).toEqual([[`worktree ${realpathSync(farRepo())}`], "", []]);
      }, 30_000);

      test("a lockfile that does not match its package.json fails the run with bun's exit code, and the command never runs", () => {
        commitDeps("dep1");
        const sha = commitDeps("dep2", false);
        const marker = join(here.home.dir, "ran");
        const r = heijunka(["run", "--host", "laptop", "--commit", sha, "--dir", here.repo, "--", "touch", marker], { HEIJUNKA_MEASURE_FILE: idle });
        expect([r.code, r.stdout, existsSync(marker)]).toEqual([1, "", false]);
        expect(r.stderr).toContain("lockfile had changes, but lockfile is frozen");
        expect(r.stderr).toMatch(/^heijunka: bun install --frozen-lockfile failed in the clean tree \(exit 1\); touch did not run\.$/m);
        expect([worktrees(here.repo).length, hereLeases()]).toEqual([1, []]);
      }, 30_000);

      test("a stop during the install ends the install; the command never runs, and the tree and the lease go", async () => {
        const sha = commitDeps("dep1");
        // A bun that hangs in its install, so the stop lands in the middle of it.
        const bin = join(here.home.dir, "slow-bin");
        const pidFile = join(here.home.dir, "install.pid");
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, "bun"), `#!/bin/sh\necho $$ > ${pidFile}\nexec sleep 30\n`);
        chmodSync(join(bin, "bun"), 0o755);
        const marker = join(here.home.dir, "ran");
        const p = started(["run", "--host", "laptop", "--commit", sha, "--dir", here.repo, "--", "touch", marker], { HEIJUNKA_MEASURE_FILE: idle, PATH: `${bin}:${process.env.PATH}` });
        const pid = await pidIn(pidFile);
        p.kill("SIGTERM");
        expect(await p.exited).toBe(143);
        expect(await until(() => !isPidAlive(pid) && hereLeases().length === 0 && worktrees(here.repo).length === 1)).toBe(true);
        expect(existsSync(marker)).toBe(false);
      }, 30_000);

      test("an install that exits and leaves a background process on its output does not hold the run", () => {
        const sha = commitDeps("dep1");
        // A bun whose install leaves a child that keeps the install's stdout open after it exits 0.
        const bin = join(here.home.dir, "bg-bin");
        const pidFile = join(here.home.dir, "bg.pid");
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, "bun"), `#!/bin/sh\nsleep 6 &\necho $! > ${pidFile}\nexit 0\n`);
        chmodSync(join(bin, "bun"), 0o755);
        const from = Date.now();
        const r = heijunka(["run", "--host", "laptop", "--commit", sha, "--dir", here.repo, "--", "echo", "ran"], { HEIJUNKA_MEASURE_FILE: idle, PATH: `${bin}:${process.env.PATH}` });
        expect([r.code, r.stdout]).toEqual([0, "ran\n"]);
        expect(Date.now() - from).toBeLessThan(5_000);
        // The holder ends what the install left in its group.
        expect(isPidAlive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
      }, 30_000);
    });

    test("a sent commit whose holder never starts loses its ref on the other machine", () => {
      const bin = join(far.dir, "user", ".local", "bin", "heijunka");
      writeFileSync(bin, `#!/bin/sh\ncase "$1 $2" in "lease hold") echo 'usage: heijunka lease ...' >&2; exit 2;; esac\nexec "${process.execPath}" "${MAIN}" "$@"\n`);
      const r = heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "echo", "ran"], { HOME: here.home.dir });
      expect(r.code).toBe(69);
      expect(sh(farRepo(), "cat-file", "-t", second)).toBe("commit");
      expect(sh(farRepo(), "for-each-ref", "refs/heijunka")).toBe("");
      expect(farLeases()).toEqual([]);
    }, 30_000);

    test("policy runs.snapshot: a heavy run with no --host, --commit or --lease runs a snapshot of the work tree, its edits and new files too, on the host with room; --host <name> keeps it in this tree", () => {
      appendFileSync(join(here.home.dir, "config", "policy.yaml"), "runs:\n  snapshot: true\n");
      writeFileSync(join(here.repo, "new.txt"), "new\n");
      const status = sh(here.repo, "status", "--porcelain");
      const r = heijunka(["run", "--dir", here.repo, "--", "sh", "-c", "pwd; cat a.txt new.txt; git rev-parse HEAD^"], { HOME: here.home.dir });
      expect(r.code).toBe(0);
      const snapshot = /^heijunka: snapshot ([0-9a-f]{12}) of (.*) \(2 changed files\)$/m.exec(r.stderr);
      expect(snapshot?.[2]).toBe(here.repo);
      expect(r.stderr).toMatch(/lease [0-9A-Z]{26}@build-box on build-box/);
      const [tree, ...rest] = r.stdout.split("\n");
      expect(tree!.startsWith(`${farTrees()}/heijunka-run-`)).toBe(true);
      expect(rest.join("\n")).toBe(`edited\nnew\n${second}\n`);
      expect(sh(here.repo, "status", "--porcelain")).toBe(status);
      expect(farRefs()).toBe("");
      // Pinned: the run stays in this tree, with no snapshot.
      const pinned = heijunka(["run", "--host", "laptop", "--dir", here.repo, "--", "sh", "-c", "pwd; cat new.txt"], { HEIJUNKA_MEASURE_FILE: idle });
      expect(pinned.code).toBe(0);
      expect(pinned.stderr).not.toContain("snapshot");
      expect(realpathSync(pinned.stdout.split("\n")[0]!)).toBe(realpathSync(here.repo));
    }, 30_000);

    test("--snapshot runs a snapshot without the policy; with --commit it is a usage error; outside a git work tree it runs nothing", () => {
      const r = heijunka(["run", "--host", "laptop", "--snapshot", "--dir", here.repo, "--", "cat", "a.txt"], { HEIJUNKA_MEASURE_FILE: idle });
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("edited\n");
      expect(r.stderr).toMatch(/^heijunka: snapshot [0-9a-f]{12} of .* \(1 changed file\)$/m);
      const both = heijunka(["run", "--snapshot", "--commit", "HEAD", "--dir", here.repo, "--", "true"]);
      expect(both.code).toBe(2);
      expect(both.stderr).toStartWith("heijunka: give --commit or --snapshot, not both.\nusage: heijunka run");
      const outside = join(here.home.dir, "plain");
      mkdirSync(outside);
      expect(heijunka(["run", "--snapshot", "--dir", outside, "--", "true"])).toEqual({ code: 2, stdout: "", stderr: `heijunka: ${outside} is not in a git work tree.\n` });
      // The policy's snapshot gives way there: the run goes in place.
      appendFileSync(join(here.home.dir, "config", "policy.yaml"), "runs:\n  snapshot: true\n");
      const inPlace = heijunka(["run", "--dir", outside, "--", "pwd"], { HEIJUNKA_MEASURE_FILE: idle, FAKE_SSH_MEASURE_FILE: busy });
      expect(inPlace.code).toBe(0);
      expect(realpathSync(inPlace.stdout.trim())).toBe(realpathSync(outside));
      expect(farLeases()).toEqual([]);
    }, 30_000);

    test("a rev that names no commit runs nothing and takes no lease", () => {
      const r = heijunka(["run", "--commit", "no-such-rev", "--dir", here.repo, "--", "echo", "ran"]);
      expect(r).toEqual({ code: 2, stdout: "", stderr: `heijunka: --commit no-such-rev names no commit in ${here.repo}.\n` });
      expect(farLeases()).toEqual([]);
    });

    test("a host whose heijunka has no commit runs is down for them, and only for them", () => {
      const bin = join(far.dir, "user", ".local", "bin", "heijunka");
      // An older heijunka: its `run` usage has no --commit.
      writeFileSync(bin, `#!/bin/sh\ncase "$1 $#" in "run 1") echo 'usage: heijunka run [--kind heavy|sim|agent] [--dir <dir>] -- <command> [args...]' >&2; exit 2;; esac\nexec "${process.execPath}" "${MAIN}" "$@"\n`);
      const r = heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "echo", "ran"], { HOME: here.home.dir });
      expect(r.code).toBe(75);
      expect(r.stderr.split("\n").slice(0, 3)).toEqual([
        'heijunka: no host can admit heavy work "echo ran".',
        "laptop: load 1.25 per core, 1.56 with this work (limit 1.00)",
        "build-box: its heijunka cannot run one commit (--commit); update it",
      ]);
      expect(sh(farRepo(), "cat-file", "-t", second)).toBe("");
      expect(heijunka(["run", "--dir", here.repo, "--", "echo", "ran"]).stdout).toBe("ran\n");
    }, 30_000);

    const farRefs = () => sh(farRepo(), "for-each-ref", "--format=%(refname)", "refs/heijunka");
    const farBin = () => join(far.dir, "user", ".local", "bin", "heijunka");
    /** One `heijunka watch` tick on the far machine; its report. */
    const farWatch = () =>
      Bun.spawnSync([process.execPath, MAIN, "watch", "--once"], { cwd: far.dir, env: cleanEnv({ HEIJUNKA_HOME: far.dir, HOME: join(far.dir, "user"), HEIJUNKA_MEASURE_FILE: idle, HEIJUNKA_NO_NOTIFY: "1" }), stdout: "pipe", stderr: "pipe" })
        .stdout.toString()
        .trim();
    /** Poll until `done()` holds; the last look's value when the time runs out. */
    async function until(done: () => boolean, withinMs = 10_000): Promise<boolean> {
      for (const from = Date.now(); Date.now() - from < withinMs; await Bun.sleep(25)) if (done()) return true;
      return done();
    }
    /** A commit run whose command writes its tree, then its pid, then sleeps. */
    async function sleeping(name: string, flags: string[], extra: Record<string, string> = {}) {
      const marker = join(far.dir, `${name}.pid`);
      const p = started(["run", ...flags, "--commit", "HEAD", "--dir", here.repo, "--", "sh", "-c", `pwd > ${marker}.tree; echo $$ > ${marker}; exec sleep 30`], { HOME: here.home.dir, ...extra });
      const pid = await pidIn(marker);
      return { p, pid, tree: readFileSync(`${marker}.tree`, "utf8").trim() };
    }

    test("a stop in the middle of a commit run, there or here: the command ends, then its tree, its ref and its lease go", async () => {
      const cases = [
        { signal: "SIGTERM", host: "build-box", code: 143 },
        { signal: "SIGKILL", host: "build-box", code: 137 },
        { signal: "SIGTERM", host: "laptop", code: 143 },
      ] as const;
      for (const c of cases) {
        const there = c.host === "build-box";
        const { p, pid, tree } = await sleeping(`${c.signal}-${c.host}`, ["--host", c.host], there ? {} : { HEIJUNKA_MEASURE_FILE: idle });
        const repo = there ? farRepo() : here.repo;
        const leases = there ? farLeases : hereLeases;
        expect([existsSync(tree), worktrees(repo).length, leases().length]).toEqual([true, 2, 1]);
        expect(farRefs()).toMatch(there ? /^refs\/heijunka\/runs\/[0-9A-Z]{26}-[0-9a-f]{8}$/ : /^$/);
        p.kill(c.signal);
        expect(await p.exited).toBe(c.code);
        const clean = () => !isPidAlive(pid) && !existsSync(tree) && farRefs() === "" && leases().length === 0 && worktrees(repo).length === 1;
        expect(await until(clean)).toBe(true);
      }
    }, 60_000);

    /**
     * A commit run of a gate runner in small: a command that starts a child in a process
     * group of its own, as a gate runner starts each gate, and handles no stop signal. The child
     * starts a grandchild. On the stop, the child waits a moment, then writes whether its tree is
     * still there to `<out>.tree`. With `exitAfterMs`, the command exits by itself then, and leaves
     * the child behind.
     */
    async function gateRun(name: string, flags: string[], extra: Record<string, string> = {}, exitAfterMs?: number) {
      const out = join(far.dir, name);
      const runner = join(far.dir, "gate-runner.ts");
      const gate = join(far.dir, "gate.sh");
      writeFileSync(
        runner,
        `import { spawn } from "node:child_process";\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[3] + ".cwd", process.cwd() + "\\n");\nspawn("/bin/sh", [process.argv[2], process.argv[3]], { detached: true, stdio: "ignore" });\nwriteFileSync(process.argv[3] + ".leader", process.pid + "\\n");\n${exitAfterMs ? `setTimeout(() => process.exit(0), ${exitAfterMs});` : "setInterval(() => {}, 1_000);"}\n`,
      );
      writeFileSync(gate, `trap 'sleep 1; if [ -e .git ]; then echo present; else echo gone; fi > "$1.tree"; exit 0' HUP INT TERM\nsleep 300 &\necho $! > "$1.grandchild"\necho $$ > "$1.child"\nwait\n`);
      const p = started(["run", ...flags, "--commit", "HEAD", "--dir", here.repo, "--", process.execPath, runner, gate, out], { HOME: here.home.dir, ...extra });
      const [leader, child, grandchild] = [await pidIn(`${out}.leader`), await pidIn(`${out}.child`), await pidIn(`${out}.grandchild`)];
      return { p, out, leader, child, grandchild, tree: await lineIn(`${out}.cwd`) };
    }
    const ppidOf = (pid: number) => Number(Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(pid)]).stdout.toString().trim());

    test("a stop ends every process group of the run, also a group the command started, before the tree and the lease go", async () => {
      // The caller stops (the holder's pipe ends) there and here, or the holder gets the signal
      // itself, as from an agent's stop of the whole tree. A second orphan on 2026-11-24 came from
      // such a stop of a gate runner's run.
      const cases = [
        { name: "run-there", host: "build-box", stop: "run", signal: "SIGTERM", code: 143 },
        { name: "run-here", host: "laptop", stop: "run", signal: "SIGTERM", code: 143 },
        { name: "run-here-int", host: "laptop", stop: "run", signal: "SIGINT", code: 130 },
        { name: "holder-here", host: "laptop", stop: "holder", signal: "SIGTERM", code: 143 },
        { name: "holder-here-int", host: "laptop", stop: "holder", signal: "SIGINT", code: 130 },
      ] as const;
      for (const c of cases) {
        const there = c.host === "build-box";
        const { p, out, leader, child, grandchild, tree } = await gateRun(c.name, ["--host", c.host], there ? {} : { HEIJUNKA_MEASURE_FILE: idle });
        const repo = there ? farRepo() : here.repo;
        const leases = there ? farLeases : hereLeases;
        try {
          expect([existsSync(tree), leases().length]).toEqual([true, 1]);
          const stoppedAt = Date.now();
          if (c.stop === "run") p.kill(c.signal);
          else process.kill(ppidOf(leader), c.signal);
          expect([c.name, await p.exited]).toEqual([c.name, c.code]);
          // The grandchild is a shell's background job, which ignores SIGINT: SIGTERM ends it soon after, not SIGKILL at the end of the grace.
          expect([c.name, Date.now() - stoppedAt < 10_000]).toEqual([c.name, true]);
          const gone = () => [leader, child, grandchild].every((pid) => !isPidAlive(pid));
          expect([c.name, await until(() => gone() && !existsSync(tree) && leases().length === 0 && worktrees(repo).length === 1)]).toEqual([c.name, true]);
          // The child's last look, after its own grandchild ended: the tree was still there.
          expect([c.name, readFileSync(`${out}.tree`, "utf8")]).toEqual([c.name, "present\n"]);
        } finally {
          for (const pid of [-child, leader]) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {}
          }
        }
      }
    }, 60_000);

    test("a stop after the command exited still ends the group it started: the holder keeps each group it saw while the command ran, before the tree and the lease go", async () => {
      // The command starts the child, then exits after one look (LOOK_RUN_MS): the child is an orphan in a group of its own.
      const { p, out, leader, child, grandchild, tree } = await gateRun("exits-first", ["--host", "laptop"], { HEIJUNKA_MEASURE_FILE: idle }, 3_000);
      try {
        expect(await p.exited).toBe(0);
        const gone = () => [leader, child, grandchild].every((pid) => !isPidAlive(pid));
        expect(await until(() => gone() && !existsSync(tree) && hereLeases().length === 0 && worktrees(here.repo).length === 1)).toBe(true);
        expect(readFileSync(`${out}.tree`, "utf8")).toBe("present\n");
      } finally {
        try {
          process.kill(-child, "SIGKILL");
        } catch {}
      }
    }, 30_000);

    test("a stop signals each group once; only a group still alive 3 s after SIGINT also gets SIGTERM, so a runner's stop handler runs once", async () => {
      // The command takes 4 s to stop, past the 3 s after which a SIGINT is followed by SIGTERM.
      const script = join(far.dir, "slow-stop.ts");
      writeFileSync(
        script,
        `import { appendFileSync, writeFileSync } from "node:fs";\nconst out = process.argv[2];\nfor (const s of ["SIGHUP", "SIGINT", "SIGTERM"] as const) process.on(s, () => { appendFileSync(out, s + "\\n"); setTimeout(() => process.exit(0), 4_000); });\nwriteFileSync(out + ".pid", process.pid + "\\n");\nsetInterval(() => {}, 1_000);\n`,
      );
      const cases = [
        { name: "run", stop: "run", signal: "SIGTERM", got: ["SIGHUP"] },
        { name: "holder-hup", stop: "holder", signal: "SIGHUP", got: ["SIGHUP"] },
        { name: "holder-int", stop: "holder", signal: "SIGINT", got: ["SIGINT", "SIGTERM"] },
      ] as const;
      for (const c of cases) {
        const out = join(far.dir, `slow-${c.name}`);
        const p = started(["run", "--host", "laptop", "--dir", here.repo, "--", process.execPath, script, out], { HEIJUNKA_MEASURE_FILE: idle });
        const pid = await pidIn(`${out}.pid`);
        try {
          if (c.stop === "run") p.kill(c.signal);
          else process.kill(ppidOf(pid), c.signal);
          await p.exited;
          expect([c.name, await until(() => !isPidAlive(pid))]).toEqual([c.name, true]);
          expect([c.name, readFileSync(out, "utf8").trim().split("\n")]).toEqual([c.name, [...c.got]]);
        } finally {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
    }, 60_000);

    test("a holder killed by SIGKILL while its command runs: the next commit run there ends the run's process groups, logs it, and removes its tree and ref, though the holder and the reaper print times in other zones and locales", async () => {
      const { p, leader, child, grandchild, tree } = await gateRun("k2", [], { TZ: "UTC", LC_ALL: "C" });
      const runId = basename(tree).slice("heijunka-run-".length);
      const holder = ppidOf(leader);
      const note = () => JSON.parse(readFileSync(join(far.dir, "state", "commit-runs", `${runId}.json`), "utf8")) as { groups: { group: number }[] };
      try {
        // The command runs only after its holder notes its group, so the note names the group at once.
        expect(note().groups[0]).toMatchObject({ group: leader });
        // A look keeps the group that the command started.
        expect(await until(() => note().groups.length === 2)).toBe(true);
        process.kill(holder, "SIGKILL");
        expect(await until(() => !isPidAlive(holder))).toBe(true);
        expect([existsSync(tree), farRefs(), worktrees(farRepo()).length]).toEqual([true, `refs/heijunka/runs/${runId}`, 2]);
        const next = heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "true"], { HOME: here.home.dir, TZ: "Pacific/Auckland", LC_ALL: "en_US.UTF-8" });
        expect(next.code).toBe(0);
        expect([leader, child, grandchild].filter(isPidAlive)).toEqual([]);
        expect(next.stderr).toMatch(new RegExp(`^heijunka: removed what 1 earlier commit run\\(s\\) of \\S+ left: ${runId}$`, "m"));
        expect([existsSync(tree), farRefs(), worktrees(farRepo())]).toEqual([false, "", [`worktree ${realpathSync(farRepo())}`]]);
        expect(readdirSync(join(far.dir, "state", "commit-runs"))).toEqual([]);
        const log = readdirSync(join(far.dir, "state", "audit")).flatMap((f) => readFileSync(join(far.dir, "state", "audit", f), "utf8").trim().split("\n"));
        const ended = log.map((line) => JSON.parse(line) as { action: string; refs?: { run?: string }; data?: { groups?: number[] } }).filter((r) => r.action === "run.reap.end");
        expect(ended.map((r) => [r.refs?.run, r.data?.groups?.sort()])).toEqual([[runId, [leader, child].sort()]]);
      } finally {
        for (const pid of [-child, -leader]) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
      // The orphaned command held the holder's stderr, so run ends with it.
      expect(await p.exited).toBe(137);
    }, 60_000);

    test("a holder that cannot note its command's group runs none of the command, removes its tree and still releases its lease", () => {
      // git on the far machine makes the tree, then the notes directory turns read-only: the note of the group fails.
      const notes = join(far.dir, "state", "commit-runs");
      const ran = join(far.dir, "ran");
      writeFileSync(join(far.dir, "user", ".local", "bin", "git"), `#!/bin/sh\n"${Bun.which("git")}" "$@"; code=$?\ncase "$*" in *"worktree add"*) chmod a-w "${notes}";; esac\nexit $code\n`);
      chmodSync(join(far.dir, "user", ".local", "bin", "git"), 0o755);
      try {
        const r = heijunka(["run", "--host", "build-box", "--commit", "HEAD", "--dir", here.repo, "--", "touch", ran], { HOME: here.home.dir });
        expect(r.code).not.toBe(0);
        expect(r.stderr).toContain("EACCES");
        expect([existsSync(ran), farLeases(), worktrees(farRepo()).length]).toEqual([false, [], 1]);
      } finally {
        chmodSync(notes, 0o755);
        rmSync(join(far.dir, "user", ".local", "bin", "git"));
      }
    }, 30_000);

    test("a holder killed while it makes its tree, under a lease that stays live: its note, not the lease, lets the next commit run there remove the tree", async () => {
      // git on the far machine pauses in `worktree add`, so the holder can die in the middle of it.
      const making = join(far.dir, "making");
      const git = join(far.dir, "user", ".local", "bin", "git");
      writeFileSync(git, `#!/bin/sh\ncase "$*" in *"worktree add"*) touch "${making}"; sleep 1;; esac\nexec "${Bun.which("git")}" "$@"\n`);
      chmodSync(git, 0o755);
      const unit = JSON.parse(heijunka(["lease", "acquire", "--kind", "heavy", "--json"]).stdout) as { ref: string };
      const p = started(["run", "--lease", unit.ref, "--commit", "HEAD", "--dir", here.repo, "--", "true"], { HOME: here.home.dir });
      expect(await until(() => existsSync(making))).toBe(true);
      const holder = Number(Bun.spawnSync(["pgrep", "-P", String(p.pid)]).stdout.toString().trim());
      process.kill(holder, "SIGKILL");
      await p.exited;
      expect(await until(() => worktrees(farRepo()).length === 2)).toBe(true);
      const tree = worktrees(farRepo())[1]!.slice("worktree ".length);
      rmSync(git);
      const next = heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "true"], { HOME: here.home.dir });
      expect(next.code).toBe(0);
      expect(next.stderr).toMatch(new RegExp(`^heijunka: removed what 1 earlier commit run\\(s\\) of \\S+ left: ${basename(tree).slice("heijunka-run-".length)}$`, "m"));
      expect([existsSync(tree), farRefs(), worktrees(farRepo()).length]).toEqual([false, "", 1]);
      expect(farLeases().map((l) => `${l.id}@build-box`)).toEqual([unit.ref]);
    }, 30_000);

    test("watch removes a sent ref whose holder never started once its lease, which the hub holds, is not live there; a live lease keeps it, and so does a lease the hub never held (another hub's)", async () => {
      // A first run notes the clone in the far hub, and leaves the commit there.
      expect(heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "true"], { HOME: here.home.dir }).code).toBe(0);
      const claim = (ttl: string) => (JSON.parse(heijunka(["lease", "acquire", "--kind", "heavy", "--ttl", ttl, "--json"]).stdout) as { lease: LeaseRow }).lease;
      const unit = claim("1h");
      const brief = claim("1s");
      const foreign = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
      const ref = (id: string) => `refs/heijunka/runs/${id}-0123abcd`;
      for (const id of [unit.id, brief.id, foreign]) sh(farRepo(), "update-ref", ref(id), second);
      await Bun.sleep(1100);
      // The expired lease goes after the reaper read it.
      expect(farWatch()).toMatch(new RegExp(`^\\d\\d:\\d\\d:\\d\\d pruned: ${brief.id}; reaped: ${brief.id}-0123abcd$`));
      expect(farRefs().split("\n").sort()).toEqual([ref(unit.id), ref(foreign)].sort());
      expect(farWatch()).toBe("");
    }, 30_000);

    test("a released lease takes its sent refs whose holder never started with it, there, so a drop that failed leaves nothing behind; a noted run's ref and another lease's ref stay", () => {
      // A first run notes the clone in the far hub.
      expect(heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "true"], { HOME: here.home.dir }).code).toBe(0);
      const claim = () => (JSON.parse(heijunka(["lease", "acquire", "--kind", "heavy", "--ttl", "10m", "--json"]).stdout) as { ref: string; lease: LeaseRow }).lease;
      const [unit, other] = [claim(), claim()];
      const ref = (runId: string) => `refs/heijunka/runs/${runId}`;
      const [leaked, noted, kept] = [`${unit.id}-0badf00d`, `${unit.id}-0c0ffee0`, `${other.id}-0badf00d`];
      for (const runId of [leaked, noted, kept]) sh(farRepo(), "update-ref", ref(runId), second);
      // A holder of this hub noted one run of the lease: that ref is the reaper's, by its note.
      writeFileSync(join(far.dir, "state", "commit-runs", `${noted}.json`), JSON.stringify({ repo: realpathSync(farRepo()), holder: process.pid }));
      expect(heijunka(["lease", "release", `${unit.id}@build-box`]).stdout).toBe(`released ${unit.id}@build-box\n`);
      expect(farRefs().split("\n").sort()).toEqual([ref(noted), ref(kept)].sort());
      expect(farWatch()).not.toContain("reaped");
      expect(farRefs().split("\n").sort()).toEqual([ref(noted), ref(kept)].sort());
    }, 30_000);

    test("another hub's tree in the temp dir with no note here (an older heijunka's, or a hub with that TMPDIR) is not this hub's: the reaper leaves it", () => {
      expect(heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "true"], { HOME: here.home.dir }).code).toBe(0);
      const foreign = `${"01R4TMPF0REIGN".padEnd(26, "0")}-${(process.pid % 0xffffffff).toString(16).padStart(8, "0")}`;
      const tree = join(realpathSync(tmpdir()), `heijunka-run-${foreign}`);
      sh(farRepo(), "worktree", "add", "-q", "--detach", tree, "HEAD");
      try {
        expect(farWatch()).not.toContain("reaped");
        expect([existsSync(tree), worktrees(farRepo())]).toEqual([true, [`worktree ${realpathSync(farRepo())}`, `worktree ${tree}`]]);
      } finally {
        sh(farRepo(), "worktree", "remove", "--force", tree);
      }
    }, 30_000);

    test("a run-trees directory that the holder there cannot make: exit 69, one plain line and no stack, nothing ran, and the ref and the lease go", () => {
      mkdirSync(join(far.dir, "state"), { recursive: true });
      symlinkSync(join(far.dir, "gone"), join(far.dir, "state", "run-trees"));
      const r = heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "touch", "ran"], { HOME: here.home.dir });
      expect(r.code).toBe(69);
      expect(r.stderr.split("\n").at(-2)).toMatch(new RegExp(`^heijunka: cannot make a clean tree of ${second.slice(0, 12)} from \\S+: EEXIST: file already exists, mkdir '\\S+/run-trees'$`));
      expect(r.stderr).not.toMatch(/^\s+at /m);
      expect([farRefs(), farLeases(), existsSync(join(farRepo(), "ran"))]).toEqual(["", [], false]);
    }, 30_000);

    test("a send that drops once is sent again; one that drops twice removes the ref it wrote there and runs nothing", () => {
      const drops = join(here.home.dir, "drops");
      writeFileSync(drops, "1");
      const once = heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "git", "rev-parse", "HEAD"], { HOME: here.home.dir, FAKE_SSH_DROP_PUSHES: drops });
      expect(once.code).toBe(0);
      expect(once.stdout).toBe(`${second}\n`);
      expect(once.stderr).toMatch(new RegExp(`^heijunka: cannot send ${second.slice(0, 12)} to build-box: .+; trying once more\\.$`, "m"));
      writeFileSync(drops, "2");
      const twice = heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "touch", "ran"], { HOME: here.home.dir, FAKE_SSH_DROP_PUSHES: drops });
      expect(twice.code).toBe(69);
      expect(twice.stderr.split("\n").at(-2)).toMatch(new RegExp(`^heijunka: cannot send ${second.slice(0, 12)} to build-box: `));
      expect([farRefs(), farLeases(), existsSync(join(farRepo(), "ran"))]).toEqual(["", [], false]);
    }, 30_000);

    test("a sent ref whose first drop fails, in a repository the host has no note of, or under a lease that stays (a task's): the drop after the release removes it", () => {
      const [drops, updates] = [join(here.home.dir, "drops"), join(here.home.dir, "updates")];
      const failing = () => {
        writeFileSync(drops, "2");
        writeFileSync(updates, "1");
        return { HOME: here.home.dir, FAKE_SSH_DROP_PUSHES: drops, FAKE_SSH_DROP_UPDATES: updates };
      };
      // No commit run of this repository ever ran there, so the host's release has no note of it.
      expect(existsSync(join(far.dir, "state", "commit-repos"))).toBe(false);
      const fresh = heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "touch", "ran"], failing());
      expect([fresh.code, readFileSync(updates, "utf8").trim(), farRefs(), farLeases()]).toEqual([69, "0", "", []]);
      const unit = JSON.parse(heijunka(["lease", "acquire", "--kind", "heavy", "--json"]).stdout) as { ref: string; lease: LeaseRow };
      const kept = heijunka(["run", "--lease", unit.ref, "--commit", "HEAD", "--dir", here.repo, "--", "touch", "ran"], failing());
      expect([kept.code, readFileSync(updates, "utf8").trim(), farRefs(), farLeases().map((l) => l.id)]).toEqual([69, "0", "", [unit.lease.id]]);
      expect(existsSync(join(farRepo(), "ran"))).toBe(false);
    }, 30_000);

    test("a clean tree that loses its .git while its command runs (a purge) ends the run with 69 and one line, not the command's code; the tree, the ref and the lease still go", () => {
      const r = heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "sh", "-c", "rm -rf .git; exit 1"], { HOME: here.home.dir });
      expect(r.code).toBe(69);
      expect(r.stderr.split("\n").at(-2)).toMatch(new RegExp(`^heijunka: the clean tree ${farTrees()}/heijunka-run-[0-9A-Z]{26}-[0-9a-f]{8} was removed while sh ran; its result is not the commit's\\. Run it again\\.$`));
      expect([worktrees(farRepo()), farRefs(), farLeases()]).toEqual([[`worktree ${realpathSync(farRepo())}`], "", []]);
      // A tree that keeps its .git keeps the command's code.
      expect(heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "sh", "-c", "exit 3"], { HOME: here.home.dir }).code).toBe(3);
    }, 30_000);

    test("a holder whose mark names no clean tree of the commit (an older heijunka there) is stopped at once: the command never finishes in the clone's main checkout", async () => {
      // An older holder: it takes no commit, so it runs in --dir, the clone itself.
      writeFileSync(
        farBin(),
        `#!/bin/sh\nif [ "$1 $2" = "lease hold" ]; then\n  skip=\n  for a do\n    shift\n    if [ -n "$skip" ]; then skip=; continue; fi\n    case "$a" in --commit|--run|--subdir) skip=1; continue;; esac\n    set -- "$@" "$a"\n  done\nfi\nexec "${process.execPath}" "${MAIN}" "$@"\n`,
      );
      const r = heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "sh", "-c", "sleep 2; touch ran"], { HOME: here.home.dir });
      expect(r.code).toBe(69);
      expect(r.stderr).toMatch(new RegExp(`^heijunka: the heijunka on build-box names no clean tree of ${second.slice(0, 12)} in its hold, so it would run the command in \\S+ itself; the run stopped\\. Update heijunka there\\.$`, "m"));
      await Bun.sleep(2500);
      expect([existsSync(join(farRepo(), "ran")), farLeases(), farRefs()]).toEqual([false, [], ""]);
    }, 30_000);

    test("a --dir in a subdirectory runs from the same subdirectory of the clean tree, there and here; one that the commit lacks runs nothing", () => {
      mkdirSync(join(here.repo, "sub"));
      writeFileSync(join(here.repo, "sub", "c.txt"), "in sub\n");
      sh(here.repo, "add", "sub");
      sh(here.repo, "commit", "-qm", "sub");
      const inSub = (extra: Record<string, string>) => heijunka(["run", "--commit", "HEAD", "--dir", join(here.repo, "sub"), "--", "sh", "-c", "basename $(pwd); cat c.txt"], { HOME: here.home.dir, ...extra });
      const runs = [inSub({}), inSub({ HEIJUNKA_MEASURE_FILE: idle })];
      expect(runs.map((r) => [r.code, r.stdout, / on (\S+): /.exec(r.stderr)?.[1]])).toEqual([
        [0, "sub\nin sub\n", "build-box"],
        [0, "sub\nin sub\n", "laptop"],
      ]);
      mkdirSync(join(here.repo, "untracked"));
      const missing = heijunka(["run", "--commit", "HEAD", "--dir", join(here.repo, "untracked"), "--", "touch", "ran"], { HOME: here.home.dir });
      expect(missing.code).toBe(1);
      expect(missing.stderr.split("\n").at(-2)).toBe(`heijunka: cannot run touch: untracked is not a directory in ${sh(here.repo, "rev-parse", "HEAD").slice(0, 12)}.`);
      expect([farRefs(), farLeases(), worktrees(farRepo()).length]).toEqual(["", [], 1]);
    }, 30_000);

    test("a tree that the holder there cannot make: exit 69, nothing ran, and the ref and the lease go", () => {
      const git = join(far.dir, "user", ".local", "bin", "git");
      writeFileSync(git, `#!/bin/sh\ncase "$*" in *"worktree add"*) echo 'fatal: No space left on device' >&2; exit 128;; esac\nexec "${Bun.which("git")}" "$@"\n`);
      chmodSync(git, 0o755);
      const r = heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "touch", "ran"], { HOME: here.home.dir });
      expect(r.code).toBe(69);
      expect(r.stderr.split("\n").at(-2)).toMatch(new RegExp(`^heijunka: cannot make a clean tree of ${second.slice(0, 12)} from \\S+: fatal: No space left on device$`));
      expect([farRefs(), farLeases(), existsSync(join(farRepo(), "ran"))]).toEqual(["", [], false]);
    }, 30_000);

    test("a holder that outlives its lease (a Mac that slept): the reaper keeps its tree and ref while its command runs", async () => {
      const { p, pid, tree } = await sleeping("r1", []);
      const runId = basename(tree).slice("heijunka-run-".length);
      expect(heijunka(["lease", "release", `${runId.slice(0, 26)}@build-box`]).code).toBe(0);
      expect(farLeases()).toEqual([]);
      try {
        expect(farWatch()).not.toContain("reaped");
        expect([isPidAlive(pid), existsSync(tree), farRefs(), worktrees(farRepo()).length]).toEqual([true, true, `refs/heijunka/runs/${runId}`, 2]);
      } finally {
        p.kill("SIGTERM");
      }
      expect(await p.exited).toBe(143);
      expect(await until(() => !existsSync(tree) && farRefs() === "")).toBe(true);
    }, 30_000);

    test("the reaper removes only this hub's runs: a tree in its run-trees, or one it has a note of (an older heijunka's temp dir too); an unreadable note keeps its tree; git's work tree list is pruned only after a tree that git could not remove goes by rm", () => {
      // A first run notes the clone in the far hub.
      expect(heijunka(["run", "--commit", "HEAD", "--dir", here.repo, "--", "true"], { HOME: here.home.dir }).code).toBe(0);
      // git lists real paths. Another tool's work tree whose directory is gone: git lists it until something prunes.
      const farDir = realpathSync(far.dir);
      const other = join(farDir, "other-tool-tree");
      sh(farRepo(), "worktree", "add", "-q", "--detach", other, "HEAD");
      rmSync(other, { recursive: true, force: true });
      // Three runs whose leases are not live. own: in the far hub's run-trees, its note not JSON.
      // legacy: in an older heijunka's temp dir, noted, its holder gone. foreign: another hub's, no note here.
      const runId = (name: string) => `01R4${name.padEnd(22, "0")}-${(process.pid % 0xffffffff).toString(16).padStart(8, "0")}`;
      const [own, legacy, foreign] = [runId("0WNTREE"), runId("1EGACYTMP"), runId("F0REIGNHVB")];
      const treeOf = { [own]: join(farTrees(), `heijunka-run-${own}`), [legacy]: join(farDir, "T", `heijunka-run-${legacy}`), [foreign]: join(farDir, "hub2", "state", "run-trees", `heijunka-run-${foreign}`) };
      for (const id of [own, legacy, foreign]) sh(farRepo(), "worktree", "add", "-q", "--detach", treeOf[id]!, "HEAD");
      const note = (id: string) => join(far.dir, "state", "commit-runs", `${id}.json`);
      writeFileSync(note(own), "{");
      writeFileSync(note(legacy), JSON.stringify({ repo: realpathSync(farRepo()), holder: Bun.spawnSync(["true"]).pid }));
      const listed = () => worktrees(farRepo()).sort();
      const main = `worktree ${realpathSync(farRepo())}`;
      expect(farWatch()).toMatch(new RegExp(`reaped: ${legacy}$`));
      expect(listed()).toEqual([main, `worktree ${other}`, `worktree ${treeOf[own]}`, `worktree ${treeOf[foreign]}`].sort());
      // With no note, a run in the hub's run-trees whose lease is not live is over. git removes the tree itself, so the other tool's entry stays.
      rmSync(note(own));
      expect(farWatch()).toMatch(new RegExp(`reaped: ${own}$`));
      expect(listed()).toEqual([main, `worktree ${other}`, `worktree ${treeOf[foreign]}`].sort());
      // A tree whose .git file is gone: git refuses to remove it, rm does, and only then does git forget the missing trees.
      sh(farRepo(), "worktree", "add", "-q", "--detach", treeOf[own]!, "HEAD");
      rmSync(join(treeOf[own]!, ".git"));
      expect(farWatch()).toMatch(new RegExp(`reaped: ${own}$`));
      expect([existsSync(treeOf[own]!), existsSync(treeOf[foreign]!), listed()]).toEqual([false, true, [main, `worktree ${treeOf[foreign]}`].sort()]);
      expect(farWatch()).toBe("");
    }, 30_000);

    test("a second hub on this machine (another HEIJUNKA_HOME) runs a commit of the same repository and leaves this hub's live tree alone", async () => {
      const { p, pid, tree } = await sleeping("hub1", ["--host", "laptop"], { HEIJUNKA_MEASURE_FILE: idle });
      const hub2 = tempHome();
      try {
        mkdirSync(join(hub2.dir, "config"), { recursive: true });
        writeFileSync(join(hub2.dir, "config", "policy.yaml"), "router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\n");
        const env = cleanEnv({ HEIJUNKA_HOME: hub2.dir, HOME: here.home.dir, HEIJUNKA_HOST_LABEL: "laptop", HEIJUNKA_MEASURE_FILE: idle, HEIJUNKA_NO_NOTIFY: "1", HEIJUNKA_WARM_POOL: "0" });
        const r = Bun.spawnSync([process.execPath, MAIN, "run", "--commit", "HEAD", "--dir", here.repo, "--", "sh", "-c", "pwd"], { cwd: here.repo, env, stdout: "pipe", stderr: "pipe" });
        expect(r.exitCode).toBe(0);
        expect(r.stderr.toString()).not.toContain("earlier commit run");
        expect(r.stdout.toString()).toStartWith(realpathSync(join(hub2.dir, "state", "run-trees")));
        const watch = Bun.spawnSync([process.execPath, MAIN, "watch", "--once"], { cwd: here.repo, env, stdout: "pipe", stderr: "pipe" });
        expect(watch.stdout.toString()).not.toContain("reaped");
        expect([isPidAlive(pid), existsSync(join(tree, "a.txt")), worktrees(here.repo).length]).toEqual([true, true, 2]);
      } finally {
        p.kill("SIGTERM");
        hub2.cleanup();
      }
      expect(await p.exited).toBe(143);
      expect(await until(() => !existsSync(tree) && worktrees(here.repo).length === 1)).toBe(true);
    }, 30_000);

    test("a commit probe that fails (ssh down for that call) is no answer: the host is down for that round only, and the next round asks again", () => {
      const flag = join(far.dir, "probe-failed");
      writeFileSync(farBin(), `#!/bin/sh\nif [ "$1 $#" = "run 1" ] && [ ! -e "${flag}" ]; then touch "${flag}"; exit 255; fi\nexec "${process.execPath}" "${MAIN}" "$@"\n`);
      const r = heijunka(["run", "--commit", "HEAD", "--wait=3s", "--dir", here.repo, "--", "echo", "ran"], { HOME: here.home.dir, HEIJUNKA_WAIT_STEP_MS: "300" });
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("ran\n");
      expect(r.stderr).toContain("build-box: unreachable (ssh exit 255)");
      expect(r.stderr).toMatch(/lease [0-9A-Z]{26}@build-box on build-box/);
    }, 30_000);
  });

  test("a run inside a run takes the outer lease, so it never waits for room its caller holds; --host opts out", () => {
    const inner = (flags: string) =>
      `HEIJUNKA_MEASURE_FILE=${busy} FAKE_SSH_EXIT=255 "${process.execPath}" "${MAIN}" run ${flags} -- sh -c 'echo inner $HEIJUNKA_LEASE'`;
    const nested = heijunka(["run", "--host", "laptop", "--dir", here.repo, "--", "sh", "-c", inner("")], { HEIJUNKA_MEASURE_FILE: idle });
    expect(nested.code).toBe(0);
    const outer = /lease ([0-9A-Z]{26}@laptop) on laptop/.exec(nested.stderr)![1]!;
    expect(nested.stdout).toBe(`inner ${outer}\n`);
    expect(nested.stderr.split("\n").at(-2)).toBe(`heijunka: running under lease ${outer} on laptop`);
    expect(hereLeases()).toEqual([]);

    const pinned = heijunka(["run", "--host", "laptop", "--dir", here.repo, "--", "sh", "-c", inner("--host laptop")], { HEIJUNKA_MEASURE_FILE: idle });
    expect(pinned.code).toBe(75);
    expect(pinned.stdout).toBe("");
  });

  test("one run at a time takes an inherited lease; a second one at the same time takes a lease of its own", () => {
    const running = join(here.home.dir, "a-runs");
    const inner = (tag: string, then: string) => `HEIJUNKA_MEASURE_FILE=${idle} FAKE_SSH_EXIT=255 "${process.execPath}" "${MAIN}" run -- sh -c 'echo ${tag} $HEIJUNKA_LEASE; ${then}'`;
    const script = [
      `${inner("a", `touch ${running}; sleep 2`)} &`,
      `while [ ! -e ${running} ]; do sleep 0.05; done`,
      inner("b", "true"),
      "wait",
      inner("c", "true"),
    ].join("\n");
    const r = heijunka(["run", "--host", "laptop", "--dir", here.repo, "--", "sh", "-c", script], { HEIJUNKA_MEASURE_FILE: idle });
    expect(r.code).toBe(0);
    const outer = /lease ([0-9A-Z]{26}@laptop) on laptop/.exec(r.stderr)![1]!;
    const seen = Object.fromEntries(r.stdout.trim().split("\n").map((line) => line.split(" ") as [string, string]));
    expect([seen.a, seen.c]).toEqual([outer, outer]);
    expect(seen.b).toMatch(/^[0-9A-Z]{26}@laptop$/);
    expect(seen.b).not.toBe(outer);
    expect(r.stderr).toContain(`heijunka: another run already runs under HEIJUNKA_LEASE ${outer}; this one takes a lease of its own.\n`);
    expect(hereLeases()).toEqual([]);
    expect(readdirSync(join(here.home.dir, "state", "nested-runs"))).toEqual([]);
  }, 30_000);

  test("a run under a lease whose host does not answer asks once more, then exits 69 at once and takes no lease of its own", () => {
    const unit = JSON.parse(heijunka(["lease", "acquire", "--kind", "heavy", "--json"]).stdout) as { ref: string };
    const asked = "heijunka: build-box: unreachable (ssh exit 255); asking once more.";
    const gone = `heijunka: build-box: unreachable (ssh exit 255). The host of lease ${unit.ref} does not answer, so nothing ran. Try again later.`;
    // laptop has room, so a fresh lease would run the command there.
    const down = { FAKE_SSH_EXIT: "255", HEIJUNKA_MEASURE_FILE: idle };
    expect(heijunka(["run", "--wait", "--dir", here.repo, "--", "echo", "ran"], { ...down, HEIJUNKA_LEASE: unit.ref })).toEqual({ code: 69, stdout: "", stderr: `${asked}\n${gone}\n` });
    expect(heijunka(["run", "--lease", unit.ref, "--dir", here.repo, "--", "echo", "ran"], down)).toEqual({ code: 69, stdout: "", stderr: `${asked}\n${gone}\n` });
    expect(hereLeases()).toEqual([]);
    // One probe that fails, then one that answers: the run goes ahead under the lease.
    const flag = join(far.dir, "probe-failed");
    writeFileSync(join(far.dir, "user", ".local", "bin", "heijunka"), `#!/bin/sh\nif [ "$1 $2" = "hosts --self" ] && [ ! -e "${flag}" ]; then touch "${flag}"; exit 255; fi\nexec "${process.execPath}" "${MAIN}" "$@"\n`);
    expect(heijunka(["run", "--dir", here.repo, "--", "echo", "ran"], { HEIJUNKA_MEASURE_FILE: idle, HEIJUNKA_LEASE: unit.ref })).toEqual({
      code: 0,
      stdout: "ran\n",
      stderr: `${asked}\nheijunka: running under lease ${unit.ref} on build-box\n`,
    });
    expect(farLeases().map((l) => `${l.id}@build-box`)).toEqual([unit.ref]);
  }, 30_000);

  test("the holder's gate: the command runs only after ready returns, as the pid ready got; a ready that throws runs none of it", async () => {
    const exited = (child: ReturnType<typeof spawnGated>) => new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
    const ran = (name: string) => join(here.home.dir, `${name}.ran`);
    const seen: { group: number; early: boolean }[] = [];
    const opened = spawnGated(["sh", "-c", `echo $$ > ${ran("opened")}`], { cwd: here.repo, env: process.env }, (group) => {
      // A slow note: the command has 300 ms to run early, which takes it a few.
      Bun.sleepSync(300);
      seen.push({ group, early: existsSync(ran("opened")) });
    });
    expect(await exited(opened)).toBe(0);
    expect(seen).toEqual([{ group: opened.pid!, early: false }]);
    expect(readFileSync(ran("opened"), "utf8")).toBe(`${opened.pid}\n`);

    let thrown = 0;
    expect(() =>
      spawnGated(["touch", ran("thrown")], { cwd: here.repo, env: process.env }, (group) => {
        thrown = group;
        throw new Error("note failed");
      }),
    ).toThrow("note failed");
    for (let i = 0; i < 100 && isPidAlive(thrown); i++) await Bun.sleep(20);
    expect([isPidAlive(thrown), existsSync(ran("thrown"))]).toEqual([false, false]);
  });

  test("hosts --names lists the policy's hosts without a probe", () => {
    expect(heijunka(["hosts", "--names"], { FAKE_SSH_EXIT: "255" })).toEqual({ code: 0, stdout: "laptop\nbuild-box\n", stderr: "" });
  });

  test("run --lease refuses a lease that is unknown, released or expired, runs nothing and exits 69, as the holder does", async () => {
    const refused = (ref: string, on: string) => {
      const r = heijunka(["run", "--lease", ref, "--dir", here.repo, "--", "echo", "ran"]);
      expect(r).toEqual({
        code: 69,
        stdout: "",
        stderr: `heijunka: lease ${ref.split("@")[0]} is not live on ${on} (unknown, expired or released). Give a live lease ref, <id>@<host>, from heijunka lease acquire or heijunka lease ls.\n`,
      });
    };
    refused("01NOSUCHLEASE0000000000000@build-box", "build-box");
    refused("01NOSUCHLEASE0000000000000", "laptop");

    const released = JSON.parse(heijunka(["lease", "acquire", "--kind", "agent", "--json"]).stdout) as { ref: string };
    heijunka(["lease", "release", released.ref]);
    refused(released.ref, "build-box");

    const expired = JSON.parse(heijunka(["lease", "acquire", "--kind", "agent", "--ttl", "200ms", "--json"]).stdout) as { ref: string };
    await Bun.sleep(300);
    refused(expired.ref, "build-box");
    expect(farLeases()).toEqual([]);
  });
});

describe("the nested-run lock", () => {
  test("four processes that take and remove the lock as fast as they can never hold it at once: a lock on a file removed under it does not count", async () => {
    const home = tempHome();
    try {
      // Each worker takes the lock, makes a file only one process may make, removes it, and lets go.
      const worker = join(home.dir, "worker.ts");
      writeFileSync(
        worker,
        `import { closeSync, openSync, rmSync } from "node:fs";
import { tryLock, unlockAndRemove } from ${JSON.stringify(resolve(ROOT, "src", "core", "flock.ts"))};
const [lock, inside] = [process.argv[2]!, process.argv[3]!];
let held = 0;
let overlaps = 0;
for (const end = Date.now() + 700; Date.now() < end; ) {
  const fd = tryLock(lock);
  if (typeof fd !== "number") continue;
  held++;
  try {
    closeSync(openSync(inside, "wx"));
  } catch {
    overlaps++;
  }
  rmSync(inside, { force: true });
  unlockAndRemove(fd, lock);
}
console.log(JSON.stringify({ held, overlaps }));
`,
      );
      const lock = join(home.dir, "nested-runs", "L@laptop.lock");
      const runs = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, worker, lock, join(home.dir, "inside")], { stdout: "pipe" }));
      const counts = await Promise.all(runs.map(async (r) => JSON.parse(await new Response(r.stdout).text()) as { held: number; overlaps: number }));
      expect(counts.map((c) => c.overlaps)).toEqual([0, 0, 0, 0]);
      // Each one held the lock many times, so the removals raced the opens.
      expect(counts.every((c) => c.held > 50)).toBe(true);
      expect(existsSync(lock)).toBe(false);
    } finally {
      home.cleanup();
    }
  }, 30_000);
});

describe("heijunka is general", () => {
  test("no machine name, user path or project name in the skills, the public docs or the code", () => {
    const names = /macstudio|macbook|mac pro|rp-env/i;
    const banned = { test: (line: string) => names.test(line) || line.includes("/Users/") };
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) => {
        const p = join(dir, f);
        return statSync(p).isDirectory() ? files(p) : [p];
      });
    const scanned = [...files(join(ROOT, "skills")), ...files(join(ROOT, "src")), ...files(join(ROOT, "assets")), join(ROOT, "README.md")];
    const hits = scanned.flatMap((f) =>
      readFileSync(f, "utf8")
        .split("\n")
        .flatMap((line, i) => (banned.test(line) ? [`${f.slice(ROOT.length + 1)}:${i + 1}: ${line.trim()}`] : [])),
    );
    expect(hits).toEqual([]);
    // The scan reads real files: a planted name fails it.
    expect(banned.test("hosts:\n  - { name: macbook }")).toBe(true);
  });
});
