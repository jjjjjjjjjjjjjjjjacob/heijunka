// Built-in policy defaults: the lowest config layer.
// Override models, harnesses, adapters, and hosts in ~/.config/heijunka/policy.yaml or project heijunka.yml.

import { DEFAULT_SCOUT, type Policy } from "./schema.ts";

export const DEFAULT_POLICY: Policy = {
  models: {
    aliases: {
      opus: "claude-opus-5-5",
      fable: "claude-fable-5-2",
      haiku: "claude-haiku-5-5",
      astra: "gpt-6-astra",
      sol: "gpt-6-sol",
      luna: "gpt-6-luna",
    },
    default: { harness: "claude", model: "opus", effort: "high" },
    fable: "explicit_only",
    machine_control: { harness: "codex", model: "astra" },
    fallback: {
      astra: { model: "fable", effort: "same" },
      "sol@xhigh": { model: "opus", effort: "max" },
      "sol@high": { model: "opus", effort: "xhigh" },
      "sol@medium": { model: "opus", effort: "high" },
      "sol@low": { model: "opus", effort: "medium" },
      luna: { model: "opus", effort: "same" },
    },
  },
  router: {
    jev: { enabled: false, timeout_ms: 2000 },
    s1_model: "haiku",
    s1_timeout_ms: 20000,
    s1_enabled: true,
    triage: true,
    recall: true,
    consolidate: true,
    recall_max_files: 5,
    recall_inline_chars: 6000,
  },
  limits: { max_hops: 12, max_depth: 3, concurrency: { global: 6, claude: 4, codex: 4 } },
  messaging: { ste: "warn" },
  escalation: { inbox: true, macos_notify: true, push: true },
  // Empty means defaultWorktreeRoot (non-dot caches/var-tmp for default hub, <state home>/worktrees for isolated hubs).
  isolation: { worktree_root: "" },
  pstack: { enabled: false, manage_models_sheet: true },
  adapters: {},
  bridge: { imessage: { enabled: false, chat: "", project: "", marker: "◆ ", forward: "thread", poll_ms: 3000 } },
  runs: { auth_env_file: "", snapshot: false, warm_pool: 2, default_wait: "", extra_path: [], auto_tune: true, governor: true },
  workspace: {},
  placement: { role_weight: 0.15 },
  workloads: [],
  hosts: [],
  queues: [],
  gates: { commands: [] },
  capabilities: { checks: {}, rules: [] },
  scout: DEFAULT_SCOUT,
};
