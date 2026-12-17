// Where heijunka fits. /docs/compare, the landing page and public/docs/compare.md all come from
// these lists. Text in backticks renders as code.

export const USE_WHEN: string[] = [
  "You run two or more coding agents at once, and their test suites, builds or simulators compete for one machine's memory.",
  "You have a second machine, such as a Linux server or a Mac mini, that you reach over SSH.",
  "Agents on different providers hand work to each other: Claude Code to Codex, or Codex to Pi.",
  "Some work needs a capability that only one host has: Docker on Linux, or Xcode and iOS simulators on macOS.",
  "You want each write task to close only after an independent verifier passes it.",
  "You want no daemon, no account and no hosted control plane.",
];

export const SKIP_WHEN: string[] = [
  "You run one agent at a time, and the machine never runs short of memory.",
  "You build an agent product in code, with its own tools and state. An agent framework fits that job.",
  "You need to run untrusted code. heijunka adds no sandbox, so use a container, a VM or a hosted sandbox.",
  "You need Windows hosts. The host probes support macOS and Linux only.",
  "You need a shared, multi-user control plane or a hosted dashboard. heijunka is local and SSH today.",
  "You want to replace the required CI checks on pull requests. Keep cloud CI for the merge decision.",
];

export const MATRIX = {
  head: ["", "heijunka", "Agent frameworks", "DIY scripts", "Single-provider subagents", "Cloud CI and sandboxes"],
  rows: [
    ["What you write", "YAML config and shell commands", "A program, mostly in Python", "Shell scripts that you maintain", "Prompts and agent files in one harness", "Workflow files per repository"],
    [
      "Agents it runs",
      "Claude Code, Codex, Antigravity, OpenCode, Pi, and any CLI agent through a YAML adapter",
      "Agents that your code builds on model APIs",
      "Any CLI",
      "That harness's own agents and models",
      "Any command in a job",
    ],
    ["Messages across providers", "One SQLite inbox, MCP tools and hooks", "Inside one program", "Build it yourself", "Inside one harness", "None"],
    ["Where work runs", "Your Macs and Linux hosts, over SSH", "The process that runs the program", "Wherever your scripts reach", "The machine that runs the session", "The provider's runners"],
    [
      "Check before work starts",
      "Load, memory, kernel memory pressure, swap paging and simulators on every host",
      "Not in scope",
      "Only what you script",
      "No host check",
      "The job waits for a free runner",
    ],
    ["When the caller dies", "A stdin pipe stops every process group, also after SIGKILL", "Not in scope", "A trap runs, but SIGKILL skips it", "Tied to the session", "The provider ends the job"],
    ["Isolation", "None beyond your SSH user and the harness sandbox flags", "Your process", "None", "The harness sandbox", "A fresh VM or container per job"],
    ["Cost", "Free, MIT license, on machines you own", "Open-source libraries plus model API use", "Your time", "The harness plan or API use", "Per minute, or self-hosted runners"],
  ],
};

export type Alternative = { id: string; name: string; examples: string; pick: string[]; differs: string[]; both: string };

export const ALTERNATIVES: Alternative[] = [
  {
    id: "frameworks",
    name: "Agent graph frameworks",
    examples: "LangGraph, CrewAI, AutoGen",
    pick: [
      "Pick a framework when you build an agent product: a support bot, a research pipeline, or an app feature that calls a model.",
      "The graph, the tools and the state live in your code, and the framework calls the model APIs.",
    ],
    differs: [
      "heijunka is not a library. It runs the coding-agent CLIs that you already use, as subprocesses, and decides on which machine their heavy commands run.",
      "Its roles, mail and task contracts are YAML, Markdown and SQLite. You write no orchestration code.",
    ],
    both: "The tests and builds of a framework project can run under `heijunka run` like any other command.",
  },
  {
    id: "diy",
    name: "tmux, git worktree and SSH scripts",
    examples: "a tmux pane per agent, a worktree per branch, ssh in a loop",
    pick: [
      "Scripts are enough when one person runs a few agents on one machine and knows its limits.",
      "A tmux pane per agent and a git worktree per branch cost nothing and hide nothing.",
    ],
    differs: [
      "A script does not see that two agents started a full test suite at the same moment. heijunka admits each run against live load, memory, pressure and swap, and each host runs one full gate at a time.",
      "A remote test runner can outlive a killed caller. The heijunka holder stops every process group of the run when its stdin pipe ends.",
      "A fresh worktree reinstalls dependencies on every run. heijunka's warm pool slots skip the install when the dependency hash matches.",
    ],
    both: "heijunka keeps the parts that work: git worktrees, your SSH aliases and your shell.",
  },
  {
    id: "subagents",
    name: "Single-provider subagents",
    examples: "Claude Code subagents and agent teams, Codex subagents",
    pick: [
      "Pick native subagents for work that stays inside one harness on one machine: a parallel code search, a focused review, or a small refactor.",
      "They start fast and share the session's context and permissions.",
    ],
    differs: [
      "heijunka adds what one harness does not have: mail to an agent on another provider, a verifier on the other harness, and placement on another machine.",
      "A native subagent does not check host memory before it starts a build. A heijunka lease does.",
    ],
    both: "`/orchestrate` keeps focused work in the session. When subagent work runs heavy commands, `heijunka lease acquire` holds a slot on the host with room, and `heijunka run --lease <ref>` runs under it.",
  },
  {
    id: "cloud",
    name: "Cloud CI and hosted sandboxes",
    examples: "GitHub Actions, hosted remote sandboxes",
    pick: [
      "Pick cloud CI for the check of record: required status checks on pull requests, release builds, and work that must start from a clean machine.",
      "Pick a hosted sandbox for untrusted code, or for an agent that needs a throwaway machine.",
    ],
    differs: [
      "heijunka runs on machines that you already own, before code reaches CI. It serves the inner loop of an agent: tests, builds and simulator runs.",
      "A heijunka run reuses a warm worktree on a known host. A cloud job usually starts on a fresh runner and restores its caches.",
    ],
    both: "Use heijunka for the inner loop and cloud CI for the merge decision.",
  },
];
