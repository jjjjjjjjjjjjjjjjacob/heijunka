---
name: heijunka-handoff
description: 'Write and fulfil heijunka task contracts: hand a task to a heijunka role with a brief, a completion condition and required evidence; complete a task you own with evidence; or give a verdict on a task you verify. Use it before task_create, task_complete or verdict, and when heijunka mail contains a "--- heijunka task" contract.'
---

# heijunka-handoff

Heijunka follows a handoff contract. Every task names an owner, a brief, a completion condition, and the evidence that proves it. An independent reviewer closes every write task.

## Hand off a task

Call the heijunka MCP tool `task_create`, or run `heijunka send <role> --task --done-when "..." --evidence kinds "<brief>"`.

| Field | Write it like this |
| --- | --- |
| `to` | The owner role, for example `backend`. Use `auto` to let the router pick. |
| `brief` | What to do, in STE. Name the files, the behavior, and the limits. |
| `done_when` | A condition that anyone can check: "The test `login.test.ts` passes and the page shows the error text." |
| `evidence` | The kinds that prove it: `test-output`, `screenshot`, `diff`, `command-log`, `url`. |
| `isolation` | Leave it empty. Write roles get a worktree. Use `in-place` only when the owner asked for it. |
| `host` | Leave it empty. With hosts in the policy, heijunka places the task on the host with the most headroom. Give a host name only to pin the task. |

The task holds a lease until it closes, fails or escalates. That lease covers the owner's runs and the verifier's runs. Do not acquire a second lease for them. To run a gate under the task's lease, give its ref: `heijunka run --lease <ref> -- <command>`, or set `HEIJUNKA_LEASE=<ref>` for a command that calls `heijunka run` itself (for example a `git push` whose pre-push hook runs the gates).

When no host can admit the task, the call fails (CLI exit code 75). The error names the bottleneck host and the cause, and heijunka tells the orchestrator. Do not retry in a loop. Report the error, or wait and try again.

A good completion condition names the behavior, not the effort. Bad: "Fix the bug." Good: "A request with an empty cursor returns 200 and the first page."

## Complete a task you own

1. Do the work in the work tree that the contract names.
2. Commit the change on the task branch.
3. Collect each required kind of evidence:
   - `test-output`: the test command output, or a path to a log file.
   - `diff`: `auto` makes heijunka compute the diff from the base commit.
   - `screenshot`: a path to an image file.
   - `command-log`: the commands and their output.
   - `url`: an http or https link.
4. Call the heijunka MCP tool `task_complete` with the task id, a one-line summary, and the evidence.

Heijunka refuses to complete a task that lacks a required kind. A write task then goes to an independent reviewer.

## Report progress while you work

Report progress without a request. The owner must never ask for it.

- Send a progress message to the agent that gave you the task: `heijunka send <creator> "<progress>"`.
- Send one when you start, at each milestone, and at least every 10 minutes while you work.
- Put three facts in each message, in this order:
  1. Done: what is complete now.
  2. Next: what you do now.
  3. Time: your estimate to finish, or "unknown" with the reason.
- Say at once when you are blocked. Name what blocks you and what you need.
- Keep each message short. Do not wait for the end to report a problem.

## Give a verdict

You are the verifier when heijunka mail says `Verify task <id>`. You did not do the work.

1. Read the contract and the evidence.
2. Check the real artifact. Run the tests in the work tree. Read the diff. Open the files.
3. Check the behavior that the brief asks for, not only the code.
4. Call the heijunka MCP tool `verdict` with the task id, `pass` or `fail`, and the reasons in STE.

A `fail` sends the task back to its owner with your reasons. After 3 fails, heijunka asks the owner to decide. A new commit after a `pass` needs a new verdict.
