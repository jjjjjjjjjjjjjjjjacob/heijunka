// zod schemas for policy.yaml, role files, and project heijunka.yaml.
// Harness ids stay open strings: a new harness is a new adapter, not a schema change.

import { z } from "zod";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const Effort = z.enum(EFFORTS);
export type Effort = z.infer<typeof Effort>;

const Name = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, "use lowercase letters, digits, - or _");

const IMESSAGE_DEFAULTS = { enabled: false, chat: "", project: "", marker: "◆ ", forward: "thread", poll_ms: 3000 } as const;
/** The scout's sources (sub-plan 14). Secrets come from `heijunka secret`, never from here. */
export const ScoutSchema = z.object({
  /** The repo whose orchestrator gets the briefs. Empty means the current directory. */
  project: z.string().default(""),
  /** A five-field cron for `heijunka scout schedule`. */
  schedule: z.string().default("*/30 * * * *"),
  github: z.object({ notifications: z.boolean().default(true), repos: z.array(z.string()).default([]) }).default({ notifications: true, repos: [] }),
  sentry: z
    .object({ host: z.string().default("https://sentry.io"), org: z.string().default(""), projects: z.array(z.string()).default([]) })
    .default({ host: "https://sentry.io", org: "", projects: [] }),
  posthog: z
    .object({ host: z.string().default("https://us.posthog.com"), project_id: z.string().default("") })
    .default({ host: "https://us.posthog.com", project_id: "" }),
  x: z.object({ user_id: z.string().default(""), username: z.string().default("") }).default({ user_id: "", username: "" }),
});
export type ScoutConfig = z.infer<typeof ScoutSchema>;

export const DEFAULT_SCOUT: ScoutConfig = {
  project: "",
  schedule: "*/30 * * * *",
  github: { notifications: true, repos: [] },
  sentry: { host: "https://sentry.io", org: "", projects: [] },
  posthog: { host: "https://us.posthog.com", project_id: "" },
  x: { user_id: "", username: "" },
};

/** What one unit of work of a kind adds to a host before its load shows. */
const CostSchema = z.object({ cores: z.number().nonnegative(), mem_gib: z.number().nonnegative() }).strict();
/** The headroom a host keeps after it admits work. A missing value comes from the host's own size (src/hosts/admission.ts). */
export const LimitsSchema = z
  .object({
    /** load1 per core after the admission. */
    load_per_core: z.number().positive().optional(),
    /** Memory that stays available after the admission. */
    mem_reserve_gib: z.number().nonnegative().optional(),
    /** The highest kernel memory pressure level that still admits work. */
    pressure: z.enum(["normal", "warn"]).optional(),
    /** Swap in use above this refuses work while memory pressure is not normal, the host pages to or from swap, or no paging rate is known yet (admission.ts). */
    swap_gib: z.number().nonnegative().optional(),
    /** Pages per second to or from swap above which swap is in active use: it refuses any work, at any swap size (admission.ts SWAP_PAGES_PER_S). */
    swap_pages_per_s: z.number().nonnegative().optional(),
    /** Pages written to swap per second at or above which swap grows: it refuses heavy and sim work (admission.ts SWAP_GROWTH_PAGES_PER_S). */
    swap_growth_pages_per_s: z.number().positive().optional(),
    /** Booted simulators after the admission. */
    sims: z.number().int().nonnegative().optional(),
  })
  .strict();
const KindMap = <T extends z.ZodTypeAny>(value: T) =>
  z
    .object({
      heavy: value.optional(),
      sim: value.optional(),
      agent: value.optional(),
      check: value.optional(),
      dev: value.optional(),
    })
    .strict();

export const HOST_ROLES = ["worker", "build", "interactive", "general"] as const;
export type HostRole = (typeof HOST_ROLES)[number];

export const HostMatchSchema = z
  .object({
    hostname: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
    os: z.enum(["darwin", "linux"]).optional(),
    arch: z.enum(["arm64", "x64"]).optional(),
  })
  .strict();
export type HostMatch = z.infer<typeof HostMatchSchema>;

/** One machine that runs agents, heavy runs and simulators. Admission reads its live load, memory and simulators. */
export const HostSchema = z
  .object({
    name: Name,
    /** The ssh alias. Null for this machine. No leading "-": ssh would read it as an option. */
    ssh: z
      .string()
      .regex(/^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/, "give an ssh alias")
      .nullable()
      .default(null),
    /** The command that runs heijunka there. Empty means ~/.local/bin/heijunka, then heijunka on PATH. */
    heijunka: z.string().default(""),
    limits: LimitsSchema.default({}),
    costs: KindMap(CostSchema).default({}),
    /** Optional hard caps: live leases of a kind. Unset means no cap. */
    caps: KindMap(z.number().int().nonnegative()).default({}),
    /** Hostnames that identify this machine in a shared fleet config. */
    hostnames: z.array(z.string().min(1)).optional(),
    /** Structured machine matcher for self-identification in a shared fleet config. */
    match: HostMatchSchema.optional(),
    /** Role of this host for placement affinity: worker/build preferred for background compute over interactive. */
    role: z.enum(HOST_ROLES).optional(),
    /** Optional placement priority bias (higher is preferred on comparable headroom). */
    priority: z.number().optional(),
    /** Static capability tags attached to this host (e.g. gpu, ios, android, docker). */
    tags: z.array(z.string().min(1)).optional(),
    /** Map from project slug, repo basename, or local prefix to this host's repository root path. */
    repo_roots: z.record(z.string(), z.string().min(1)).optional(),
  })
  .strict();
export type Host = z.infer<typeof HostSchema>;
export type HostLimits = z.infer<typeof LimitsSchema>;
export type HostCosts = Host["costs"];
export type HostCaps = Host["caps"];

export const WORKLOAD_KINDS = ["check", "heavy", "sim", "agent", "dev", "gate"] as const;
export type WorkloadKind = (typeof WORKLOAD_KINDS)[number];
export const SNAPSHOT_MODES = ["auto", "remote", "always", "never"] as const;
export type SnapshotMode = (typeof SNAPSHOT_MODES)[number];
export const PREFER_ROLES = ["worker", "build", "interactive", "local", "any"] as const;
export type PreferRole = (typeof PREFER_ROLES)[number];

/** First-class workload profile in heijunka.yml / policy.yaml. */
export const WorkloadSchema = z
  .object({
    name: Name,
    kind: z.enum(WORKLOAD_KINDS).default("heavy"),
    cores: z.number().nonnegative().optional(),
    mem_gib: z.number().nonnegative().optional(),
    exclusive: z.union([z.literal(false), z.enum(["gate", "host"])]).default(false),
    needs: z.array(z.string().min(1)).optional(),
    queue: z.string().min(1).optional(),
    match: z.array(z.string().min(1)).optional(),
    snapshot: z.enum(SNAPSHOT_MODES).optional(),
    wait: z.string().min(1).optional(),
    prefer: z.enum(PREFER_ROLES).optional(),
    port: z.number().int().positive().optional(),
  })
  .strict();
export type Workload = z.infer<typeof WorkloadSchema>;

/** Built-in capability names derived from host OS, architecture and role without shell checks. */
export const BUILTIN_CAPABILITY_NAMES = new Set<string>([
  "darwin",
  "macos",
  "linux",
  "arm64",
  "x64",
  "amd64",
  ...HOST_ROLES,
]);

/**
 * A directory of ticket files, one JSON file per run that holds or waits for a resource of this
 * machine. Not strict: an older build that reads a policy written for a newer one must still load
 * a queue entry with a field it does not know.
 */
const QueueSchema = z.object({ name: z.string().min(1), dir: z.string().min(1) });

/** Capability name to the shell command that proves it on a host: it exits 0 there, now. */
export const ChecksSchema = z.record(Name, z.string().min(1));
export type Checks = z.infer<typeof ChecksSchema>;

const CapabilitiesSchema = z
  .object({
    checks: ChecksSchema.default({}),
    /** A heavy or sim run whose command names `when` as a word (as gates.commands does) needs these checks' names. */
    rules: z.array(z.object({ when: z.string().min(1), needs: z.array(Name).min(1) }).strict()).default([]),
  })
  .refine(
    (c) => c.rules.every((r) => r.needs.every((n) => n in c.checks || BUILTIN_CAPABILITY_NAMES.has(n))),
    "every name a capabilities rule needs must be in capabilities.checks or built-in capabilities",
  );

export const CustomAdapterSchema = z
  .object({
    /** Executable name on PATH or absolute path. */
    command: z.string().min(1),
    /** Base arguments before model/effort/prompt flags (e.g. ["run"]). */
    args: z.array(z.string()).default([]),
    /** Optional args for interactive `chat` sessions. */
    chat_args: z.array(z.string()).optional(),
    /** How the prompt is passed: "stdin" (default) or trailing positional "arg". */
    prompt_mode: z.enum(["stdin", "arg"]).default("stdin"),
    /** Optional flag for system prompt text or file path. */
    system_prompt_flag: z.string().optional(),
    /** Whether system_prompt_flag expects a file path ("file") or inline text ("text"). */
    system_prompt_mode: z.enum(["file", "text"]).default("file"),
    /** Optional flag for model id (e.g. "--model"). */
    model_flag: z.string().optional(),
    /** Optional flag for reasoning effort (e.g. "--effort"). */
    effort_flag: z.string().optional(),
    /** Optional flag for resuming a saved session id. */
    resume_flag: z.string().optional(),
    /** Output parser: plain text ("text"), JSON object ("json"), or NDJSON stream ("jsonl"). */
    output_format: z.enum(["text", "json", "jsonl"]).default("text"),
    /** Field name for final response text when output_format is json/jsonl. */
    result_field: z.string().default("result"),
    /** Field name for session id when output_format is json/jsonl. */
    session_id_field: z.string().default("session_id"),
    /** Version check args (default ["--version"]). */
    version_args: z.array(z.string()).default(["--version"]),
    /** Extra environment variables for spawned runs. */
    env: z.record(z.string(), z.string()).default({}),
  })
  .strict();
export type CustomAdapterConfig = z.infer<typeof CustomAdapterSchema>;

const HostsSchema = z
  .array(HostSchema)
  .default([])
  .refine((hosts) => new Set(hosts.map((h) => h.name)).size === hosts.length, "host names must be unique")
  .refine((hosts) => hosts.filter((h) => h.ssh === null).length <= 1, "only one host can be this machine (ssh: null)");

export const PolicySchema = z.object({
  models: z.object({
    aliases: z.record(z.string(), z.string()),
    default: z.object({ harness: z.string(), model: z.string(), effort: Effort }),
    fable: z.enum(["explicit_only", "allowed"]),
    machine_control: z.object({ harness: z.string(), model: z.string() }),
    fallback: z.record(z.string(), z.object({ model: z.string(), effort: z.union([Effort, z.literal("same")]) })),
  }),
  router: z.object({
    jev: z.object({ enabled: z.boolean(), timeout_ms: z.number().int().positive() }),
    s1_model: z.string(),
    s1_timeout_ms: z.number().int().positive(),
    /** Haiku decisions on/off. Off means Jev plus role defaults. */
    s1_enabled: z.boolean(),
    triage: z.boolean(),
    recall: z.boolean(),
    consolidate: z.boolean(),
    recall_max_files: z.number().int().positive(),
    /** Recall inlines every entry without asking Haiku when the layers hold this many characters or fewer. */
    recall_inline_chars: z.number().int().nonnegative(),
  }),
  limits: z.object({
    max_hops: z.number().int().positive(),
    max_depth: z.number().int().positive(),
    concurrency: z.record(z.string(), z.number().int().positive()),
  }),
  messaging: z.object({ ste: z.enum(["warn", "block", "off"]) }),
  escalation: z.object({ inbox: z.boolean(), macos_notify: z.boolean(), push: z.boolean() }),
  isolation: z.object({ worktree_root: z.string() }),
  pstack: z
    .object({
      enabled: z.boolean().default(false),
      manage_models_sheet: z.boolean().default(true),
      /** Upstream repository (defaults to poteto's official cursor/plugins). */
      repo: z.string().optional(),
      /** Pinned commit SHA or ref (defaults to built-in reviewed pin). */
      ref: z.string().optional(),
    })
    .default({ enabled: false, manage_models_sheet: true }),
  /** Custom CLI harness adapters keyed by harness id. */
  adapters: z.record(Name, CustomAdapterSchema).default({}),
  /** Chat bridges. Each one is off until `heijunka bridge <name> setup` turns it on. */
  bridge: z
    .object({
      imessage: z
        .object({
          enabled: z.boolean().default(false),
          /** chat.chat_identifier in chat.db: a phone number, an email, or chat<digits> for a group. */
          chat: z.string().default(""),
          /** The project whose orchestrator gets the owner's texts. */
          project: z.string().default(""),
          /** Every outbound text starts with this. Inbound texts that start with it are skipped. */
          marker: z.string().default("◆ "),
          /** questions: ask_user only. thread: questions plus mail on the bridge thread. all: all mail to the owner. */
          forward: z.enum(["questions", "thread", "all"]).default("thread"),
          poll_ms: z.number().int().min(500).default(3000),
        })
        .default({ ...IMESSAGE_DEFAULTS }),
    })
    .default({ imessage: { ...IMESSAGE_DEFAULTS } }),
  scout: ScoutSchema.default(DEFAULT_SCOUT),
  /**
   * Woken runs. auth_env_file: a shell env file (for example ~/.envrc) that holds CLAUDE_CODE_OAUTH_TOKEN.
   * snapshot: false | "never" (off), true | "always" (always snapshot), "remote" | "auto" (snapshot only when remote host wins).
   * warm_pool: number of warm worktree slots per repo (default 2; 0 disables warm pool).
   * default_wait: default wait duration when --wait is omitted (empty means no wait).
   */
  runs: z
    .object({
      auth_env_file: z.string().default(""),
      snapshot: z.union([z.boolean(), z.enum(SNAPSHOT_MODES)]).default(false),
      warm_pool: z.union([z.boolean(), z.number().int().nonnegative()]).default(2),
      default_wait: z.string().default(""),
      /** Optional extra directories added to PATH for non-interactive SSH runs and tool detection. */
      extra_path: z.array(z.string().min(1)).default([]),
      /** Automatically right-size repeated workloads using learned RSS/CPU telemetry. */
      auto_tune: z.boolean().default(true),
      /** Automatically adjust per-host concurrency caps via AIMD when swap/pressure/load spike. */
      governor: z.boolean().default(true),
    })
    .default({ auth_env_file: "", snapshot: false, warm_pool: 2, default_wait: "", extra_path: [], auto_tune: true, governor: true }),
  /** Optional workspace settings (alias for warm_pool). */
  workspace: z
    .object({
      warm_pool: z.union([z.boolean(), z.number().int().nonnegative()]).optional(),
    })
    .default({}),
  /** Placement tuning: role_weight biases worker/build hosts over interactive hosts. */
  placement: z
    .object({
      role_weight: z.number().nonnegative().default(0.15),
    })
    .default({ role_weight: 0.15 }),
  /** First-class named workloads (also accepts a YAML mapping keyed by name, normalized in config.ts). */
  workloads: z
    .array(WorkloadSchema)
    .default([])
    .refine((items) => new Set(items.map((w) => w.name)).size === items.length, "workload names must be unique"),
  /** The machines that placement uses. Empty: no placement, and tasks open where they are sent. */
  hosts: HostsSchema,
  /** This machine's work queues (src/hosts/queues.ts). Each host reads the ones its own policy lists. */
  queues: z.array(QueueSchema).default([]),
  /**
   * Full gates (src/cli/host-commands.ts isGateCommand): the script names that make a heavy run a gate
   * without --gate, as a word anywhere in its command; `<name>:<suite>` counts too. A user policy or a
   * project's heijunka.yaml names its own. Empty: only --gate makes a gate.
   */
  gates: z.object({ commands: z.array(z.string().min(1)).default([]) }).default({ commands: [] }),
  /**
   * Live capabilities that placement asks for (src/hosts/hosts.ts checkHere): a run needs a name by
   * `--needs` or a rule, and only a host whose check of it passes now takes the run. The caller's
   * policy owns the checks and sends them to each host's probe, so no host needs its own copy.
   */
  capabilities: CapabilitiesSchema.default({ checks: {}, rules: [] }),
});
export type Policy = z.infer<typeof PolicySchema>;

export const ProfileSchema = z.object({
  harness: z.string(),
  model: z.string(),
  /** One level, or an inclusive [min, max] range the router may choose within. */
  effort: z.union([Effort, z.tuple([Effort, Effort])]),
  when: z.string().optional(),
});
export type Profile = z.infer<typeof ProfileSchema>;

export const RoleSchema = z.object({
  name: Name,
  job: z.string().min(1),
  voice: z.string().optional(),
  anti_jobs: z.array(z.string()),
  instructions: z.string().optional(),
  sandbox: z.enum(["read-only", "write", "yolo"]),
  isolation: z.enum(["worktree", "in-place"]),
  mode: z.enum(["ephemeral", "pinned"]).default("ephemeral"),
  profiles: z.array(ProfileSchema).min(1),
  skills: z.object({ primary: z.array(z.string()).default([]), deny: z.array(z.string()).default([]) }).default({
    primary: [],
    deny: [],
  }),
  consumers: z.array(z.string()).default([]),
  status: z.enum(["active", "pending"]).default("active"),
});
export type Role = z.infer<typeof RoleSchema>;

/** Project heijunka.yml / heijunka.yaml. Supports `policy:` + `roles:` or top-level policy keys. */
export const ProjectFileSchema = z
  .object({
    policy: z.record(z.string(), z.unknown()).optional(),
    roles: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  })
  .passthrough();
export type ProjectFile = z.infer<typeof ProjectFileSchema>;
