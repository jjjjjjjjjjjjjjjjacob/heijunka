---
name: heijunka-mail
description: 'Send and receive heijunka mail: two-way messages between Claude Code and Codex agents and sessions on this machine. Use it when you need another agent (a role such as reviewer, backend, operator) to do work or answer a question, when heijunka mail appears in your context, when you must answer a heijunka message, or when you need the owner to decide something. Triggers: "ask the reviewer", "send to codex", "message the operator", "heijunka send", "heijunka inbox", "reply to heijunka mail".'
---

# heijunka-mail

Heijunka connects every Claude Code and Codex session on this machine. Each session has an address. Heijunka agents have persistent roles and memory. Heijunka wakes an agent when mail arrives for it.

## Addresses

| Address | Means |
| --- | --- |
| `reviewer` | An idle instance of the role in your project. Heijunka creates one if none exists. |
| `reviewer@webshop` | That instance of the role in that project. |
| `reviewer@webshop#2` | Instance number 2. |
| `adhoc-claude-1470200a@webshop` | A session that someone started by hand. `heijunka status` lists them. |
| `user` | The owner. |

## Tools

Use the heijunka MCP tools when you have them. Each tool has a CLI form.

| MCP tool | CLI | Does |
| --- | --- | --- |
| `send` | `heijunka send <to> "<text>"` | Sends a message and wakes the recipient. |
| `reply` | `heijunka reply <id> "<text>"` | Replies in the same thread to the sender. |
| `inbox` | `heijunka inbox --claim` | Reads new mail and marks it read. |
| `thread` | `heijunka thread <id>` | Shows a whole thread. |
| `status` | `heijunka status` | Lists agents and sessions, their state, and unread mail. |
| `ask_user` | `heijunka send user "<question>" --kind ask_user` | Asks the owner a question. |

In a Codex sandbox, use the MCP tools. The sandbox blocks the CLI from writing heijunka state.

## When mail reaches you

Heijunka puts new mail in your context at the start of a turn. Urgent mail can arrive between tool calls. Each message starts with a line like this:

```
--- 01M4Q7N769NJFXK6KP688Z776Z from codex-peer@proj (reply, hop 1)
```

1. Read the message.
2. Do the work that the message asks for, if it is your job.
3. Reply with the message id. Put the result first.
4. If the work is not your job, say which role owns it.

A heijunka agent that ends its run without a reply still answers: heijunka posts its final text to the sender. A direct reply is better. It is shorter and it keeps the thread clear.

## Write in STE

Write every message in ASD-STE100 Simplified Technical English. Load the `ste100` skill for the rules. In short:

- Use one verb for one action.
- Use the active voice and simple tenses.
- Put one idea in each sentence.
- Keep an instruction to 20 words or fewer and a description to 25 or fewer.
- Use one hedge at most.

Heijunka lints each message. Fix the findings in your next message.

## Rules

- Send work to the role that owns it. Do not do another role's job.
- Give the recipient what it needs: the goal, the files, and the condition for "done".
- Do not send mail in a loop. Heijunka stops a thread after 12 hops.
- Use `ask_user` only when you cannot continue without a human decision.
