# heijunka

[![npm version](https://img.shields.io/npm/v/heijunka.svg)](https://www.npmjs.com/package/heijunka)
[![CI](https://github.com/jjjjjjjjjjjjjjjjacob/heijunka/actions/workflows/ci.yml/badge.svg)](https://github.com/jjjjjjjjjjjjjjjjacob/heijunka/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Production leveling for AI coding agents.**

`heijunka` is a headless, harness-agnostic CLI for multi-harness orchestration, cross-provider agent messaging, and live compute placement across your machines. No daemon, no control plane.

- **One-piece flow first, parallel lanes second:** Live load, kernel memory pressure, swap-paging rate, and transactional leases replace prose scheduling rules that agents ignore.
- **Modular harnesses:** Works out of the box with **Claude Code**, **Codex**, **Antigravity (`agy`)**, **OpenCode**, **Pi**, and any **custom CLI adapter** configured in `policy.yaml`.
- **Single `/orchestrate` entry point + official `pstack`:** Integrates directly with Lauren Tan's (`@poteto`) upstream [`cursor/plugins`](https://github.com/cursor/plugins) `pstack` playbooks so you invoke `/orchestrate` once—scaling smoothly from a focused single-thread task (`poteto-mode`) up to multi-provider, multi-machine orchestration.
- **Visible floor:** `heijunka ui` opens a local real-time dashboard showing live tasks, project & git branch context, active sessions, host headroom, Gantt flow, refusal causes, and AIMD governor state.

**Links:** [Website](https://heijunka.ai) · [Docs](https://heijunka.ai/docs) · [Compare & When to Use](https://heijunka.ai/docs/compare) · [FAQ](https://heijunka.ai/docs/faq) · [Engineering Blog](https://heijunka.ai/blog) · [For AI Agents (`llms.txt`)](https://heijunka.ai/llms.txt)

---

## Quickstart

The engine, CLI and full local dashboard run on your machines under the [MIT license](LICENSE). Scratchi is the cloud platform for Heijunka. Its separate proprietary hosting can display a project’s agents, tasks and handoffs when the Scratchi installation supports Heijunka sync.

```bash
# Run without installing globally, or install from npm (prebuilt @heijunka/* binaries; falls back to Bun if needed)
npx heijunka init
npm i -g heijunka
# or: bun add -g heijunka
# or: curl -fsSL https://heijunka.ai/install.sh | sh

# Or build from source
git clone https://github.com/jjjjjjjjjjjjjjjjacob/heijunka.git && cd heijunka
bun install
bun run link               # compiles dist/heijunka -> ~/.local/bin/heijunka

# Initialize config, starter roles, optional plugins/skills, and optional upstream pstack
heijunka init
heijunka doctor --probe    # inspect detected harnesses, hosts, and tools
heijunka chat              # start an interactive orchestrator session (--harness claude|codex|agy|opencode|pi|<custom>)
heijunka ui --open         # open the live localhost dashboard (http://127.0.0.1:4820)
```

To share progress, install a Scratchi CLI with Heijunka sync on your `PATH` and sign in to an installation that supports it. Your account needs write access to the destination project. Run these commands from the project’s Git checkout.

```bash
scratchi login --url ORIGIN
heijunka cloud connect PROJECT_ID --label "Workstation 1"
```

Connect runs in the foreground. In a bound checkout you can omit `PROJECT_ID`. Open the project’s Heijunka view in Scratchi to follow progress. The default stream contains project-scoped agent and task status with pseudonymous IDs. Add `--details` to include model names, task titles and update excerpts, or `--capacity` to include metrics from hosts working on the project. Ctrl-C stops the stream and keeps its last frame. Use `heijunka cloud status` to inspect sources and `heijunka cloud disconnect PROJECT_ID SOURCE_ID` to remove one permanently.

Inside an existing coding session, invoke `/orchestrate` instead of `heijunka chat`.

---

## When to use heijunka

Use `heijunka` when you run multiple coding agents across one or more machines and hit real floor constraints:

- **Parallel agents thrashing CPU, RAM, or swap** on a laptop while a desktop or Linux box sits idle.
- **Mixing harnesses** (for example, Claude Code for architecture/UI, Codex for bulk refactors/machine control, Antigravity for independent reviews) and wanting shared SQLite mail, git worktree isolation, and an independent verifier gate.
- **Heterogeneous hardware routing** — sending iOS Simulator runs to macOS (`--needs xcode`), Docker integration suites to Linux (`--needs docker`), and keeping your interactive laptop responsive.
- **Using `poteto-mode` (`pstack`) across runtimes** via one `/orchestrate` entry point.

| Approach | Cross-provider mail & verifier | Live multi-host CPU/RAM/swap admission | Zero daemon / local SQLite |
| --- | --- | --- | --- |
| **`heijunka`** | Yes (Claude, Codex, agy, OpenCode, Pi, custom YAML) | Yes (`exit 75` refusals, SSH snapshots, warm worktree pools) | Yes |
| **Python agent frameworks** (LangGraph, CrewAI) | SDK/API workflow graphs, not CLI coding harnesses | No host-level OS telemetry or SSH lease placement | App runtime |
| **Single-harness subagents** | One vendor / one host | No cross-machine headroom or swap paging guards | Session-bound |
| **DIY `tmux` / SSH scripts** | Ad-hoc files, no task contracts or verifier loop | Static host pinning; stale load/swap blind spots | Ad-hoc |

See the full breakdown at [heijunka.ai/docs/compare](https://heijunka.ai/docs/compare) and [heijunka.ai/docs/faq](https://heijunka.ai/docs/faq).

---

## Core Concepts

| Concept | What it is |
| --- | --- |
| **Compute Placement (`run`, `hosts`, `lease`)** | Places heavy builds, tests, simulators, and agent tasks on whichever host has live headroom—using `max(load1 + starting, reserved) + cost`, macOS `memorystatus` / Linux PSI, swap paging rate, live capability checks, full-gate serialization, landing priority, warm worktree pools, and clean snapshot runs over SSH. |
| **Harnesses & Adapters** | First-class adapters for `claude`, `codex`, `agy`, `opencode`, and `pi`, plus declarative custom CLI adapters under `adapters:` in `policy.yaml`. |
| **Roles & Contracts** | Persistent roles (`~/.config/heijunka/roles/<role>.yaml` + `.md`) and verified task contracts (owner, brief, done-when condition, required evidence, git worktree isolation, and independent verifier). |
| **Cross-Provider Mail & Memory** | SQLite-backed two-way messaging across harnesses via MCP (`heijunka mcp`), turn-boundary hooks, and detached wakeups, paired with three markdown memory layers (role, project, role × project). |
| **Upstream `pstack` & `/orchestrate`** | `heijunka pstack sync` pulls directly from `https://github.com/cursor/plugins`, installs official `pstack@cursor-plugins` for Claude Code, writes `pstack-models.md`, and generates compact per-harness adapter docs for non-Claude runtimes. `/orchestrate` automatically layers both. |
| **Dashboard (`heijunka ui`)** | 5 views over live SSE: **Graph**, **3D Space**, **Flow & Metrics**, **Diagnose & Tune**, and **Work & Projects** (human-readable task briefs, git branches, live sessions, and local CLI processes grouped by project). |

---

## Supported Harnesses

| Harness | Binary | Headless Run | Resume | Custom / Extensible |
| --- | --- | --- | --- | --- |
| **Claude Code** (`claude`) | `claude` | `claude -p --output-format json` | `--resume` | Hooks + MCP plugin (`plugins/claude-heijunka`) |
| **Codex** (`codex`) | `codex` | `codex exec --json` | `codex exec resume` | Hooks + MCP plugin (`plugins/codex-heijunka`) |
| **Antigravity** (`agy`) | `agy` | `agy -p --output-format json --mode auto\|plan` | `--resume` | Adapter doc + MCP |
| **OpenCode** (`opencode`) | `opencode` | `opencode run --format json` | `--session` | Adapter doc + CLI/MCP |
| **Pi** (`pi`) | `pi` | `pi -p --mode json` | `--session` | Adapter doc + CLI |
| **Custom CLI** (`adapters.<name>`) | Any command | Configured in `policy.yaml` | Optional `resume_flag` | `text`, `json`, or `jsonl` output parsing |

Example custom adapter in `~/.config/heijunka/policy.yaml`:

```yaml
adapters:
  my-agent:
    command: my-agent-cli
    args: ["run"]
    prompt_mode: stdin          # stdin | arg
    model_flag: "--model"
    effort_flag: "--effort"
    resume_flag: "--session"
    output_format: json         # text | json | jsonl
    session_id_field: session_id
    result_field: result
```

---

## Compute Placement & Multi-Machine Flow

List machines once in `~/.config/heijunka/fleet.yaml` (or `policy.yaml`). Every machine can share the same file—`heijunka` self-identifies the local host by hostname and talks to peers over SSH. Omit `caps` and `limits` by default: live admission and the AIMD governor size each machine automatically from its cores, usable RAM, memory pressure, and swap paging (add manual overrides only to reserve headroom for non-heijunka workloads).

```yaml
hosts:
  - name: workstation
    ssh: workstation
    role: worker
  - name: linux-box
    ssh: linux-box
    role: worker
    tags: [docker, linux]
  - name: laptop
    ssh: null
    role: interactive
```

### Key placement primitives

- **Live admission (`--host auto`):** Probes CPU load1, cores, available memory, kernel pressure (macOS `kern.memorystatus_vm_pressure_level` / Linux `/proc/pressure/memory`), swap paging rate (`vm_stat` / `/proc/vmstat`), and booted simulators. Stale leftover swap at `0 pages/s` does not block work; active paging (`>= 64 pages/s`) or swap growth (`>= 1 page/s` out) refuses heavy runs.
- **Loud refusals (`exit 75` / `exit 69`):** Refusals name every host and cause so callers wait (`--wait`) or route elsewhere instead of piling onto an overloaded box. `exit 69` means the run never started (unreachable host, missing directory, purged tree) without blaming the commit.
- **Snapshot & commit runs (`--snapshot`, `--commit <rev>`):** Snapshots uncommitted edits via a temporary `GIT_INDEX_FILE` (leaving your working tree untouched), pushes the commit to the target host, runs in a warm worktree pool (`runs.warm_pool`) or ephemeral clean tree, and tears down every child process group when stdin closes (even on `SIGKILL`).
- **Workloads, gates, and landings:** Define named `workloads:` in project `heijunka.yaml` (`check`, `heavy`, `gate`, `sim`, `dev`). Full gates (`--gate`) serialize one per host; landings (`--landing`) jump ahead of ordinary heavy work while lightweight `--kind check` runs keep flowing beside them.
- **Closed-loop auto-tuning & diagnostics:** `heijunka watch` runs an AIMD governor (deriving each host's natural ceiling from CPU cores and usable RAM, halving dynamic caps on genuine stress when placed work is active, and recovering `+1` after 15 clean minutes) and `heijunka diagnose` flags host skew, swap contention, kind mis-sizing, warm-pool misses, runtime regressions, and stale manual caps that over-promise or under-allocate hardware.

---

## Commands

```bash
# Placement, telemetry, diagnostics, and live UI
heijunka hosts [--caps | --json | --names]
heijunka run [--kind heavy|check|sim|dev|agent] [--workload <name>] [--host auto|<name>] [--gate] [--landing] [--snapshot | --commit <rev>] [--needs a,b] [--wait] -- <cmd>
heijunka lease acquire|release|ls
heijunka metrics [--self] [--hours 24] [--json]
heijunka diagnose [--hours 24] [--json]
heijunka ui [--port 4820] [--open] [--install|--uninstall]
heijunka cloud connect [PROJECT_ID] [--label NAME] [--port N] [--details] [--capacity] [--new-source] [--once]
heijunka cloud status [PROJECT_ID]
heijunka cloud disconnect PROJECT_ID SOURCE_ID

# Multi-agent orchestration, contracts, messaging, and memory
heijunka chat [--harness <name>]
heijunka send <to|auto> "<text>" [--urgent] [--task --done-when "..." --evidence test-output,diff]
heijunka inbox | reply <id> "<text>" | thread <id> | status
heijunka task ls|show|complete|fail
heijunka verify <task> --verdict pass|fail "<reasons>"
heijunka program create|ls|show|set|workstream|add|rm|land|decide|answer
heijunka report --program <name> --html <file> [--linear-md] [--remote <ssh-host>]...
heijunka role ls|show|set|new|rm|approve|install
heijunka memory ls|read|write|forget|promote|proposals|approve|reject
heijunka ask | answer <id> "<text>"

# Lifecycle, upstream pstack, optional integrations
heijunka pstack status|sync|install [--repo <url>] [--ref <sha>]
heijunka watch [--install|--uninstall]          # macOS launchd / Linux systemd --user
heijunka pin|unpin|attach <instance>
heijunka schedule add|ls|rm
heijunka doctor [--probe] [--fleet] | config show | audit --thread <id>
heijunka scout run|status|schedule; heijunka secret set|rm|ls <name>
heijunka bridge imessage setup|install|uninstall|status|run
```

---

## Guardrails

- **Bounded loops:** Max 12 hops per thread and spawn depth 3; overflows escalate instead of spinning.
- **Additive installs:** Never modifies your existing hooks, skills, or plugins without showing a diff and asking first.
- **Git safety:** Never switches the branch of a shared checkout; write tasks run in isolated worktrees.
- **Audit trail:** Append-only JSONL audit log at `~/.local/state/heijunka/audit/` (`heijunka audit`).

---

## Development

```bash
bun install
bun run check              # tsc --noEmit + full test suite (model-free fake harness)
bun run build && ./dist/heijunka version
bun run build:platforms    # compiled binaries for npm/<platform>/
```

Agent guide: [AGENTS.md](AGENTS.md) · Contributing: [CONTRIBUTING.md](CONTRIBUTING.md) · Security: [SECURITY.md](SECURITY.md) · Code of Conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) · License: [MIT](LICENSE).
