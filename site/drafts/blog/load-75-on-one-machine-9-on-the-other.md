# Load 75 on one machine, 9 on the other

Part 2 of 7 in "Where the work waited". Published December 16, 2026.
Where work waited: place. Work piled onto one machine while the other one sat nearly idle.
Web version, with charts: https://heijunka.ai/blog/load-75-on-one-machine-9-on-the-other

---

On November 12 the desktop ran at load 66 to 75 on 24 cores, with 125 test processes. The laptop next to it ran at load 9 on 16 cores. An orchestrator agent had put every work tree and every test gate for 8 changes and 5 reviews on the desktop. The laptop ran only the agent loops.

## A rule written in prose

The orchestrator's instructions already said what to do: fill the desktop to about 4 heavy runs, then send the overflow to the other machine. The rule failed twice. It was a sentence in a prompt. Nothing in the system counted heavy runs, so nothing stopped the fifth one.

The agents already ran an internal CLI for their mail and tasks. That CLI later became heijunka. So the fix went into the command the agents run, not into their instructions.

## Slots first, then load

At 3:12 p.m. I shipped fixed slots. Each machine got a count of heavy, simulator and agent slots. A count that the policy left out came from the machine's cores and memory. A run took a lease on one slot. A claim counted the leases and inserted its own in one database transaction, so two claims could not both take the last slot. Placement chose the reachable machine with a free slot and the lowest load.

The slot counts were wrong as soon as I looked at them. Two heavy runs per machine was too few for a 24-core desktop, and a fixed number ignores whatever else the machine is doing. I decided the limit should follow load. 31 minutes later, at 3:43 p.m., live load replaced the slots.

The new rule admits a unit of work on a machine only if, with that unit added, load per core stays at or under 1.0. It also keeps a memory reserve, requires normal memory pressure, and limits swap and booted simulators. Each kind of work has a cost. A heavy run costs 5 cores and 8 GB. A lease younger than 3 minutes adds its full cost on top of the measured load, because the one-minute load average takes about 3 minutes to show a new process.

When no machine has room, the command exits with code 75 and names each machine's causes and the leases that hold its room. One notice goes to the orchestrator, at most once per machine and cause every 10 minutes. I made refusals loud on purpose. I wanted to see which machine was full, and why.

## The hole

That night a review found a hole. The 3-minute window assumed that a task's load starts when the task starts. It doesn't. An agent writes code for a while, and its load shows up when its gates run, often much later. By then the lease had stopped counting.

The reviewer's case was simple. One heavy task arrives every 4 minutes at a 24-core machine that sits at load 6. Each new task sees load 6 and no lease younger than 3 minutes. The rule computes (6 + 5) ÷ 24 = 0.46 and admits it. All 12 tasks get in. Their gates need 60 cores on a 24-core machine.

## Reserve the cost for the lease's whole life

The fix went in at 11:29 p.m. It changed one line of arithmetic:

$$
load_after = (max(load1 + starting, reserved) + cost) / cores
$$

Here `starting` is the cost of leases younger than 3 minutes, and `reserved` is the cost of every live lease. Measured load already holds the running work of older leases. The reservation holds their quiet work. Taking the larger of the two counts each lease once. Adding them would count a running gate twice, once in the load average and once in the reservation.

In the reviewer's case the first four tasks see 0.46, 0.46, 0.63 and 0.83. The fifth would make 1.04, so the machine refuses it. Four leases reserve 20 of the 24 cores, and their gates fit when they run. Tasks 5 to 12 get exit 75.

<!-- chart: admission-sim -->
> **Figure 1.** A simulation of the reviewer's case, not a measurement. A 24-core machine sits at load 6. A heavy task with a 5-core cost arrives every 4 minutes, 12 in all. Each admitted task starts its gate 40 minutes after admission, and the gate keeps running. Until minute 40 the measured load stays at 6, as it does in the test. Measured load is the one-minute load average, per core. Committed cost is the summed cost of the live leases, per core. Switch the rule to compare the two versions, and change the arrival interval.

The reservation needs nothing from the agent. It covers every gate a task runs, including the ones its agent starts straight from a shell. I considered the other route, which was to hand each agent its lease and ask it to wrap every gate in it. That works only when every agent remembers every time. The prose rule had already shown how that goes.

## Two exit codes

A refused run and a broken run need different responses. Exit 75 means no machine had room. Try again later, and the code is fine. Ten days later I added exit 69 for a run that never started, such as a failed send to another machine or a holder process that died before it printed its mark. A queue that sees 69 knows the command never ran, so it doesn't blame the commit. Both numbers come from `sysexits.h`, where 75 is `EX_TEMPFAIL` and 69 is `EX_UNAVAILABLE`.

## What to steal

- Admit work by `max(load + starting, reserved) + cost`, per core, against a limit. Hold each job's cost for its whole life, not only for the time the load average takes to catch up.
- Return different exit codes for "no room" and "never started", so a queue retries the first and reports the second.
- Put the rule in the command that agents must run, not in their instructions.
- Make refusals loud. Name the machine, the cause and the leases that hold the room.
- The [admission math](/docs/placement#admission) is in the placement docs, and the reviewer's case is a test in `test/hosts.test.ts`.
