---
name: heijunka-memory
description: 'Save and recall heijunka memory: durable notes for a heijunka role, in three layers (your notes for this project, shared project memory, and role memory for every project). Use it when you learn a fact, a lesson, or a decision that a later run of your role needs; when your memory index lists an entry that the task needs; or when an entry should move to the project or role layer. Triggers: "remember this", "save a memory", "heijunka memory", "what do we know about".'
---

# heijunka-memory

Heijunka agents start each run with three memory indexes in the system prompt. An index lists one line per entry. Read an entry only when the task needs it.

## The three layers

| Layer | Who reads it | Who writes it | Where |
| --- | --- | --- | --- |
| `role_project` | Your role, in this project only | You, at once | `~/.config/heijunka/memory/projects/<project>/roles/<role>/` |
| `project` | Every role in this project | A proposal; the orchestrator approves | `<repo>/.agents/heijunka/memory/` (in git) |
| `role` | Your role, in every project | A proposal; the owner approves | `~/.config/heijunka/memory/roles/<role>/` |

Claude and Codex native memory stay on. Heijunka memory is the durable store for roles.

## Tools

| MCP tool | CLI | Does |
| --- | --- | --- |
| `memory_list` | `heijunka memory ls` | Lists your entries in all three layers. |
| `memory_read` | `heijunka memory read <name>` | Reads one entry. |
| `memory_write` | `heijunka memory write <name> --description "..." "<body>"` | Saves an entry in `role_project`. With `layer`, files a proposal. |
| `memory_promote` | `heijunka memory promote <name> --to project` | Proposes that an entry moves to a wider layer. |
| `memory_proposals` | `heijunka memory proposals` | Lists pending proposals. |
| `memory_decide` | `heijunka memory approve <id>` | Approves or rejects a proposal. |

## When to write

Write a memory when a later run needs the fact and cannot find it in the code or in git:

- A `fact`: "The staging database is `db-stg-2`."
- A `lesson`: "The e2e suite fails when port 8080 is busy. Use port 8090."
- A `decision`: "The owner chose Opus for the reviewer on 2026-10-12."
- A `reference`: "Deploy logs are in the `ops-deploys` dashboard."

Do not write what the repository already records: the code structure, the git history, or the docs.

## How to write

- Give the entry a short name: lowercase words joined by `-`.
- Write a one-line description that says when the entry is useful.
- Write the body in STE. Put the fact first. Add one line on why it matters.
- Update an entry with the same name. Do not write a second entry for one fact.
- Promote an entry when other roles or other projects need it.
