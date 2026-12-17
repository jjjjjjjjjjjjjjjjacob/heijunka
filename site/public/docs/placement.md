# Placement

How a host admits or refuses work, and what heijunka does with each answer.

Source: https://heijunka.ai/docs/placement

## Admission math

Before a unit of work starts, heijunka probes every host it may use and asks one question per host: with this unit added, does the host stay inside its limits? Two sums of lease costs feed the answer.

- `starting`: the cost of live leases younger than 3 minutes. `load1` is a one-minute moving average, so their load does not show yet. After 3 minutes it shows about 95% of a steady load.
- `reserved`: the cost of every live lease. A task's gates run long after the task starts, so a quiet lease still holds its room.

```text
load_after = (max(load1 + starting.cores, reserved.cores) + cost.cores) / cores      must be <= load_per_core
mem_after  = mem_total - max(mem_used + starting.mem, reserved.mem) - cost.mem       must be >= mem_reserve

headroom = min(1 - load_after / load_per_core, (mem_after - mem_reserve) / (mem_total - mem_reserve))
score    = headroom + role_bias + 0.01 * priority
```

Measured use already holds the older leases' running work. The reservation holds their quiet work. Taking the larger of the two counts each lease once. Every admitted host gets a score, and the highest score wins. Ties keep the order of `fleet.yaml`.

### Role bias

`placement.role_weight` (default 0.15) moves background work off interactive machines. `--prefer worker|build|interactive|local|any`, or a workload's `prefer`, changes the table.

| Work | worker, build | interactive | general |
| --- | --- | --- | --- |
| heavy, check, gate | +0.15 | -0.15 | 0 |
| sim | +0.075 | -0.075 | 0 |
| agent, dev | +0.0375 | 0 | 0 |

### Default limits

Limits scale automatically with each host. Leave `limits`, `costs` and `caps` unset by default so live admission and the AIMD governor adapt to each machine's hardware without under-allocating or over-promising it. Override them per host only when you need to reserve headroom for unrelated workloads.

| Limit | Default | Refuses when |
| --- | --- | --- |
| `load_per_core` | 1.0 | load_after is above it |
| `mem_reserve_gib` | max(2 GiB, 10% of memory) | mem_after is below it |
| `pressure` | `normal` | the kernel reports a higher level |
| `swap_gib` | 25% of memory | swap is past it and pressure is not normal, or no rate is known yet |
| `swap_pages_per_s` | 64 | pages move faster, in either direction |
| `swap_growth_pages_per_s` | 1 | heavy or sim work, and pages go to swap this fast or faster |
| `sims` | max(1, floor(memory GiB / 16)) | a sim lease would pass it |

```yaml
# ~/.config/heijunka/fleet.yaml (optional overrides)
hosts:
  - name: workstation
    ssh: workstation
    # Omit limits, costs, and caps for automatic hardware sizing.
    # Set them only when reserving headroom for non-heijunka work:
    limits: { load_per_core: 1.25, mem_reserve_gib: 8 }
    costs:
      heavy: { cores: 6, mem_gib: 12 }
    caps: { heavy: 2 }
```

The landing-page simulator at https://heijunka.ai runs a port of `src/hosts/admission.ts` with these defaults.

## Default costs

A lease reserves its kind's cost from the moment it starts. Pick the smallest kind that fits the work.

| Kind | Cores | Memory | Use it for |
| --- | --- | --- | --- |
| `heavy` | 5 | 8 GiB | Full test suites, multi-workspace builds, Docker integration, full gates |
| `sim` | 4 | 8 GiB | An iOS Simulator or Android Emulator run |
| `check` | 2 | 2 GiB | Targeted tests, typecheck, lint, contract smokes |
| `agent` | 1 | 2 GiB | One agent loop |
| `dev` | 1 | 2 GiB | A long-running dev server (`--port <n>`) |

A workload's `cores` and `mem_gib` override its kind's cost. With `runs.auto_tune` on (the default), heijunka learns from run telemetry. A heavy command with at least 3 successful runs in 14 days, whose p90 stays under 2,560 MB RSS, 250% CPU and 2 minutes, runs as a check. A check whose p90 reaches 4,096 MB or 450% CPU gets a larger learned cost. Gates, landings, exclusive runs and sim workloads are never down-classified.

## Memory pressure: macOS and Linux

| Probe | macOS | Linux |
| --- | --- | --- |
| Pressure | `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warn, 4 critical | PSI, `/proc/pressure/memory` (kernel 4.20 or later): warn at `some avg10 >= 10`, critical at `full avg10 >= 5` |
| Available | `kern.memorystatus_level` | `MemAvailable` from `/proc/meminfo` |
| Swap pages | `vm_stat` Swapins and Swapouts | `/proc/vmstat` pswpin and pswpout |
| Simulators | Booted iOS simulators | Running Android emulators |

macOS keeps free pages low on purpose and fills memory with cache and compressed pages, so a free-page count says little. heijunka reads the level the kernel itself acts on. On Linux without PSI the level is `unknown`. That level does not refuse work by itself, but swap past its limit then refuses as if under pressure.

## Swap paging, not swap size

Swap that an earlier overload left behind is not a problem by itself. Active paging is. heijunka compares the swap page counters with a reading 1 to 2 minutes old and applies these rules in order:

1. Paging faster than 64 pages/s, in or out, refuses any work at any swap size. The host is short of memory now.
2. For heavy and sim work, 1 page/s or more written to swap refuses. Swap that grows below the paging rate still means memory is running out.
3. Swap past its limit refuses while pressure is not normal, and while no rate is known yet.
4. Leftover swap with no paging and normal pressure admits work.

The thresholds come from real hosts. An overloaded 64 GB build host paged 3,500 to 53,000 pages/s. The same host with 33.6 GB of leftover swap read 0 pages/s for a whole minute. 64 pages/s is 1 MiB a second with 16 KiB pages: far above the quiet reading, far below a real overload.

## Exit 75 and exit 69

| Exit | Means | Do |
| --- | --- | --- |
| 75 | No host can admit the work now (EX_TEMPFAIL). stderr names every host, every cause, and the leases there. | Wait (`--wait`), free a host, or route elsewhere. Never start the work anyway. |
| 69 | heijunka could not start the command, and no part of it ran (EX_UNAVAILABLE): the host did not answer, the commit did not reach it, the tree could not be made, or the heijunka there is too old. | The command is not at fault. Try again later. |
| other | The command's own exit code. | Do not pipe the run into `tail`, because that hides it. |

```text
$ heijunka run --kind heavy -- bun test        # stderr, exit 75
heijunka: no host can admit heavy work "bun test".
workstation: load 0.91 per core, 1.12 with this work (limit 1.00); 0.0 GB memory available with this work (reserve 6.4 GB); memory pressure warn (limit normal); paging 3512 pages/s (limit 64), with swap 9.4 GB in use; 2 heavy leases: bun test (backend@app), build:ios (mobile@app); 1 check lease: lint (reviewer@app)
linux-worker: 1.0 GB memory available with this work (reserve 3.2 GB); swap grows: 4.0 pages/s to swap (limit 1 for heavy and sim work), with swap 2.2 GB in use; 1 heavy lease: test:e2e (backend@app)
laptop: 3.0 GB memory available with this work (reserve 3.6 GB); 1 agent lease: orchestrator (orchestrator@app)
Heijunka told orchestrator@app. Try again later, or add --wait.
```

The orchestrator also gets a `placement:<kind>` notice, once per host and cause per 10 minutes. With `--wait`, the run prints which host holds it back, waits up to the given time, and starts on the first host with room.

## Full gates and landings

A full gate is a project's whole check run. Once it starts it fans out far past one heavy run's cost, so each host runs one gate at a time. A landing is a merge train's gates, and it goes first.

| Work | How to mark it | Waits for |
| --- | --- | --- |
| Full gate | `--gate`, a `gates.commands` name as a word in the command (`name:suite` counts), or a workload with `kind: gate` | Another gate or a landing on the host |
| Landing | `--landing --host <name>` | Memory pressure, swap, another landing, or a running gate. Not load, memory or caps. |
| Plain heavy | none | A landing that runs or waits on the host |
| check, agent, dev, sim | none | Nothing extra. They run beside a landing when headroom allows. |

A gate that runs under `--lease <ref>` or `HEIJUNKA_LEASE` marks that lease as a gate while it runs, so a second gate still waits. A workload with `exclusive: host` needs an idle host.

## Snapshots, commits and warm pools

- `--snapshot` commits your uncommitted edits through a temporary `GIT_INDEX_FILE`. Your index and working tree stay as they are. heijunka sends that commit to the host with room.
- `--commit <rev>` runs an existing commit, on any host.
- The run uses a warm worktree pool slot: `runs.warm_pool`, 2 per repository by default, 0 to turn it off, `--warm-pool=N` or `--no-warm-pool` per run. A slot keeps its dependencies. When the lockfile hash matches, heijunka skips the install.
- Lockfiles it knows: `bun.lock`, `bun.lockb`, `pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`. Each gets its own frozen install.
- `runs.snapshot` sets the default: `never` (or `false`), `always` (or `true`), or `remote` and `auto`, which snapshot only when a remote host wins. When this machine wins, the run uses your directory in place.

## Teardown through stdin

The command runs in its own process group under a holder process. The holder renews the lease while the command runs. It removes the tree and releases the lease only after every process group of the run is gone, so a lease never ends before its work.

The holder is always a child of `heijunka run`, here or at the far end of ssh, with a pipe on its stdin. If the caller dies or stops, even by `SIGKILL`, the pipe ends and the holder stops every group the same way a signal does. No orphaned test runners stay on a remote host.

A `heijunka run` inside another run's command reuses the outer lease (`HEIJUNKA_LEASE`) when the kind is the same and you give no `--host` or `--lease`. One nested run at a time uses it. A second takes a lease of its own.

## AIMD governor

`heijunka watch` steps a governor for each host's heavy and check caps (`runs.governor`, on by default). It works like TCP congestion control.

| Step | Rule |
| --- | --- |
| Stress | Swap paging above swap_pages_per_s, memory pressure warn or critical, or load per core above 1.25 times load_per_core |
| Decrease | Halve the dynamic cap (never below 1), then hold for a 5-minute cooldown |
| Increase | Add 1 after 15 minutes of clean samples, up to the host's hardware ceiling (or configured cap) |
| Ceiling | Without a configured cap: max(1, min(floor(cores * load_per_core / cost.cores), floor((mem_total - mem_reserve) / cost.mem))) |
| Zero-lease guard | No back-off while the host holds no placed leases. A lower cap cannot relieve load that placed work does not cause. |

`heijunka metrics` shows each governor's state. `heijunka diagnose` flags host skew, swap contention, kind mis-sizing, warm-pool starvation, runtime regressions and static `caps` or `limits.sims` overrides that over-promise or under-allocate a host.
