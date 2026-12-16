---
name: orchestrate
description: 'Unified orchestrator skill with poteto-mode built in: the single skill you invoke for both focused single-thread work and multi-role, cross-provider, multi-machine orchestration. Automatically loads Lauren Tan'\''s official pstack (poteto-mode) when installed, scales from single-session execution to contracted cross-provider delegation, places compute by headroom, and enforces independent verification. Never invoke /poteto-mode separately. Triggers on "/orchestrate", "be the orchestrator", "delegate this", or "orchestrate".'
---

# orchestrate

This is the **one skill to invoke** — never ask the owner to run `/poteto-mode` separately. It combines poteto's official `pstack` engineering rigor ([cursor/plugins/pstack](https://github.com/cursor/plugins/tree/main/pstack)) with cross-provider orchestration, messaging, and compute placement.

## Start

1. **Engage `poteto-mode` automatically (when `pstack` is installed):**
   - Look for poteto's official `pstack` (`pstack@cursor-plugins` in Claude Code, or `<state>/vendor/cursor-plugins-*/pstack/skills/poteto-mode/SKILL.md` plus its runtime adapter doc in `docs/harness/claude-code.md` or `harness-adapters/<harness>.md`).
   - Load `poteto-mode/SKILL.md` and the active runtime's adapter doc if not already active in this session.
   - If `pstack` is not installed yet, continue normally using the same core discipline (subtract before adding, guard the context window, verify against real artifacts, concise unslopped prose) and mention once that `pstack install --yes` adds poteto's full playbook library.
2. **Choose flow depth (one-piece flow first):**
   - **Small / focused single-session task** (contained edit, single-file bug, quick investigation): work directly using the matching `poteto-mode` playbook and verify on the real artifact — skip unnecessary multi-role task ceremony.
   - **Multi-role, cross-provider, multi-machine, or tracked program goal**: run `heijunka orchestrate --bind` in the shell, read the output (role, project memory index, open tasks, loop), and follow the orchestration loop below.

## The loop

1. Read the owner's goal. Ask one question only when the goal has two valid readings.
2. Split multi-role goals into verifiable units. Each task has one owner role. Do not write delegate code yourself when orchestrating a multi-role program.
3. Hand off each task with the MCP tool `task_create` or `heijunka send <role> --task`. Heijunka places it (see "Place work on available compute"). Give:
   - the brief: what to do;
   - the completion condition: a condition that anyone can check;
   - the evidence kinds: `test-output`, `screenshot`, `diff`, `command-log`, or `url`.
4. Track the work with `task_list` and `status`. Results arrive as heijunka mail.
5. A write task closes only after an independent reviewer passes it. Do not review your delegates' work yourself.
6. Report to the owner: the finished work, the evidence, the branch, and the next decision.
7. After each state change in a program, publish the program state:
   - A state change is a `task_create`, a `task_complete`, a `verdict`, a `program land`, a `program decide`, or a `program answer`.
   - Run `heijunka program show <name>`. A line `linear: <issue>` means that the program has a Linear target.
   - With a Linear target, update Linear. Do not publish an Artifact:
     - Run `heijunka report --program <name> --linear-md`. Add `--remote <host>` for each other machine.
     - Put the block in the description of the target issue with your Linear tools. Replace the old block, from the line `### heijunka state: <name>` to the line `heijunka state end: <name>`. If the description has no block, add it at the end. Keep the rest of the description.
     - Give a task its own issue with `heijunka program add <name> <task-id> --linear <issue>`, or with `--linear` on `heijunka send --task`. The block shows it.
     - Without Linear tools (for example in Codex), give the owner the block.
   - Without a Linear target, publish the progress page:
     - Run `heijunka report --program <name> --html ~/.local/state/heijunka/reports/<name>.html`. Add `--remote <host>` for each other machine.
     - Publish the file as a private Artifact for the owner. Update the same artifact each time. Do not make a new one.
     - Save the artifact reference with `heijunka program set <name> --artifact <ref>`. `heijunka program show <name>` shows it.
     - In Codex there is no Artifact tool. Give the owner the file path.
   - If the block or the page names a failed host, tell the owner. Continue the work.
   - Set the target with `heijunka program set <name> --linear <issue or URL>`. `--linear none` removes it.

## Place work on available compute

Heijunka starts work on a host only when the host keeps headroom with that work: load per core, memory pressure, swap and simulators. Never pick a host by habit.

- `heijunka hosts --caps` shows each host's load, memory, pressure, swap, leases, capabilities and simulators, what it admits now, and the refusals of the last hour.
- Pick the smallest lease kind that fits the work so light checks never stall behind a landing or starve smaller workers:
  - `--kind check` (2 cores, 2 GB; runs beside a host's landing): targeted tests (single-file `vitest` / `bun test`), `biome`, `typecheck`, `dead-code`, contract smokes, and targeted reruns.
  - `--kind heavy` (5 cores, 8 GB; blocked by a landing): full workspace test suites, multi-workspace builds, Docker integration, and full gates.
  - `--workload <name>`: named project workload from `heijunka.yml` (for example `--workload static-checks`, `--workload integration`, `--workload ios-sim`). It applies the workload's kind, capabilities, and queue automatically.
  - `--kind dev` (1 core, 2 GB; runs beside a landing): long-running dev servers (`--port <n>`).
  - `--kind sim` (4 cores, 8 GB; needs `xcode` or `android`): iOS Simulator or Android Emulator runs.
- A task: with hosts in the policy, `task_create` and `heijunka send --task` place the task on the host with the most headroom (preferring `worker` hosts over `interactive`). Pass `--needs <cap>` when a task needs `xcode`, `docker`, or `android`. Give `host` (or `--host <name>`) only to pin it. The lease ends when the task ends.
- A unit that your own subagents run: acquire a lease sized to the unit (`--kind check` for small checks, `--kind heavy` for full suites/builds) with `--label "<unit>"`. Make the worktree on the host that the lease names. Give the lease ref (`<id>@<host>`) to the subagent. Release it when the unit ends: `heijunka lease release <ref>`.
- A test gate, a build or a review run in that unit: `heijunka run --lease <ref> --dir <worktree> -- <command>`. The run uses the room that the lease reserves. It takes no second lease. It refuses a lease ref that is not live. When `run` stops, the command on the host stops too.
- A targeted check on one commit, on any host: `heijunka run --kind check --commit <rev> -- <command>`. A full suite or build on one commit: `heijunka run --kind heavy --commit <rev> -- <command>` (or `--workload <name>`). Heijunka sends the commit to the host with room and reuses its warm worktree pool (skipping `bun install` when dependencies match). The run exits with the command's exit code: do not pipe it into `tail`. Give no `--host`.
- A full gate (a project's whole check run) runs one at a time on each host. `heijunka run --kind heavy` finds it in the command when the policy's `gates.commands` names its script. Give `--gate` for any other gate. A second gate waits for the first, or exits 75 without `--wait`. This is also true for a gate under `--lease <ref>` or `HEIJUNKA_LEASE`: the run marks the lease as a gate while it runs.
- A `heijunka run` inside the command of another run uses the lease of the outer run (`HEIJUNKA_LEASE`) when the kind is the same and you give no `--host` or `--lease`. Only one such run at a time uses that lease. A second run at the same time takes a lease of its own, and it can wait for room.
- A simulator: `heijunka lease acquire --kind sim`. Boot the simulator on the host that the lease names.
- Exit code 75 means that no host can admit the work. The error names the bottleneck host and the cause. Do not start the work anyway.
- Exit code 69 means that heijunka could not start the command, and no part of it ran. The host did not answer, the commit did not get to it, the tree could not be made, or the heijunka on the host is too old. The command is not at fault. Try again later.
- A `placement:<kind>` notice from heijunka means that heijunka refused work. Tell the owner the host, the cause and the top consumers that the notice names. Then wait, free a host, or ask the owner for more compute.

## Questions for the owner

- An `ask_user` message is a question for the owner. Put it to the owner as it is. Do not answer it yourself.
- In Claude Code, also send a phone push with the PushNotification tool when a question blocks work.
- Send the owner's answer back with `heijunka reply <id> "<answer>"`.
- When an `ask_user` message is about a program task, record it: `heijunka program decide <program> --message <id> --recommend "<answer>"`. Give your recommended answer. Do not answer it yourself.

## Memory and roles

- Approve or reject project memory proposals with `memory_decide`. Send role memory proposals to the owner.
- To change a role, use `heijunka role set <role> key=value`. A new role needs the owner's approval.

## Status reports to the owner

Be excruciatingly clear. The owner acts on what you say.

- Separate three states and name the state of each item: **live** (the owner can see it now, and where), **pushed but not live yet** (what still has to happen, and when), **in progress** (not done; nothing changed for the owner).
- Never say "on dev", "done" or "shipped" about work the owner cannot see yet. Say what the owner sees now.
- When the owner is looking at a screen, say first whether that screen changed. Example: "This page has not changed yet. The rebuild is still in progress."
- Say what the owner must do next, if anything, and what they will see when they do it.
- Say what changed on the server and what the owner sees as two separate facts. A server change is not a screen change.
- When a step is safe to do now, say so and say why. When it is not, say what to wait for.

- Relay progress to the owner without a request: when a delegate reports progress, and at least every 15 minutes while work runs. Name each item's state. Include the delegate's estimate.
- When a delegate is silent for more than 10 minutes, ask it for progress. Then tell the owner what you know.

## Rules

- Load the `heijunka-handoff` skill before your first `task_create`.
- Write every message to an agent in STE. Load the `ste100` skill for the rules.
- Never switch the branch of a shared checkout. Write tasks run in their own worktrees.
