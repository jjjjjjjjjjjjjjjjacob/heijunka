import type { FloorHost, Job } from "./floor";

export type ScenarioId = "nominal" | "paging" | "gates";

export type Scenario = {
  id: ScenarioId;
  title: string;
  /** What the visitor should try, in one or two sentences. */
  note: string;
  hosts: FloorHost[];
};

export type DispatchId = "heavy" | "gate" | "check" | "sim";

export type Dispatch = {
  id: DispatchId;
  title: string;
  spec: string;
  argv: string;
  job: Job;
};

export const ORCHESTRATOR = "orchestrator@app";

/** The project's capabilities rule: a command that names xcodebuild needs the xcode check. */
export const DISPATCHES: Dispatch[] = [
  {
    id: "heavy",
    title: "heavy",
    spec: "5c · 8G",
    argv: "heijunka run --kind heavy -- bun test",
    job: { kind: "heavy", gate: false, label: "bun test", holder: "backend@app", needs: [] },
  },
  {
    id: "gate",
    title: "heavy --gate",
    spec: "5c · 8G",
    argv: "heijunka run --kind heavy --gate -- bun run check",
    job: { kind: "heavy", gate: true, label: "bun run check", holder: "reviewer@app", needs: [] },
  },
  {
    id: "check",
    title: "check",
    spec: "2c · 2G",
    argv: "heijunka run --kind check -- bun run typecheck",
    job: { kind: "check", gate: false, label: "bun run typecheck", holder: "backend@app", needs: [] },
  },
  {
    id: "sim",
    title: "sim",
    spec: "4c · 8G",
    argv: "heijunka run --kind sim -- xcodebuild test -scheme App",
    job: { kind: "sim", gate: false, label: "xcodebuild test -scheme App", holder: "mobile@app", needs: ["xcode"] },
  },
];

const workstation = (over: Partial<FloorHost["reading"]>, leases: FloorHost["leases"]): FloorHost => ({
  name: "workstation",
  role: "worker",
  platform: "darwin",
  arch: "arm64",
  cores: 24,
  memTotal: 64,
  caps: { heavy: 4, check: 10 },
  capabilities: ["xcode", "docker"],
  reading: { load1: 9.6, memAvailable: 38, pressure: "normal", swapUsed: 1.9, swapRate: { ins: 0, outs: 0 }, simsBooted: 0, ...over },
  leases,
});

const linuxWorker = (over: Partial<FloorHost["reading"]>, leases: FloorHost["leases"]): FloorHost => ({
  name: "linux-worker",
  role: "worker",
  platform: "linux",
  arch: "x64",
  cores: 16,
  memTotal: 32,
  caps: { heavy: 2, check: 8 },
  capabilities: ["docker"],
  reading: { load1: 3.2, memAvailable: 21, pressure: "normal", swapUsed: 0, swapRate: { ins: 0, outs: 0 }, simsBooted: 0, ...over },
  leases,
});

const laptop = (over: Partial<FloorHost["reading"]>, leases: FloorHost["leases"]): FloorHost => ({
  name: "laptop",
  role: "interactive",
  platform: "darwin",
  arch: "arm64",
  cores: 12,
  memTotal: 36,
  caps: { heavy: 1, check: 4 },
  capabilities: ["xcode"],
  reading: { load1: 4.1, memAvailable: 10, pressure: "normal", swapUsed: 0.4, swapRate: { ins: 0, outs: 0 }, simsBooted: 0, ...over },
  leases,
});

const agentLease = { id: "01JF6Q0Y8M3V2C7K9T4R5W1NZA", kind: "agent", label: "orchestrator", holder: ORCHESTRATOR, starting: false } as const;

export const SCENARIOS: Scenario[] = [
  {
    id: "nominal",
    title: "Nominal floor",
    note: "Dispatch heavy work a few times. Each lease holds its room, so the floor fills, the winner moves, and the fifth heavy run exits 75.",
    hosts: [
      workstation({}, [
        { id: "01JF6PZK2D9Q8N4B7X3H5C6VTE", kind: "heavy", label: "test:unit", holder: "backend@app", starting: false },
        { id: "01JF6PZR7G1M5W2Y8K4D3S9QJB", kind: "check", label: "typecheck", holder: "reviewer@app", starting: false },
      ]),
      linuxWorker({}, [{ id: "01JF6Q03B6T2X9C4N8V1M7KHRD", kind: "check", label: "lint", holder: "backend@app", starting: false }]),
      laptop({}, [agentLease]),
    ],
  },
  {
    id: "paging",
    title: "Swap paging",
    note: "workstation pages 3,512 pages/s and linux-worker grows swap. Heavy work has nowhere to go. A check still runs. The laptop's 11.8 GB of leftover swap pages at 0/s, so it does not refuse.",
    hosts: [
      workstation({ load1: 21.8, memAvailable: 7, pressure: "warn", swapUsed: 9.4, swapRate: { ins: 2180, outs: 3512 } }, [
        { id: "01JF6R1A4C8V3N7K2X9M5T6QDP", kind: "heavy", label: "bun test", holder: "backend@app", starting: false },
        { id: "01JF6R1F9K2W6B3D8Q4N7X1CMH", kind: "heavy", label: "build:ios", holder: "mobile@app", starting: false },
        { id: "01JF6R1N3T7Q9X2V5C8K4M6BWE", kind: "check", label: "lint", holder: "reviewer@app", starting: false },
      ]),
      linuxWorker({ load1: 6.0, memAvailable: 9, swapUsed: 2.2, swapRate: { ins: 0, outs: 4 } }, [
        { id: "01JF6R2B8M4K1X7C3V9N5T2QHD", kind: "heavy", label: "test:e2e", holder: "backend@app", starting: false },
      ]),
      laptop({ load1: 3.0, memAvailable: 11, swapUsed: 11.8 }, [agentLease]),
    ],
  },
  {
    id: "gates",
    title: "Full gate + landing",
    note: "A full gate runs on workstation and a landing runs on linux-worker. Plain heavy work still places. A second full gate exits 75. A check runs beside the landing.",
    hosts: [
      workstation({ load1: 12.0, memAvailable: 34, swapUsed: 0.6 }, [
        { id: "01JF6S0C2V8N4K7X1M9T3Q5BDW", kind: "heavy", label: "bun run check", holder: "reviewer@app", starting: false, gate: true },
      ]),
      linuxWorker({ load1: 5.5, memAvailable: 18 }, [
        { id: "01JF6S0H7K3X9C2V5N8M1T4QRB", kind: "heavy", label: "merge train 3", holder: "operator@app", starting: false, landing: true },
      ]),
      laptop({}, [agentLease]),
    ],
  },
];
