// Shared JSON contract between `heijunka ui` backend (src/ui/snapshot.ts, src/ui/server.ts)
// and the interactive dashboard frontend (src/ui/dashboard-html.ts).

import type { DiagnoseReport, RefusalSummary } from "../hosts/diagnose.ts";
import type { GovernorRow } from "../hosts/autotune.ts";
import type { HostSampleRow, LandqTrain, RunMetricRow, StaticChecksEntry, TuneEventRow } from "../hosts/telemetry.ts";

export type LeaseSummary = {
  id: string;
  kind: string;
  host: string;
  label: string | null;
  holder: string;
  task_id: string | null;
  acquired_at: number;
  expires_at: number;
  landing: boolean;
  gate: boolean;
  port: number | null;
};

export type FleetHostCard = {
  name: string;
  role: string;
  local: boolean;
  reachable: boolean;
  error: string | null;
  platform: string;
  arch: string;
  cores: number;
  load1: number;
  loadPerCore: number;
  memAvailGb: number;
  memTotalGb: number;
  swapGb: number;
  swapPagesS: number;
  pressure: string;
  simsBooted: number;
  queued: number;
  agentProcs: number;
  warmPool: { used: number; total: number; repos: number };
  capabilities: Record<string, boolean>;
  configuredCaps: Record<string, number>;
  governorCaps: Record<string, number>;
  admits: string[];
  leases: LeaseSummary[];
  landingWaits: number;
  topProcs: Array<{ pid: number; command: string; cpu: number; rssMb: number }>;
  samples: HostSampleRow[];
};

export type GraphNodeKind = "host" | "repo" | "coordinator" | "agent" | "swarm" | "task" | "lease" | "landq";
export type GraphNodeStatus = "active" | "working" | "waiting" | "landing" | "warn" | "critical" | "idle" | "done";

export type GraphNode = {
  id: string;
  kind: GraphNodeKind;
  label: string;
  sublabel?: string;
  host?: string;
  group?: string;
  status: GraphNodeStatus;
  weight: number;
  metrics?: Record<string, string | number>;
};

export type GraphEdgeKind = "mesh" | "lease" | "task" | "mail" | "landq" | "refusal" | "warm_pool";

export type GraphEdge = {
  id: string;
  source: string;
  target: string;
  kind: GraphEdgeKind;
  label?: string;
  active: boolean;
  status?: "ok" | "warn" | "error";
};

export type GanttItem = {
  id: string;
  host: string;
  kind: string;
  label: string;
  startTs: number;
  endTs: number;
  active: boolean;
  status: "running" | "ok" | "failed" | "landing";
  warmHit?: boolean;
  peakRssMb?: number | null;
  autoTunedReason?: string | null;
};

export type TaskSummary = {
  id: string;
  title: string;
  status: string;
  role: string;
  owner_id: string;
  verifier_id: string | null;
  harness: string | null;
  model: string | null;
  effort: string | null;
  project_key: string | null;
  project_slug: string;
  project_root: string | null;
  host: string | null;
  branch: string | null;
  worktree_path: string | null;
  brief: string;
  completion_condition: string;
  program: string | null;
  workstream: string | null;
  linear_ref: string | null;
  latest_update: { from: string; text: string; at: number } | null;
  created_at: number;
  updated_at: number;
};

export type InstanceSummary = {
  id: string;
  role: string;
  project_key: string;
  project_slug: string;
  project_root: string | null;
  harness: string;
  model: string | null;
  effort: string | null;
  cwd: string | null;
  branch: string | null;
  status: string;
  mode: string;
  alive: boolean;
  unread: number;
  active_task_id: string | null;
  active_task_title: string | null;
  latest_activity: string | null;
  last_seen: number;
};

export type LiveAgentProcess = {
  pid: number;
  harness: string;
  host: string;
  cwd: string | null;
  project: string;
  branch: string | null;
  instance_id: string | null;
  task_title: string | null;
};

export type CiRunSummary = {
  id: number;
  name: string;
  branch: string;
  status: string;
  conclusion: string;
  duration_s: number | null;
  created_at: string;
  url: string;
};

export type FleetDashboardSnapshot = {
  at: number;
  version: string;
  localHost: string;
  fleet: {
    hostsOnline: number;
    hostsTotal: number;
    totalCores: number;
    totalMemGb: number;
    availMemGb: number;
    totalAgents: number;
    activeLeases: number;
    refusalsLastHour: number;
    warmPoolHitRate: number | null;
  };
  hosts: FleetHostCard[];
  graph: {
    nodes: GraphNode[];
    edges: GraphEdge[];
  };
  gantt: GanttItem[];
  diagnose: DiagnoseReport;
  governors: GovernorRow[];
  tuneEvents: TuneEventRow[];
  refusals: RefusalSummary[];
  runMetrics: RunMetricRow[];
  landq: LandqTrain[];
  staticChecks: StaticChecksEntry[];
  tasks: TaskSummary[];
  instances: InstanceSummary[];
  liveAgents: LiveAgentProcess[];
  ciRuns: CiRunSummary[];
};
