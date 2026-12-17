# Harnesses

The built-in adapters, custom CLI adapters, pstack, mail, memory and task contracts.

Source: https://heijunka.ai/docs/harnesses

## Built-in adapters

Each adapter detects its CLI on PATH, probes a model with a one-line prompt, runs headless, and records the session id so the next turn resumes it. Every run writes its exact command, stdout and stderr to its run directory.

| Harness | Id | Headless run | Resume | Session id |
| --- | --- | --- | --- | --- |
| Claude Code | `claude` | `claude -p --output-format json` | `--resume` | Assigned up front with `--session-id` |
| Codex | `codex` | `codex exec --json` | `codex exec resume` | The `thread.started` event |
| Antigravity | `agy` | `agy -p --output-format json --mode auto\|plan` | `--resume` | `conversation_id` in the JSON result |
| OpenCode | `opencode` | `opencode run --format json` | `--session` | `sessionID` in the NDJSON stream |
| Pi | `pi` | `pi -p --mode json` | `--session` | `sessionId` in the NDJSON stream |

### Sandbox mapping

A role names one of three sandboxes. Each adapter maps it to its own flags.

| Role sandbox | Codex | Antigravity |
| --- | --- | --- |
| `read-only` | `-s read-only` | `--mode plan --sandbox` |
| `write` | `-s workspace-write` | `--mode auto` |
| `yolo` | `--dangerously-bypass-approvals-and-sandbox` | `--dangerously-skip-permissions` |

- Claude Code gets the system prompt through `--append-system-prompt-file` and heijunka's MCP server through `--mcp-config`.
- Codex gets heijunka's MCP server through `-c` overrides, so nothing in `~/.codex` changes. Its sandbox blocks writes to heijunka's state, so agents there send mail through MCP tools, which Codex runs outside the sandbox.
- Pi gets the system prompt through `--append-system-prompt` and the effort as a model suffix (`model:high`).
- Claude Code and Codex can also run pinned, as long-lived sessions. Codex sessions take injected turns.

## Custom CLI adapters

Any command-line agent can join the floor. Declare it under `adapters` in `policy.yaml`. Its key becomes a harness id that roles, profiles and `heijunka chat --harness` accept.

```yaml
# ~/.config/heijunka/policy.yaml
adapters:
  my-agent:
    command: my-agent-cli         # on PATH, or an absolute path
    args: ["run"]
    chat_args: ["chat"]           # optional: for heijunka chat
    prompt_mode: stdin            # stdin | arg
    system_prompt_flag: "--system-file"
    system_prompt_mode: file      # file | text
    model_flag: "--model"
    effort_flag: "--effort"
    resume_flag: "--session"
    output_format: jsonl          # text | json | jsonl
    result_field: result          # dotted paths work: data.text
    session_id_field: session_id
    version_args: ["--version"]
    env:
      MY_AGENT_TELEMETRY: "0"
```

`CustomAdapterSchema` fields:

| Field | Default | Meaning |
| --- | --- | --- |
| `command` | required | The executable. |
| `args` | `[]` | Arguments before the model, effort, resume and prompt flags. |
| `chat_args` | none | Arguments for an interactive `heijunka chat` session. |
| `prompt_mode` | `stdin` | Send the prompt on stdin, or as a trailing argument (`arg`). |
| `system_prompt_flag` | none | The flag for the system prompt. Without it, heijunka puts the system prompt in front of the prompt. |
| `system_prompt_mode` | `file` | Pass that flag a file path, or the text itself. |
| `model_flag`, `effort_flag` | none | Flags for the model id and the reasoning effort. |
| `resume_flag` | none | The flag that resumes a saved session id. Without it, the adapter cannot resume. |
| `output_format` | `text` | How to read stdout. With `jsonl`, every line is read and results join. |
| `result_field`, `session_id_field` | `result`, `session_id` | Where the answer and the session id are in JSON output. |
| `version_args` | `["--version"]` | How detection checks the CLI. |
| `env` | `{}` | Extra environment for every run. |

The schema is strict: an unknown key fails config validation. `heijunka doctor --probe` detects the adapter and asks its model for one word.

## pstack and /orchestrate

`/orchestrate` is the one skill you invoke. It loads poteto-mode from pstack (https://github.com/cursor/plugins/tree/main/pstack), Lauren Tan's (@poteto) engineering playbooks in `cursor/plugins`, when pstack is installed. Then it picks a depth:

- A focused task, such as a contained edit, a single bug or a quick investigation, runs in the session under the matching poteto-mode playbook.
- A multi-role, cross-provider or multi-machine goal runs `heijunka orchestrate --bind` and splits into contracted tasks that heijunka places on hosts with room.

```sh
heijunka pstack install           # show the steps
heijunka pstack install --yes     # run them
heijunka pstack status            # clone, plugin and skills state
heijunka pstack sync              # rewrite the model sheets from policy
```

1. Sparse-clone the reviewed pin of `https://github.com/cursor/plugins` (pstack v0.15.51, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`) into heijunka's state directory. Set `pstack.repo` and `pstack.ref` in policy to use another.
2. In Claude Code, add the pinned `cursor-plugins` marketplace and install the official `pstack@cursor-plugins` plugin.
3. For Codex, Antigravity, OpenCode and Pi, pair the upstream `pstack/skills/` with a short adapter doc that maps pstack's tools to that runtime.
4. Write a `pstack-models.md` sheet per runtime from your heijunka model policy, and set `pstack.enabled: true`.

heijunka never depends on pstack. Without it, `/orchestrate` keeps the same discipline and says once how to add it.

## Cross-provider mail

Agents on different harnesses talk through one SQLite store. `heijunka mcp` is a stdio MCP server with mail, task, program and placement tools. Hooks at turn boundaries (`SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`) deliver new mail into a running session. A message to an idle instance wakes it in a detached run.

```sh
heijunka send reviewer "Check the retry change on branch task/retry."
heijunka inbox
heijunka reply <message-id> "Done. Tests pass."
heijunka thread <id>
```

- Addresses: `<role>`, `<role>@<project>[#n]`, an instance id, `user`, or `auto` to let the router pick.
- Loops are bounded: 12 hops per thread and a spawn depth of 3. An overflow escalates to you instead of spinning.
- Agent mail follows ASD-STE100 Simplified Technical English, and heijunka lints it (`messaging.ste`: warn, block or off).
- Plugins for hand-started sessions: `plugins/claude-heijunka` and `plugins/codex-heijunka`. heijunka shows a diff and asks before it installs anything in `~/.claude` or `~/.codex`.

## Three memory layers

| Layer | Location | Who writes |
| --- | --- | --- |
| role | `~/.config/heijunka/memory/roles/<role>/` | Proposals; only you approve |
| project | `<repo>/.agents/heijunka/memory/` | Proposals; the orchestrator or you approve |
| role in a project | `~/.config/heijunka/memory/projects/<key>/roles/<role>/` | The agent, directly |

Each layer is Markdown files with a `MEMORY.md` index. The project layer lives in the repository, so it travels with the code. Entries are written in STE and linted like mail.

## Verified task contracts

A task is a contract. It names an owner role, a brief, a completion condition that anyone can check, and the evidence that proves it.

```sh
heijunka send backend --task \
  --done-when "bun test passes on a clean tree" \
  --evidence test-output,diff \
  --worktree \
  "Add retry with backoff to the webhook sender"

heijunka task ls
heijunka verify <task> --verdict pass "Tests pass; diff matches the brief."
```

- Evidence kinds: `test-output`, `screenshot`, `diff`, `command-log`, `url`.
- A write task runs in its own git worktree. heijunka never switches the branch of a shared checkout.
- A write task closes only after an independent verifier passes it: a fresh reviewer, never the owner, on the other harness when it can. A new commit after a pass needs a new verdict.
- States, in order: `open`, `in_progress`, `awaiting_verification`, `closed`. A fail goes back to work. Three fails escalate.
- With hosts in the policy, `--host auto` (the default for tasks) places the task on the host with the most headroom. Pass `--needs` for capabilities such as `xcode`, `docker` or `android`.
