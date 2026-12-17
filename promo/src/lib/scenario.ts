// The site's "Nominal floor" sample (site/src/lib/floor-scenarios.ts) and the dispatch order the video plays.
// Every score, verdict and refusal line comes from floor.ts, not from hand-typed numbers.
import { leaseLine, place, refusalLines, type Evaluation, type FloorHost, type Job, type Lease, type LeaseKind } from "./floor";

export const ORCHESTRATOR = "orchestrator@app";

export type Dispatch = { kind: LeaseKind; spec: string; argv: string; job: Job };

const HEAVY: Dispatch = {
  kind: "heavy",
  spec: "5 cores · 8 GB",
  argv: "heijunka run --kind heavy -- bun test",
  job: { kind: "heavy", gate: false, label: "bun test", holder: "backend@app", needs: [] },
};
const CHECK: Dispatch = {
  kind: "check",
  spec: "2 cores · 2 GB",
  argv: "heijunka run --kind check -- bun run typecheck",
  job: { kind: "check", gate: false, label: "typecheck", holder: "backend@app", needs: [] },
};
const SIM: Dispatch = {
  kind: "sim",
  spec: "4 cores · 8 GB · needs xcode",
  argv: "heijunka run --kind sim -- xcodebuild test",
  job: { kind: "sim", gate: false, label: "xcodebuild test", holder: "mobile@app", needs: ["xcode"] },
};

/** heavy, check, sim, then heavy until no host has room. The sixth dispatch exits 75. */
export const ORDER: Dispatch[] = [HEAVY, CHECK, SIM, HEAVY, HEAVY, HEAVY];

const agentLease: Lease = { id: "01JF6Q0Y8M3V2C7K9T4R5W1NZA", kind: "agent", label: "orchestrator", holder: ORCHESTRATOR, starting: false };

const HOSTS: FloorHost[] = [
  {
    name: "workstation",
    role: "worker",
    platform: "darwin",
    arch: "arm64",
    cores: 24,
    memTotal: 64,
    caps: { heavy: 4, check: 10 },
    capabilities: ["xcode", "docker"],
    reading: { load1: 9.6, memAvailable: 38, pressure: "normal", swapUsed: 1.9, swapRate: { ins: 0, outs: 0 }, simsBooted: 0 },
    leases: [
      { id: "01JF6PZK2D9Q8N4B7X3H5C6VTE", kind: "heavy", label: "test:unit", holder: "backend@app", starting: false },
      { id: "01JF6PZR7G1M5W2Y8K4D3S9QJB", kind: "check", label: "typecheck", holder: "reviewer@app", starting: false },
    ],
  },
  {
    name: "linux-worker",
    role: "worker",
    platform: "linux",
    arch: "x64",
    cores: 16,
    memTotal: 32,
    caps: { heavy: 2, check: 8 },
    capabilities: ["docker"],
    reading: { load1: 3.2, memAvailable: 21, pressure: "normal", swapUsed: 0, swapRate: { ins: 0, outs: 0 }, simsBooted: 0 },
    leases: [{ id: "01JF6Q03B6T2X9C4N8V1M7KHRD", kind: "check", label: "lint", holder: "backend@app", starting: false }],
  },
  {
    name: "laptop",
    role: "interactive",
    platform: "darwin",
    arch: "arm64",
    cores: 12,
    memTotal: 36,
    caps: { heavy: 1, check: 4 },
    capabilities: ["xcode"],
    reading: { load1: 4.1, memAvailable: 10, pressure: "normal", swapUsed: 0.4, swapRate: { ins: 0, outs: 0 }, simsBooted: 0 },
    leases: [agentLease],
  },
];

const LEASE_IDS = ["01JF6T4K9V2C8N3X7M1Q5B6RDW", "01JF6T4R3X7M9Q2V5C8N1K4BHE", "01JF6T5A8N1K4B7X3V9C2M6QTD", "01JF6T5H2V9C6N4X1M8K3Q7BWR", "01JF6T5P7K3X1M9V4C2N8Q6BDE"];

export type Step = {
  dispatch: Dispatch;
  evaluations: Evaluation[];
  /** The host that took the lease, or null for exit 75. */
  winner: string | null;
  lease: Lease | null;
  /** What `heijunka run` prints on stderr for this dispatch. */
  stderr: string[];
  /** The floor before this dispatch. */
  before: FloorHost[];
};

function plan(): Step[] {
  let hosts = structuredClone(HOSTS);
  return ORDER.map((dispatch, i) => {
    const before = hosts;
    const p = place(hosts, dispatch.job);
    if (!p.ok) return { dispatch, evaluations: p.evaluations, winner: null, lease: null, stderr: refusalLines(dispatch.job, p.evaluations, ORCHESTRATOR), before };
    const winner = p.evaluations.find((e) => e.host.name === p.host)!;
    const lease: Lease = { id: LEASE_IDS[i], kind: dispatch.job.kind, label: dispatch.job.label, holder: dispatch.job.holder, starting: true };
    hosts = hosts.map((h) => (h.name === p.host ? { ...h, leases: [...h.leases, lease] } : h));
    return { dispatch, evaluations: p.evaluations, winner: p.host, lease, stderr: [leaseLine(lease, p.host, winner.headroom, "14:32")], before };
  });
}

export const HOST_NAMES = HOSTS.map((h) => h.name);
export const STEPS: Step[] = plan();
export const REFUSAL: Step = STEPS[STEPS.length - 1];
