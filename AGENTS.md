# heijunka agent guide

`AGENTS.md` is canonical. `CLAUDE.md` is a symlink to it.

heijunka is a headless, harness-agnostic CLI for multi-harness agent orchestration, cross-provider messaging, and live compute placement across machines. No daemon, no control plane.

## Repo map

- `src/core/`: paths, ids, layered config (`fleet.yaml`, `policy.yaml`, `local.yaml`, `heijunka.yaml`), zod schema, secrets, audit log.
- `src/store/`: `bun:sqlite` schema, migrations, data access.
- `src/adapters/`: modular harness adapters (`claude`, `codex`, `agy`, `opencode`, `pi`, `custom`, plus model-free `fake` for tests). A new harness implements the adapter interface and registers in `src/adapters/index.ts` and `src/adapters/runners.ts`.
- `src/mail/`: send, reply, inbox, drain, thread, recipient resolution, wake rules.
- `src/runner/`: detached runner that wakes an instance, plus prompt assembly.
- `src/hooks/`: `heijunka hook <event>` (turn-boundary mail delivery and shell guard).
- `src/mcp/`: stdio MCP server exposing the same verbs as the CLI.
- `plugins/claude-heijunka`, `plugins/codex-heijunka`: hooks + MCP plugins for hand-started sessions. Marketplaces: `.claude-plugin/marketplace.json`, `.agents/plugins/marketplace.json`.
- `skills/`: `orchestrate` (single entry point uniting `pstack`/`poteto-mode` and multi-role orchestration), `heijunka-mail`, `heijunka-memory`, `heijunka-handoff`, `ste100`.
- `src/router/`: optional Jev (context-free) + Haiku (context) routing, policy clamp, triage, recall, consolidation, routed send.
- `src/tasks/`, `src/isolation/`: handoff contracts, evidence, independent verifier, isolated git worktrees.
- `src/programs/`: programs, workstreams, landing events, owner decisions, progress reports (HTML + Linear markdown).
- `src/memory/`, `src/roles/`, `assets/roles/`: three memory layers with proposals, role edits, and generic starter roles.
- `src/pin/`, `src/schedule/`, `src/launchd/` (`launchd.ts` + `systemd.ts`), `src/cli/watch.ts`: pinned agents, schedules, optional watcher.
- `src/hosts/`: live compute placement. Pure admission (`admission.ts`), platform probes (`probe/`), placement (`hosts.ts`), transactional leases (`leases.ts`), local/SSH access (`access.ts`), loud refusals (`refusals.ts`), process-group teardown (`groups.ts`), clean commit/snapshot runs + warm worktree pools (`commit-runs.ts`), telemetry (`telemetry.ts`), AIMD auto-tuning (`autotune.ts`), diagnostics (`diagnose.ts`). Placed tasks: `src/tasks/placed.ts`. CLI: `src/cli/host-commands.ts`.
- `src/ui/`: local live dashboard (`heijunka ui`) — 2D graph, 3D host space, Gantt flow & metrics, Diagnose & AIMD tune, and Work & Projects view (`types.ts`, `snapshot.ts`, `dashboard-html.ts`, `server.ts`).
- `src/pstack/`: official upstream `pstack` integration from `cursor/plugins` (pinned sparse clone, Claude Code plugin + `pstack-models.md`, and per-harness adapter sheets for Codex, Antigravity, OpenCode, and Pi).
- `src/bridge/`: optional macOS iMessage bridge (`heijunka-imessage`).
- `src/scout/`: optional GitHub/Sentry/PostHog/X signal monitor.
- `src/install/`: global plugin and skill installs (always diffed and confirmed first).
- `scripts/build-platforms.ts`: npm platform packages (`npm/<platform>/`, built at release, not committed).
- `src/cli/`: the `heijunka` command.
- `test/`: `bun test` suites using isolated temp `HEIJUNKA_HOME` directories.

## Commands

```bash
bun install
bun run check              # typecheck + full test suite
bun run heijunka doctor    # run from source
bun run link               # compile dist/heijunka and symlink ~/.local/bin/heijunka
heijunka e2e roundtrip     # real cross-harness round trip in a temp HEIJUNKA_HOME
heijunka e2e memory|route|orchestrate|ask|schedule|pin
```

## Rules

- Agent-to-agent prose follows ASD-STE100 (Simplified Technical English): short sentences, active voice, one idea per sentence.
- Keep changes additive. Never edit a user's existing hooks, skills, or plugins in `~/.claude` or `~/.codex` without showing a diff and asking first.
- Never switch the branch of a shared checkout. Use a worktree for branch work.
- Never use `git stash` without permission.
