// Ordered schema migrations. Append new entries; never edit a shipped one.

export const MIGRATIONS: { version: number; name: string; sql: string }[] = [
  {
    version: 1,
    name: "initial schema",
    sql: `
CREATE TABLE projects (
  key        TEXT PRIMARY KEY,
  slug       TEXT NOT NULL,
  root       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE instances (
  id                 TEXT PRIMARY KEY,
  role               TEXT NOT NULL,
  project_key        TEXT REFERENCES projects(key),
  n                  INTEGER NOT NULL DEFAULT 1,
  harness            TEXT NOT NULL,
  model              TEXT,
  effort             TEXT,
  mode               TEXT NOT NULL CHECK (mode IN ('ephemeral','pinned','adhoc')),
  status             TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle','running','waiting_user','dead')),
  pid                INTEGER,
  harness_session_id TEXT,
  pin_handle         TEXT,
  cwd                TEXT,
  isolation          TEXT,
  created_at         INTEGER NOT NULL,
  last_seen          INTEGER NOT NULL
);
CREATE INDEX instances_role_project ON instances(role, project_key);

CREATE TABLE threads (
  id              TEXT PRIMARY KEY,
  root_message_id TEXT,
  project_key     TEXT,
  hop_count       INTEGER NOT NULL DEFAULT 0,
  max_depth_seen  INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);

CREATE TABLE messages (
  id           TEXT PRIMARY KEY,
  thread_id    TEXT NOT NULL REFERENCES threads(id),
  parent_id    TEXT,
  from_id      TEXT NOT NULL,
  to_id        TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('task','message','reply','ask_user','answer','event','result','verdict')),
  subject      TEXT,
  body         TEXT NOT NULL,
  channel      TEXT,
  priority     TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal','urgent')),
  hop          INTEGER NOT NULL DEFAULT 0,
  depth        INTEGER NOT NULL DEFAULT 0,
  ste_findings TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX messages_thread ON messages(thread_id, created_at);

CREATE TABLE deliveries (
  message_id   TEXT NOT NULL REFERENCES messages(id),
  recipient_id TEXT NOT NULL,
  state        TEXT NOT NULL DEFAULT 'unread' CHECK (state IN ('unread','claimed','read','done')),
  claimed_by   TEXT,
  claimed_at   INTEGER,
  PRIMARY KEY (message_id, recipient_id)
);
CREATE INDEX deliveries_inbox ON deliveries(recipient_id, state);

CREATE TABLE tasks (
  id                   TEXT PRIMARY KEY,
  thread_id            TEXT NOT NULL REFERENCES threads(id),
  owner_id             TEXT NOT NULL,
  verifier_id          TEXT,
  brief                TEXT NOT NULL,
  completion_condition TEXT NOT NULL,
  evidence_required    TEXT NOT NULL DEFAULT '[]',
  evidence             TEXT NOT NULL DEFAULT '[]',
  status               TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','in_progress','awaiting_verification','closed','failed','escalated')),
  sandbox              TEXT,
  isolation            TEXT,
  worktree_path        TEXT,
  branch               TEXT,
  verdict              TEXT,
  created_at           INTEGER NOT NULL,
  closed_at            INTEGER
);

CREATE TABLE locks (
  instance_id TEXT PRIMARY KEY,
  pid         INTEGER NOT NULL,
  run_id      TEXT,
  acquired_at INTEGER NOT NULL
);

CREATE TABLE memory_proposals (
  id          TEXT PRIMARY KEY,
  layer       TEXT NOT NULL CHECK (layer IN ('role','project','role_project')),
  target_path TEXT NOT NULL,
  content     TEXT NOT NULL,
  source_task TEXT,
  proposed_by TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_by  TEXT,
  created_at  INTEGER NOT NULL
);

CREATE TABLE schedules (
  id         TEXT PRIMARY KEY,
  target     TEXT NOT NULL,
  cron       TEXT NOT NULL,
  brief      TEXT NOT NULL,
  plist_path TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE model_probes (
  harness    TEXT NOT NULL,
  model      TEXT NOT NULL,
  ok         INTEGER NOT NULL,
  detail     TEXT,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (harness, model)
);
`,
  },
  {
    version: 2,
    name: "session and pid lookups for hooks and the MCP server",
    sql: `
CREATE INDEX instances_session ON instances(harness, harness_session_id);
CREATE INDEX instances_pid ON instances(pid);
CREATE INDEX deliveries_claimer ON deliveries(recipient_id, claimed_by);
`,
  },
  {
    version: 3,
    name: "router cache and per-message route decisions",
    sql: `
CREATE TABLE router_cache (
  key        TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  output     TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
ALTER TABLE messages ADD COLUMN route TEXT;
`,
  },
  {
    version: 4,
    name: "task contract fields",
    sql: `
ALTER TABLE tasks ADD COLUMN project_key TEXT;
ALTER TABLE tasks ADD COLUMN requester_id TEXT;
ALTER TABLE tasks ADD COLUMN message_id TEXT;
ALTER TABLE tasks ADD COLUMN base_head TEXT;
ALTER TABLE tasks ADD COLUMN verified_head TEXT;
ALTER TABLE tasks ADD COLUMN summary TEXT;
ALTER TABLE tasks ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0;
CREATE INDEX tasks_status ON tasks(status);
CREATE INDEX tasks_owner ON tasks(owner_id, status);
`,
  },
  {
    version: 5,
    name: "spawn queue for the concurrency caps",
    sql: `
CREATE TABLE spawn_queue (
  instance_id TEXT PRIMARY KEY,
  harness     TEXT NOT NULL,
  reason      TEXT,
  enqueued_at INTEGER NOT NULL
);
`,
  },
  {
    version: 6,
    name: "imessage bridge",
    sql: `
CREATE TABLE bridge_cursors (
  bridge        TEXT NOT NULL,
  chat          TEXT NOT NULL,
  last_rowid    INTEGER NOT NULL DEFAULT 0,
  thread_id     TEXT,
  forward_since INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (bridge, chat)
);

CREATE TABLE bridge_forwards (
  bridge     TEXT NOT NULL,
  chat       TEXT NOT NULL,
  message_id TEXT NOT NULL,
  part       INTEGER NOT NULL,
  parts      INTEGER NOT NULL,
  state      TEXT NOT NULL CHECK (state IN ('sending','sent','failed')),
  attempts   INTEGER NOT NULL DEFAULT 0,
  text       TEXT NOT NULL,
  guid       TEXT,
  error      TEXT,
  created_at INTEGER NOT NULL,
  sent_at    INTEGER,
  PRIMARY KEY (bridge, chat, message_id, part)
);
CREATE INDEX bridge_forwards_guid ON bridge_forwards(guid);
CREATE INDEX messages_channel ON messages(channel, thread_id) WHERE channel IS NOT NULL;
`,
  },
  {
    version: 7,
    name: "scout signals",
    sql: `
CREATE TABLE scout_cursors (
  source     TEXT PRIMARY KEY,
  cursor     TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE scout_signals (
  id          TEXT PRIMARY KEY,
  source      TEXT NOT NULL,
  external_id TEXT NOT NULL,
  kind        TEXT NOT NULL,
  title       TEXT NOT NULL,
  url         TEXT,
  detail      TEXT,
  at          TEXT,
  batch_id    TEXT,
  created_at  INTEGER NOT NULL,
  UNIQUE (source, external_id)
);
CREATE INDEX scout_signals_batch ON scout_signals(batch_id);
`,
  },
  {
    version: 8,
    name: "programs and progress reports",
    sql: `
CREATE TABLE programs (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL UNIQUE,
  title              TEXT,
  goal               TEXT,
  integration_branch TEXT,
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','done','archived')),
  artifact_ref       TEXT,
  created_by         TEXT NOT NULL,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);

CREATE TABLE program_workstreams (
  id                 TEXT PRIMARY KEY,
  program_id         TEXT NOT NULL REFERENCES programs(id),
  name               TEXT NOT NULL,
  title              TEXT,
  position           INTEGER NOT NULL DEFAULT 0,
  integration_branch TEXT,
  created_at         INTEGER NOT NULL,
  UNIQUE (program_id, name)
);

CREATE TABLE program_tasks (
  program_id     TEXT NOT NULL REFERENCES programs(id),
  task_id        TEXT NOT NULL,
  workstream_id  TEXT REFERENCES program_workstreams(id),
  task_host      TEXT,
  added_by       TEXT NOT NULL,
  added_at       INTEGER NOT NULL,
  PRIMARY KEY (program_id, task_id)
);
CREATE INDEX program_tasks_task ON program_tasks(task_id);

CREATE TABLE task_landings (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL,
  state      TEXT NOT NULL CHECK (state IN ('built','reviewed','merged','dev','live')),
  undo       INTEGER NOT NULL DEFAULT 0,
  target     TEXT,
  ref        TEXT,
  note       TEXT,
  source     TEXT NOT NULL CHECK (source IN ('task','manual')),
  actor      TEXT NOT NULL,
  host       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX task_landings_task ON task_landings(task_id, state, id);

CREATE TABLE program_decisions (
  id            TEXT PRIMARY KEY,
  program_id    TEXT NOT NULL REFERENCES programs(id),
  workstream_id TEXT REFERENCES program_workstreams(id),
  task_id       TEXT,
  question      TEXT NOT NULL,
  recommended   TEXT,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','dropped')),
  answer        TEXT,
  asked_by      TEXT NOT NULL,
  answered_by   TEXT,
  message_id    TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  answered_at   INTEGER
);
CREATE INDEX program_decisions_open ON program_decisions(program_id, status);
CREATE UNIQUE INDEX program_decisions_message ON program_decisions(message_id, program_id) WHERE message_id IS NOT NULL;
`,
  },
  {
    version: 9,
    name: "linear targets for programs and tasks",
    sql: `
ALTER TABLE programs ADD COLUMN linear_ref TEXT;
ALTER TABLE program_tasks ADD COLUMN linear_ref TEXT;
`,
  },
  {
    version: 10,
    name: "compute leases",
    sql: `
CREATE TABLE leases (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('heavy','sim','agent')),
  host        TEXT NOT NULL,
  label       TEXT,
  holder      TEXT NOT NULL,
  task_id     TEXT,
  acquired_at INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX leases_kind ON leases(kind, expires_at);
CREATE INDEX leases_task ON leases(task_id);
`,
  },
  {
    version: 11,
    name: "placement refusals",
    sql: `
CREATE TABLE placement_refusals (
  id          TEXT PRIMARY KEY,
  at          INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  requester   TEXT NOT NULL,
  project_key TEXT,
  label       TEXT,
  hosts       TEXT NOT NULL,
  notified    TEXT NOT NULL DEFAULT '[]',
  notice_to   TEXT
);
CREATE INDEX placement_refusals_at ON placement_refusals(at);
`,
  },
  {
    version: 12,
    name: "landing leases",
    sql: `
ALTER TABLE leases ADD COLUMN landing INTEGER NOT NULL DEFAULT 0 CHECK (landing IN (0, 1));
CREATE TABLE landing_waits (
  holder     TEXT NOT NULL,
  label      TEXT NOT NULL,
  host       TEXT NOT NULL,
  since      INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (holder, label)
);
`,
  },
  {
    version: 13,
    name: "gate leases",
    sql: `
ALTER TABLE leases ADD COLUMN gate INTEGER NOT NULL DEFAULT 0 CHECK (gate IN (0, 1));
`,
  },
  {
    version: 14,
    name: "gate marks",
    sql: `
ALTER TABLE leases ADD COLUMN gate_until INTEGER;
`,
  },
  {
    version: 15,
    name: "gate holders",
    sql: `
ALTER TABLE leases ADD COLUMN gate_pid INTEGER;
ALTER TABLE leases ADD COLUMN gate_started TEXT;
`,
  },
  {
    version: 16,
    name: "check and dev lease kinds, custom workload costs, host exclusivity and dev ports",
    sql: `
CREATE TABLE leases_v16 (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('heavy','sim','agent','check','dev')),
  host         TEXT NOT NULL,
  label        TEXT,
  holder       TEXT NOT NULL,
  task_id      TEXT,
  acquired_at  INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  landing      INTEGER NOT NULL DEFAULT 0 CHECK (landing IN (0, 1)),
  gate         INTEGER NOT NULL DEFAULT 0 CHECK (gate IN (0, 1)),
  gate_until   INTEGER,
  gate_pid     INTEGER,
  gate_started TEXT,
  cost_cores   REAL,
  cost_mem_gib REAL,
  exclusive    TEXT,
  port         INTEGER
);
INSERT INTO leases_v16 (id, kind, host, label, holder, task_id, acquired_at, expires_at, landing, gate, gate_until, gate_pid, gate_started)
  SELECT id, kind, host, label, holder, task_id, acquired_at, expires_at, landing, gate, gate_until, gate_pid, gate_started FROM leases;
DROP TABLE leases;
ALTER TABLE leases_v16 RENAME TO leases;
CREATE INDEX leases_kind ON leases(kind, expires_at);
CREATE INDEX leases_task ON leases(task_id);
`,
  },
  {
    version: 17,
    name: "host telemetry samples, run metrics, AIMD governor and auto-tune events",
    sql: `
CREATE TABLE host_samples (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  ts               INTEGER NOT NULL,
  host             TEXT NOT NULL,
  load1            REAL NOT NULL,
  cores            INTEGER NOT NULL,
  mem_avail_gb     REAL NOT NULL,
  mem_total_gb     REAL NOT NULL,
  swap_gb          REAL NOT NULL,
  swap_pages_s     REAL NOT NULL DEFAULT 0,
  pressure         TEXT NOT NULL DEFAULT 'unknown',
  leases_heavy     INTEGER NOT NULL DEFAULT 0,
  leases_check     INTEGER NOT NULL DEFAULT 0,
  leases_sim       INTEGER NOT NULL DEFAULT 0,
  leases_agent     INTEGER NOT NULL DEFAULT 0,
  leases_dev       INTEGER NOT NULL DEFAULT 0,
  agent_procs      INTEGER NOT NULL DEFAULT 0,
  warm_slots_used  INTEGER NOT NULL DEFAULT 0,
  warm_slots_total INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX host_samples_ts ON host_samples(ts);
CREATE INDEX host_samples_host_ts ON host_samples(host, ts);

CREATE TABLE run_metrics (
  id                TEXT PRIMARY KEY,
  ts                INTEGER NOT NULL,
  host              TEXT NOT NULL,
  cmd_key           TEXT NOT NULL,
  cmd               TEXT NOT NULL,
  requested_kind    TEXT NOT NULL,
  effective_kind    TEXT NOT NULL,
  label             TEXT,
  wait_ms           INTEGER NOT NULL DEFAULT 0,
  install_ms        INTEGER NOT NULL DEFAULT 0,
  exec_ms           INTEGER NOT NULL DEFAULT 0,
  peak_rss_mb       REAL,
  peak_cpu_pct      REAL,
  exit_code         INTEGER NOT NULL DEFAULT 0,
  warm_hit          INTEGER NOT NULL DEFAULT 0,
  auto_tuned_reason TEXT
);
CREATE INDEX run_metrics_ts ON run_metrics(ts);
CREATE INDEX run_metrics_cmd_key ON run_metrics(cmd_key, ts);

CREATE TABLE host_governor (
  host                TEXT NOT NULL,
  kind                TEXT NOT NULL,
  dynamic_cap         INTEGER NOT NULL,
  max_cap             INTEGER NOT NULL,
  cooldown_until      INTEGER NOT NULL DEFAULT 0,
  clean_since         INTEGER NOT NULL DEFAULT 0,
  last_backoff_reason TEXT,
  updated_at          INTEGER NOT NULL,
  PRIMARY KEY (host, kind)
);

CREATE TABLE tune_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         INTEGER NOT NULL,
  host       TEXT NOT NULL,
  category   TEXT NOT NULL,
  action     TEXT NOT NULL,
  reason     TEXT NOT NULL,
  details    TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX tune_events_ts ON tune_events(ts);
`,
  },
];
