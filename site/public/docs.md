# Quickstart

Install heijunka, learn its model, and place your first run across two machines.

Source: https://heijunka.ai/docs

## Install

Run directly with `npx heijunka`, or install globally to put `heijunka` on your PATH.

```sh
npx heijunka init         # run without a global install
npm i -g heijunka
bun add -g heijunka
curl -fsSL https://heijunka.ai/install.sh | sh

heijunka version          # 0.1.1
```

- The unscoped `heijunka` package, which `npx heijunka` runs, pulls the matching prebuilt binary from `@heijunka/darwin-arm64`, `@heijunka/darwin-x64`, `@heijunka/linux-x64` or `@heijunka/linux-arm64`. npm installs only the one that matches your machine. On any other platform the launcher runs the bundled JavaScript on Bun 1.3 or later.
- The install script at https://heijunka.ai/install.sh downloads the matching binary from the latest GitHub release into `~/.local/bin`. With no release for your platform, it falls back to `bun add -g`, then `npm i -g`.
- From source: clone the repository, run `bun install`, then `bun run link`. That compiles `dist/heijunka` and links it into `~/.local/bin`.

## Mental model

Heijunka is the Toyota Production System term for production leveling: spread work evenly across the line instead of piling it on one station. heijunka applies it to coding agents. Six nouns cover the whole tool.

| Noun | What it is |
| --- | --- |
| Host | A machine in `fleet.yaml`. heijunka reads its live load, memory, pressure, swap and simulators when work starts, over SSH. |
| Lease | A slot of one kind (`heavy`, `check`, `sim`, `agent`, `dev`) on one host. It reserves that kind's cost for its whole life. |
| Run | `heijunka run` takes a lease, runs one command under it, and releases it when the command ends. |
| Role | A persistent agent definition, such as backend, reviewer or mobile. A role in a project is an instance, addressed as `role@project`. |
| Task | A contract handed to a role: a brief, a done-when condition, the evidence it needs, and an independent verifier. |
| Mail | A SQLite inbox that every harness reads and writes, through MCP and turn-boundary hooks. |

There is no daemon and no control plane. Each command is a short process: it reads your config, probes hosts over SSH, writes state to SQLite under `~/.local/state/heijunka`, and exits. `heijunka watch` is optional. It retries stranded mail and clears stale locks from launchd or systemd.

## First run

1. `heijunka init` detects your harnesses, writes `~/.config/heijunka/policy.yaml` with only the values you change, installs the starter roles, and scaffolds `.agents/heijunka/` in the current repository. It asks before it touches `~/.claude` or `~/.codex`, and it is safe to run again.
2. `heijunka doctor --probe` checks paths, harnesses, models, hooks and config. Add `--fleet` to check every host.
3. Start an orchestrator. Inside an existing Claude Code, Codex or other session, type `/orchestrate`. From a shell, run `heijunka chat`. Add `--harness codex`, `agy`, `opencode`, `pi` or a custom adapter id to pick the harness.
4. `heijunka ui --open` opens the floor at `http://127.0.0.1:4820`.

## fleet.yaml: the machines

List your machines once. Every machine can share the same file: heijunka finds itself by `hostnames` or `match`, treats that entry as local, and reaches the others over SSH. Omit `caps` and `limits` by default so live admission and the AIMD governor scale each host automatically from its cores, usable RAM, pressure and swap paging.

```yaml
# ~/.config/heijunka/fleet.yaml
hosts:
  - name: workstation
    ssh: workstation              # an alias from ~/.ssh/config
    hostnames: [workstation.local]
    role: worker
  - name: linux-worker
    ssh: linux-worker
    match: { os: linux, arch: x64 }
    role: worker
    tags: [docker, linux]
  - name: laptop
    ssh: laptop
    hostnames: [laptop.local]
    role: interactive             # placement prefers workers for background work
```

| Field | Meaning |
| --- | --- |
| `name` | Lowercase letters, digits, `-` or `_`. Unique in the fleet. |
| `ssh` | The SSH alias, or `null` for this machine. At most one host can be `null`. |
| `hostnames`, `match` | How a shared file finds the local host. `HEIJUNKA_HOST` overrides both. |
| `role` | `worker`, `build`, `interactive` or `general`. Role weight 0.15 biases placement. |
| `caps` | Optional hard caps on live leases per kind. Leave unset so live admission and the AIMD governor size the host dynamically; add caps only to reserve headroom for unrelated workloads. |
| `limits`, `costs` | Optional overrides for default limits and per-kind costs. Leave unset by default. See Placement: https://heijunka.ai/docs/placement.md |
| `tags`, `priority`, `repo_roots` | Static capabilities, a tie-break bias, and where each repository lives on that host. |

## heijunka.yaml: the project

A project file names its workloads, its full gates and the capabilities its commands need. heijunka reads the first of `heijunka.yml`, `heijunka.yaml`, `.heijunka.yml` and `.heijunka.yaml` at the repository root, then the same two names under `.agents/heijunka/`.

```yaml
# heijunka.yaml
gates:
  commands: [check]               # "bun run check" is a full gate

capabilities:
  checks:
    xcode: xcodebuild -version    # passes when it exits 0 on that host, now
    docker: docker info
  rules:
    - { when: xcodebuild, needs: [xcode] }

workloads:
  unit:
    kind: check
    match: ["test:unit"]
  e2e:
    kind: heavy
    cores: 6
    mem_gib: 10
    needs: [docker]
    match: ["test:e2e"]
  ios:
    kind: sim
    needs: [xcode]
```

Now place work. A command that matches a workload pattern takes that workload's kind, cost and needs.

```sh
heijunka hosts --caps                  # what every host admits now
heijunka run -- bun run test:unit      # workload "unit": a check
heijunka run -- bun run test:e2e       # workload "e2e": heavy, only on a host with docker
heijunka run --workload ios -- xcodebuild test -scheme App
```

A run with no room exits 75 and names the bottleneck on every host. Add `--wait`, or `--wait=30m`, to wait for the first host with room.

## Where files live

| Path | Holds |
| --- | --- |
| `~/.config/heijunka/fleet.yaml` | Hosts. Shared across machines. |
| `~/.config/heijunka/policy.yaml` | Models, router, limits, adapters, pstack, runs, workloads. |
| `~/.config/heijunka/local.yaml` | Per-machine overrides that you do not share. |
| `~/.config/heijunka/roles/` | One `<role>.yaml` plus `<role>.md` per role. |
| `~/.local/state/heijunka/` | SQLite state, run directories, and the append-only JSONL audit log. |

`HEIJUNKA_CONFIG_HOME` and `HEIJUNKA_STATE_HOME` move each root. `HEIJUNKA_HOME` moves both, for tests and sandboxes. See the config layers in the CLI reference for precedence: https://heijunka.ai/docs/cli.md
