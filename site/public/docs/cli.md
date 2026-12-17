# CLI reference

Every command, the config layers, the dashboard and the background services.

Source: https://heijunka.ai/docs/cli

Every command is a short process that exits. Run `heijunka help` for the full list, including the optional scout, secrets and iMessage bridge.

## Placement and telemetry

```text
heijunka run [--kind heavy|sim|agent|check|dev] [--workload <name>] [--host auto|<name> | --lease <ref>]
             [--gate] [--landing] [--wait[=1h]] [--commit <rev> | --snapshot] [--warm-pool[=N]] [--needs a,b] -- <cmd>
```

Run one command on the host with room, then release the lease. Exits with the command's code, 75 when no host has room, or 69 when the command never started. The Placement page explains every flag: https://heijunka.ai/docs/placement.md

```text
heijunka hosts [--caps | --json | --names]
```

Each host's load, free memory, pressure, swap, leases, simulators, queues and capabilities, what it admits now, and the last hour of refusals. `--names` skips the probe.

```text
heijunka lease acquire [--kind <kind>] [--workload <name>] [--host auto|<name>] [--needs a,b] [--ttl 2h] [--label "..."] [--wait]
heijunka lease release <ref> | ls
```

Hold a slot for work that your own agents run, such as a unit of subagent work. It prints the host and the lease ref (`id@host`). Run under it with `heijunka run --lease <ref>`.

```text
heijunka metrics [--self] [--hours 24] [--json]
```

Host telemetry samples, run metrics, the warm-pool hit rate and AIMD governor state.

```text
heijunka diagnose [--hours 24] [--json]
```

Flags fleet skew, swap contention, kind mis-sizing, warm-pool starvation and runtime regressions.

```text
heijunka ui [--port 4820] [--host 127.0.0.1] [--open] [--install | --uninstall]
```

The live dashboard. See the `heijunka ui` section below.

## Orchestration, mail and contracts

| Command | Does |
| --- | --- |
| `heijunka chat [--harness <id>]` | Talk to the orchestrator in an interactive session on any harness, built-in or custom. |
| `heijunka orchestrate [--bind]` | Print the orchestrator context. `--bind` makes this session the orchestrator. `/orchestrate` runs it for you. |
| `heijunka send <to\|auto> "<text>" [--urgent] [--thread <id>]` | Send mail. |
| `heijunka send <to\|auto> --task --done-when "..." --evidence test-output,diff [--worktree \| --in-place] [--host auto\|<name>] "<brief>"` | Hand off a task with a contract. Write tasks get an independent verifier. `--host` places the task on the host with room first. |
| `heijunka inbox \| reply <id> "<text>" \| thread <id> \| status` | Read mail, answer in the same thread, show a thread, and list instances, sessions, tasks and unread threads. |
| `heijunka task ls \| show \| start \| complete \| fail` | Tasks and their contracts. |
| `heijunka verify <task> --verdict pass\|fail "<reasons>"` | Give the independent verdict on a task you verify. A write task closes only on a pass. |
| `heijunka program create \| ls \| show \| set \| workstream \| add \| rm \| land \| decide \| answer` | Programs: tasks grouped in workstreams, with landing events and the decisions that wait on you. |
| `heijunka report --program <name> [--html <file> \| --json \| --linear-md] [--remote <ssh-host>]...` | One progress page per program, or a Linear state block. `--remote` merges another host's state. |
| `heijunka ask \| answer <id> "<text>"` | Open questions from agents to you, and your answers. The asking agent resumes. |
| `heijunka role ls \| show \| set \| new \| rm \| approve \| install` | Manage roles. A new role needs your approval. |
| `heijunka memory ls \| read \| write \| forget \| promote \| proposals \| approve \| reject` | Manage the three memory layers and their proposals. |
| `heijunka route "<brief>" [--role r] [--json]` | Explain what the router would pick. It sends nothing. |

## Lifecycle and integrations

| Command | Does |
| --- | --- |
| `heijunka init [--yes] [--roles a,b] [--install]` | Set up config, starter roles, plugins, skills and this repository. Safe to run again. |
| `heijunka doctor [--probe] [--fleet] [--json]` | Check paths, harnesses, models, hook latency and config. `--fleet` checks every host. |
| `heijunka config show [--role <name>] [--project <dir>] [--json]` | Show the merged config and the layer that set each value. |
| `heijunka pstack status \| sync [--dry-run] [--force] \| install [--yes]` | The optional pstack layer. See pstack and /orchestrate: https://heijunka.ai/docs/harnesses.md |
| `heijunka watch [--once] [--install \| --uninstall]` | Retry stranded mail, clear stale locks, drain the queue, and step the AIMD governor. `--install` keeps it running. |
| `heijunka pin \| unpin \| attach <instance>` | Long-lived agents: a Claude Code background session, or Codex in tmux. |
| `heijunka schedule add <to> "<cron>" --brief "..." \| ls \| rm <id>` | Scheduled jobs that send mail on a five-field cron (macOS launchd). |
| `heijunka worktree ls \| prune` | Task worktrees. `prune` removes closed, clean ones. |
| `heijunka mcp` | The stdio MCP server: mail, task, program and placement tools. |
| `heijunka hook <event> --harness claude\|codex` | The hook entry point for `SessionStart`, `UserPromptSubmit`, `PostToolUse` and `Stop`. |
| `heijunka hook guard [--command "<cmd>"] [--dir <dir>] [--mode advise\|block] [--json]` | A PreToolUse command guard driven by the `heijunka.yml` workloads, gates and capabilities. |
| `heijunka audit --thread <id>` | Rebuild a thread's timeline from the append-only audit log. |
| `heijunka version` | Print the version. |

## Config layers

heijunka merges config from seven layers. A later layer wins.

1. Built-in defaults
2. `~/.config/heijunka/fleet.yaml`
3. `~/.config/heijunka/policy.yaml`
4. `~/.config/heijunka/local.yaml`
5. `~/.config/heijunka/roles/<role>.yaml` (roles only)
6. The project file: `heijunka.yml`, `heijunka.yaml`, `.heijunka.yml`, `.heijunka.yaml`, then the same two names under `.agents/heijunka/`
7. CLI flags and task fields

Objects merge deeply. Named lists merge item by item on their key: `hosts` and `workloads` by `name`, `queues` by `name`, `capabilities.rules` by `when`. Other lists and scalars replace. `fleet`, `policy` and `local` also read as `.yml`. Every value remembers the layer that set it, and `heijunka config show` prints both.

```yaml
# ~/.config/heijunka/local.yaml
# Only this machine: a bigger reserve on the shared workstation entry
hosts:
  - name: workstation
    limits: { mem_reserve_gib: 16 }
```

## heijunka ui

A local dashboard on `http://127.0.0.1:4820`. The server polls the fleet in one shared loop and streams snapshots over server-sent events, so every open tab shares one SSH mux.

| Key | View | Shows |
| --- | --- | --- |
| 1 | Graph | Hosts, repos, agents, tasks, leases, landing trains and mail as a live force graph |
| 2 | 3D Space | The same fleet in 3D: drag to orbit, scroll to zoom, click to inspect |
| 3 | Flow and Metrics | A Gantt of runs per host with warm-pool hits, plus telemetry samples and run metrics |
| 4 | Diagnose and Tune | The diagnose report, a refusal heatmap by caller and cause, AIMD governors and tune events |
| 5 | Work and Projects | Task briefs, branches and worktrees, registered agent sessions and live local CLI processes, by project |

Press `/` to filter hosts, agents, leases and tasks, and `P` to pause the stream. `--open` opens a browser.

## Background services

heijunka has no daemon you must run. A few commands can install a background job. Every label starts with `ai.heijunka.`, and heijunka refuses to manage any job outside that prefix.

| Label | Installed by | Runs on |
| --- | --- | --- |
| `ai.heijunka.watch` | `heijunka watch --install` | launchd (KeepAlive) or systemd --user |
| `ai.heijunka.ui` | `heijunka ui --install` | launchd or systemd --user |
| `ai.heijunka.schedule.<id>` | `heijunka schedule add` | launchd |
| `ai.heijunka.scout` | `heijunka scout schedule` | launchd |
| `ai.heijunka.bridge.*` | `heijunka bridge imessage install` | launchd |

On macOS the agents live in `~/Library/LaunchAgents`. On Linux the units live in `~/.config/systemd/user` as `heijunka-<name>.service`, for example `heijunka-watch.service`. `heijunka watch --install` on Linux also enables user linger, so the watcher keeps running after you log out of SSH.

## Environment

| Variable | Meaning |
| --- | --- |
| `HEIJUNKA_HOME` | One root for config and state, for tests and sandboxes |
| `HEIJUNKA_CONFIG_HOME` | Config root (default `~/.config/heijunka`) |
| `HEIJUNKA_STATE_HOME` | State root (default `~/.local/state/heijunka`) |
| `HEIJUNKA_HOST` | Force which fleet host this machine is |
| `HEIJUNKA_LEASE` | Set inside a run: a nested `heijunka run` of the same kind reuses it |
| `HEIJUNKA_SECRET_<NAME>` | A secret's value. It overrides the keychain item. |

Exit codes: `0` success, `75` no host has room now, `69` the command never started. A run passes through its command's own code.
