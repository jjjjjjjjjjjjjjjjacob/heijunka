#!/usr/bin/env bun
// heijunka CLI entry point.

// Commands import their modules lazily. Hooks call heijunka on every prompt and tool call, so the
// hot path must not load zod, yaml or the adapters.

import { flagString, parseArgs } from "./args.ts";

const VERSION = "0.1.2";

const HELP = `heijunka ${VERSION}: multi-harness orchestration, cross-provider messaging, and live compute placement

Usage:
  heijunka send <to> "<text>" [--subject s] [--urgent] [--kind task|message] [--thread id] [--new-thread] [--no-wake]
                                            Send mail. <to> is <role>, <role>@<project>[#n], an instance id, or user
  heijunka send <to|auto> --task --done-when "..." --evidence test-output,diff [--worktree|--in-place]
                [--program <name>] [--workstream <name>] [--linear <issue>] [--host auto|<name>] "<brief>"
                                            Hand off a task with a contract (write tasks get a verifier);
                                            --host places it on the host with room first
  heijunka hosts [--caps | --json | --names] [--dir <dir>]
                                            Each host's load, free memory, leases, simulators, queues and capabilities (--names: no probe)
  heijunka metrics [--self] [--hours 24] [--dir <dir>] [--json]
                                            Host telemetry samples, run metrics, warm-pool hit rate, and AIMD governor state
  heijunka diagnose [--hours 24] [--dir <dir>] [--json]
                                            Diagnose fleet skew, swap contention, kind mis-sizing, warm-pool starvation and regressions
  heijunka ui [--port 4820] [--host 127.0.0.1] [--open] [--install|--uninstall]
                                            Live localhost dashboard (Obsidian force graph, 3D fleet space, Gantt flow, telemetry)
  heijunka cloud connect|status|disconnect      Share project progress with Scratchi (heijunka cloud help for options)
  heijunka lease acquire [--kind heavy|sim|agent|check|dev] [--workload <name>] [--host auto|<name>] [--needs a,b] [--port <n>] [--ttl 2h] [--label "..."] [--wait]
                                            Hold a slot on the host with room; prints the host and the lease id
  heijunka lease release <id> | ls              End a lease; list the live leases on every host
  heijunka run [--kind heavy|sim|agent|check|dev] [--workload <name>] [--host auto|<name> | --lease <ref>] [--gate] [--landing] [--wait[=1h]] [--commit <rev> | --snapshot] [--warm-pool[=N]] [--needs a,b] [--in-queue] [--dir <dir>] -- <command>
                                            Run one command on the host with room, then release (--lease <ref> runs under that lease;
                                            --gate serializes full gates; --landing prioritizes merge trains; --wait waits for room;
                                            --commit / --snapshot run in a pooled or clean worktree; --workload uses heijunka.yml profiles;
                                            --needs takes only a host whose built-in and live capability checks pass)
  heijunka task ls|show|start|complete|fail     Tasks and their contracts (heijunka task for details)
  heijunka program create|ls|show|set|workstream|add|rm|land|decide|answer
                                            Programs: tasks in workstreams, landing events, owner decisions
  heijunka report --program <name> [--html <file> | --json | --linear-md] [--remote <ssh-host>]...
                                            One progress page per program, or a Linear state block; --remote merges another host's hub
  heijunka verify <task> --verdict pass|fail "<reasons>"
  heijunka worktree ls|prune                    Task worktrees (prune removes closed, clean ones)
  heijunka pin|unpin|attach <instance>          Long-lived agents: Claude --bg session or Codex in tmux
  heijunka watch [--once] [--install|--uninstall]
                                            Retry stranded mail, clear stale locks, drain the queue
  heijunka schedule add <to> "<cron>" --brief "..." | ls | rm <id>
                                            Scheduled jobs that send mail
  heijunka bridge imessage setup|install|uninstall|status|run
                                            Text the orchestrator from your phone (optional macOS bridge)
  heijunka scout run [--source s] [--dry-run] [--json] | status | schedule ["<cron>"] | unschedule
                                            Fetch GitHub, Sentry, PostHog and X signal; the scout briefs the orchestrator
  heijunka secret set <name> | rm <name> | ls   Secrets in the OS keychain or env (set reads stdin; ls shows names only)
  heijunka chat [--harness <id>]                Talk to the orchestrator in an interactive session
  heijunka orchestrate [--bind]                 Print the orchestrator context; --bind makes this session the orchestrator
  heijunka reply <message-id> "<text>"          Reply in the same thread, to the sender
  heijunka inbox [--all] [--claim] [--as <id>]  Show your mail (--claim marks it read)
  heijunka thread <id>                          Show a thread
  heijunka status [--all] [--json]              Instances, sessions, tasks, threads with unread mail
  heijunka ask                                  Open questions for you from agents
  heijunka answer <question-id> "<text>"        Answer a question; the asking agent resumes
  heijunka audit --thread <id>                  Rebuild a thread's timeline from the audit log
  heijunka spawn <role>[@project][#n] [--brief "<task>"]
                                            Create or wake an instance
  heijunka route "<brief>" [--role r] [--json]  Explain what the router picks (sends nothing)
  heijunka route --eval [file]                  Run the routing evaluation set
  heijunka pstack status|sync|install           Optional pstack layer (models sheet follows heijunka policy)
  heijunka init [--yes] [--roles a,b] [--install]
                                            Set up config, starter roles, plugins, skills and this repo
  heijunka role ls|show|set|new|rm|approve|install
                                            Manage roles (heijunka role for details)
  heijunka memory ls|read|write|forget|promote|proposals|approve|reject
                                            Manage the three memory layers (heijunka memory for details)
  heijunka hook <event> --harness claude|codex  Hook entry point (SessionStart, UserPromptSubmit, PostToolUse, Stop)
  heijunka hook guard [--command "<cmd>"] [--dir <dir>] [--mode advise|block] [--json]
                                            Dynamic PreToolUse command guard driven by heijunka.yml workloads, gates and capabilities
  heijunka mcp                                  Stdio MCP server with mail, task, program and compute-placement tools
  heijunka e2e roundtrip [--keep]               Real Claude <-> Codex round trip in a temp HEIJUNKA_HOME
  heijunka doctor [--fleet] [--probe] [--dir <dir>] [--json]
                                            Check paths, harnesses, models, Jev, hook latency, config (--fleet checks all hosts)
  heijunka config show [--role <name>] [--project <dir>] [--json]
                                            Show the merged config and the layer that set each value
  heijunka version

Environment:
  HEIJUNKA_HOME           Root for both config and state (tests, sandboxes)
  HEIJUNKA_CONFIG_HOME    Config root (default ~/.config/heijunka)
  HEIJUNKA_STATE_HOME     State root (default ~/.local/state/heijunka)
  HEIJUNKA_SECRET_<NAME>  A secret's value; overrides the keychain item
`;

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(HELP);
      return 0;
    case "version":
    case "--version":
      process.stdout.write(`${VERSION}\n`);
      return 0;
    case "doctor": {
      const { formatDoctor, formatFleetDoctor, runDoctor, runFleetDoctor } = await import("./doctor.ts");
      const args = parseArgs(rest, ["dir"]);
      if (args.flags.fleet) {
        const report = await runFleetDoctor({ cwd: flagString(args, "dir"), version: VERSION });
        process.stdout.write(args.flags.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatFleetDoctor(report)}\n`);
        return report.ok ? 0 : 1;
      }
      const report = await runDoctor({ probe: Boolean(args.flags.probe), cwd: flagString(args, "dir") });
      process.stdout.write(args.flags.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatDoctor(report)}\n`);
      return 0;
    }
    case "config":
      return configCommand(rest);
    case "role":
      return (await import("./role-commands.ts")).roleCommand(rest);
    case "memory":
      return (await import("./memory-commands.ts")).memoryCommand(rest);
    case "route":
      return (await import("./route-commands.ts")).routeCommand(rest);
    case "pstack":
      return (await import("./pstack-commands.ts")).pstackCommand(rest);
    case "init":
      return (await import("./init.ts")).initCommand(rest);
    case "hook": {
      const { hookMain } = await import("../hooks/hook.ts");
      return hookMain(rest);
    }
    case "send":
      if (rest.includes("--task")) return (await import("./task-commands.ts")).sendTaskCommand(rest.filter((a) => a !== "--task"));
      return (await import("./mail-commands.ts")).sendCommand(rest);
    case "ask":
      return (await import("./mail-commands.ts")).askCommand(rest);
    case "answer":
      return (await import("./mail-commands.ts")).answerCommand(rest);
    case "audit":
      return (await import("./mail-commands.ts")).auditCommand(rest);
    case "pin":
    case "unpin":
    case "attach":
      return (await import("./pin-commands.ts")).pinCommand(command, rest);
    case "watch":
      return (await import("./watch.ts")).watchCommand(rest);
    case "bridge":
      return (await import("./bridge-commands.ts")).bridgeCommand(rest);
    case "schedule":
      return (await import("./schedule-commands.ts")).scheduleCommand(rest);
    case "scout":
      return (await import("./scout-commands.ts")).scoutCommand(rest);
    case "secret":
      return (await import("./secret-commands.ts")).secretCommand(rest);
    case "task":
      return (await import("./task-commands.ts")).taskCommand(rest);
    case "program":
      return (await import("./program-commands.ts")).programCommand(rest);
    case "hosts":
      return (await import("./host-commands.ts")).hostsCommand(rest);
    case "metrics":
      return (await import("./host-commands.ts")).metricsCommand(rest);
    case "diagnose":
      return (await import("./host-commands.ts")).diagnoseCommand(rest);
    case "cloud":
      return (await import("./cloud.ts")).cloudCommand(rest);
    case "ui":
      return (await import("../ui/server.ts")).uiCommand(rest, VERSION);
    case "lease":
      return (await import("./host-commands.ts")).leaseCommand(rest);
    case "run":
      return (await import("./host-commands.ts")).runCommand(rest);
    case "report":
      return (await import("./program-commands.ts")).reportCommand(rest);
    case "verify":
      return (await import("./task-commands.ts")).verifyCommand(rest);
    case "worktree":
      return (await import("./task-commands.ts")).worktreeCommand(rest);
    case "orchestrate":
      return (await import("./chat.ts")).orchestrateCommand(rest);
    case "chat":
      return (await import("./chat.ts")).chatCommand(rest);
    case "reply":
      return (await import("./mail-commands.ts")).replyCommand(rest);
    case "inbox":
      return (await import("./mail-commands.ts")).inboxCommand(rest);
    case "thread":
      return (await import("./mail-commands.ts")).threadCommand(rest);
    case "status":
      return (await import("./mail-commands.ts")).statusCommand(rest);
    case "spawn":
      return (await import("./mail-commands.ts")).spawnCommand(rest);
    case "__run":
      return (await import("./mail-commands.ts")).runCommand(rest);
    case "mcp": {
      const { mcpMain } = await import("../mcp/server.ts");
      return mcpMain();
    }
    case "e2e": {
      const { e2eCommand } = await import("./e2e.ts");
      return e2eCommand(rest);
    }
    case "__inbox-bench": {
      // Hidden: the work an empty-inbox drain hook does. Used by `heijunka doctor`.
      const { paths } = await import("../core/paths.ts");
      const { openDb } = await import("../store/db.ts");
      const { countUnread } = await import("../store/repo.ts");
      const db = openDb(paths().db);
      countUnread(db, "doctor@bench");
      db.close();
      return 0;
    }
    default:
      process.stderr.write(`heijunka: unknown command "${command}". Run \`heijunka help\`.\n`);
      return 2;
  }
}

async function configCommand(argv: string[]): Promise<number> {
  const { explain, loadPolicy, loadRole } = await import("../core/config.ts");
  const { resolveProject } = await import("../core/paths.ts");
  const args = parseArgs(argv, ["role", "project"]);
  const [sub] = args.positional;
  if (sub !== "show") {
    process.stderr.write("heijunka config: use `heijunka config show [--role <name>] [--project <dir>] [--json]`\n");
    return 2;
  }
  const project = resolveProject(flagString(args, "project") ?? process.cwd());
  const role = flagString(args, "role");
  const resolved = role ? loadRole(role, { project }) : loadPolicy({ project });
  if (args.flags.json) {
    process.stdout.write(`${JSON.stringify(resolved, null, 2)}\n`);
  } else {
    process.stdout.write(`# ${role ? `role ${role}` : "policy"} for project ${project.key}\n`);
    process.stdout.write(`${explain(resolved).join("\n")}\n`);
  }
  return 0;
}

async function flushAndExit(code: number): Promise<never> {
  await Promise.race([
    Promise.all([
      new Promise<void>((resolve) => {
        try {
          if (!process.stdout.writableFinished) process.stdout.write("", () => resolve());
          else resolve();
        } catch {
          resolve();
        }
      }),
      new Promise<void>((resolve) => {
        try {
          if (!process.stderr.writableFinished) process.stderr.write("", () => resolve());
          else resolve();
        } catch {
          resolve();
        }
      }),
    ]),
    new Promise<void>((resolve) => setTimeout(resolve, 2000)),
  ]);
  process.exit(code);
}

main(process.argv.slice(2))
  .then((code) => flushAndExit(code))
  .catch((error) => {
    if ((error as Error)?.name === "NoRoomError") {
      process.stderr.write(`heijunka: ${(error as Error).message}\n`);
      process.exit(75);
    }
    if (["ConfigError", "MailError", "MemoryError", "RoleError", "TaskError", "PinError", "ScheduleError", "BridgeError", "ScoutError", "SecretError", "ProgramError", "HostError", "UnsupportedPlatform"].includes((error as Error)?.name)) {
      const findings = (error as { findings?: { rule: string; message: string; excerpt: string }[] }).findings ?? [];
      process.stderr.write(`heijunka: ${error.message}\n`);
      for (const f of findings) process.stderr.write(`- [${f.rule}] ${f.message} -> "${f.excerpt}"\n`);
      process.exit(1);
    }
    // A Codex sandbox makes heijunka's store read-only. Say what works instead of a stack trace.
    if (/readonly database|attempt to write a readonly/i.test(String((error as Error)?.message))) {
      process.stderr.write("heijunka: the heijunka store is read-only here (a Codex sandbox). Use the heijunka MCP tools instead: reply, send, task_complete.\n");
      process.exit(1);
    }
    process.stderr.write(`heijunka: ${(error as Error).stack ?? error}\n`);
    process.exit(1);
  });

