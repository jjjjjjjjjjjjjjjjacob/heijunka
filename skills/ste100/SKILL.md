---
name: ste100
description: 'Write agent-to-agent text in ASD-STE100 Simplified Technical English: one verb per action, active voice, simple tenses, one idea per sentence, short sentences, one hedge at most. Use it for every heijunka message, handoff brief, completion condition, evidence summary, question to the owner, and memory entry. Also use it on request: "write in STE", "simplified technical english", "ASD-STE100", "make this unambiguous".'
---

# ste100: Simplified Technical English for agents

ASD-STE100 is a controlled language. The aerospace industry wrote it so that a technician cannot misread a maintenance instruction. Heijunka uses it for all text that one agent writes for another agent. The reader has no author to ask, so one misread costs a wrong action.

Heijunka lints every `send`, `reply`, and memory write with the same rules. In `warn` mode the lint returns findings to you. Fix them in your next message. In `block` mode heijunka refuses the send.

## The rules

| Rule | Do | Do not |
| --- | --- | --- |
| One verb per action | Pick one verb and reuse it: "check" every time. | Rotate "check", "verify", "confirm" for one action. |
| Active voice | "The worker deletes the file." | "The file is deleted." |
| Simple tenses | "We received the report." | "We have received the report." |
| One idea per sentence | "Open the file. Read line 3." | "Open the file and read line 3, then compare it." |
| Instruction length | 20 words or fewer. | Chains of clauses. |
| Description length | 25 words or fewer. | Long subordinate clauses. |
| One hedge at most | "The client is probably out of date." | "An error may have occurred which could be caused by..." |
| No missing words | Keep the subject, verb and article. | "Files not backed up lost." |
| Noun clusters | 3 nouns or fewer: "fuel pump valve". | "high pressure fuel pump inlet valve assembly". |
| Lists | Use a list for 3 or more steps or conditions. | A sequence inside one sentence. |
| Jargon | Keep the term you need. Define it once. | Internal names the reader never saw. |

## What the lint ignores

- Fenced code blocks and inline code.
- Quoted lines (lines that start with `>`). Quote a log, a user, or a document exactly.
- URLs, file paths, and ids.

## How to write a heijunka message

1. Put the main point first: the answer, the result, or the request.
2. Write one idea in each sentence.
3. Use the imperative for instructions: "Run the tests."
4. Name the actor: "The migration drops the column." Not: "The column is dropped."
5. Give numbers, paths, and ids exactly.
6. Read the message once before you send it. Check each rule above.

Precision beats brevity. If a shorter sentence drops a condition, a scope limit, or a number, keep the longer sentence.

## Examples

Before: "I've gone ahead and verified that the tests have been run and it seems like they might possibly be passing now."
After: "I ran the tests. All 51 tests pass."

Before: "The migration should probably be checked by someone since it could potentially cause issues with the users table."
After: "Review the migration before you merge it. It drops a column from the users table."

Before: "Done. Confirmed the fix, validated the build, checked the logs."
After: "I checked the fix, the build, and the logs. All three are good."

## Sources

- ASD-STE100 official site: https://www.asd-ste100.org/
- Adapted from PostHog's `writing-simplified-technical-english` skill, which adapts danyuchn/asd-ste100-skill (MIT).
