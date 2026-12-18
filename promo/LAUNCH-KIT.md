# heijunka launch kit

Copy for the v0.1.0 launch. Each number in it comes from the README, the docs at heijunka.ai/docs, the blog, or the incident write-ups staged in `site/drafts/blog/`. The facts table at the end lists where each one comes from.

## Media

| File | Use it for |
| --- | --- |
| `promo/out/heijunka-launch-16x9.mp4` | X post 1, Hacker News and Product Hunt gallery, YouTube, the README. 36 seconds, 1920 by 1080, no audio. |
| `promo/out/heijunka-short-9x16.mp4` | X on mobile, LinkedIn, Reels, YouTube Shorts. 24 seconds, 1080 by 1920, no audio. |
| `promo/out/stills/launch-16x9-17s-f510.png` | A placement frame from the video. Use it if you can't take a floor simulator screenshot. |
| `promo/out/stills/launch-16x9-33s-f990.png` | The install frame from the video, with `npx heijunka init`. |
| Floor simulator screenshot | Take it on the heijunka.ai homepage. Frame the three machine cards and the exit 75 line. |
| Blog figure 1 | Take it at heijunka.ai/blog/our-ci-ran-every-check-twice. It is the chart of 983 CI runs, one dot each. |

Run `bun run render` and `bun run stills` in `promo/` to make the files again. The `out/` folder is not in git.

## Before you post

- Open each blog link. One post is live: heijunka.ai/blog/our-ci-ran-every-check-twice. The other write-ups are drafts, so don't link them.
- Lauren Tan's verified X handle is `@poteto` (from `github.com/poteto`).
- Read each subreddit's rules on self-promotion. Some allow a post only on a set day.
- Post the X thread first. Link it from the Show HN comment only if HN allows links to social posts that day.

## X thread

Six posts. Each one fits in 280 characters, with a link counted as 23. Tweet 1 omits external URLs so X does not throttle root reach.

**1/6.** Attach `heijunka-launch-16x9.mp4`.

> On November 12 one desktop ran at load 75 on 24 cores. The laptop next to it sat at load 9. My agents had put every test gate on the same machine.
>
> heijunka is the CLI I built after that day. v0.1.0 is out today, MIT licensed.

**2/6.** Attach the floor simulator screenshot.

> Before a heavy run, heijunka reads load and memory on each machine, over SSH for remote ones. It admits the run where load per core stays at or under 1.0:
>
> (max(load1 + starting, reserved) + cost) / cores
>
> When no machine has room, it exits 75. https://heijunka.ai

**3/6.** Attach figure 1 from the blog post.

> The overload began eight days earlier. Our CI ran every check twice. Static checks were 29 of 35 job-minutes per push, and the pre-push hook had already passed them. A commit status that names its checks cut median runner time from 21.2 to 4.2 minutes.
>
> https://heijunka.ai/blog/our-ci-ran-every-check-twice

**4/6.** No media.

> After that change, the local machines were the only check, so local capacity became the limit.
>
> heijunka also gives Claude Code, Codex, Antigravity, OpenCode and Pi one inbox in a SQLite file. A write task closes only after a reviewer who is not its owner passes it.

**5/6.** No media. Tag Lauren Tan after you confirm her handle.

> Type /orchestrate in any of those sessions. It loads poteto-mode from Lauren Tan's pstack, pinned at v0.15.51 from cursor/plugins, and adds heijunka's mail, tasks and placement to it.
>
> There is no daemon and no control plane. State lives in one SQLite file.

**6/6.** Attach `launch-16x9-33s-f990.png`.

> Try it on macOS or Linux:
>
> npx heijunka init
>
> Then heijunka doctor --probe lists the agent CLIs and machines it found.
>
> Code: https://github.com/jjjjjjjjjjjjjjjjacob/heijunka
> Blog: https://heijunka.ai/blog

## Hacker News

**Title.** 75 characters, under the 80 limit.

> Show HN: heijunka, admission control for coding agents across your machines

**URL.** https://github.com/jjjjjjjjjjjjjjjjacob/heijunka

**First comment.**

> I run several coding agents at once on three machines: an M4 Max laptop, an M2 Ultra desktop and a Ryzen mini PC. On November 12 an orchestrator agent put every test gate for 8 changes and 5 reviews on the desktop. It ran at load 75 on 24 cores with 125 test processes. The laptop sat at load 9 on 16 cores.
>
> The agents' instructions already said to spread the work. That rule was a sentence in a prompt, and nothing counted the runs. So I moved the rule into the command the agents run.
>
> `heijunka run --kind heavy --host auto -- bun test` reads each machine's load and memory, the remote ones over SSH. It admits the run where load per core stays at or under 1.0 with the run added:
>
>     load_after = (max(load1 + starting, reserved) + cost) / cores
>
> `reserved` is the cost of every live lease. A task that is quiet now and runs its tests 40 minutes later still holds its room. Before that rule, a reviewer's test case got 12 heavy tasks admitted onto one 24-core machine. With it, the machine admits 4. Admission also checks a memory reserve, memory pressure, the swap paging rate, and capabilities such as `docker info` at the time it places the run.
>
> When no machine has room, the command exits 75 and names each machine's causes. Exit 69 means the run never started, so a queue doesn't blame the commit.
>
> The same binary gives Claude Code, Codex, Antigravity, OpenCode and Pi one inbox in a SQLite file, through MCP and hooks at turn boundaries. A write task gets a brief, a done-when condition, required evidence and its own git worktree. It closes only after a reviewer who is not its owner passes it. There is no daemon and no control plane.
>
> Limits: it runs on macOS and Linux, not Windows. It doesn't host models, and the agent work runs in the agent CLIs you already have. It is not a cluster scheduler, and it's v0.1.0.
>
> I'm writing up the incidents behind it one at a time, with the data from each one. The CI write-up is up: https://heijunka.ai/blog/our-ci-ran-every-check-twice
>
> I'd like to hear where the admission rule is wrong for your machines.

## Reddit

### r/ClaudeAI

**Title.** I gave parallel Claude Code sessions a rule for where their tests run

**Body.**

> When several Claude Code sessions run at once, each one runs its own test gates. On November 12 my agents put load 75 on a 24-core desktop while the laptop next to it sat at load 9. Their instructions told them to spread the work, and they didn't.
>
> heijunka is the CLI I built for it. Claude Code calls `heijunka run --kind heavy --host auto -- <command>`. heijunka reads load and memory on each machine and starts the run where it fits. When nothing fits, it exits 75 and says why, so the session waits or moves on.
>
> For Claude Code in particular:
>
> - A plugin adds hooks and an MCP server. Claude Code gets mail from Codex, Antigravity, OpenCode and Pi sessions at turn boundaries.
> - `/orchestrate` loads poteto-mode from Lauren Tan's pstack, pinned at v0.15.51 from cursor/plugins. heijunka installs the official `pstack@cursor-plugins` plugin.
> - A write task closes only after a reviewer who is not its owner passes it. That reviewer can be a Codex or Antigravity session.
>
> It is MIT licensed and runs on macOS and Linux. There is no daemon. To try it, run `npx heijunka init`.
>
> Code: https://github.com/jjjjjjjjjjjjjjjjacob/heijunka
>
> The admission math: https://heijunka.ai/docs/placement
> The CI write-up: https://heijunka.ai/blog/our-ci-ran-every-check-twice

### r/codex

**Title.** Codex and Claude Code sessions that mail each other and review each other's diffs

**Body.**

> I use Codex and Claude Code on the same repo. I wanted them to hand work to each other without me copying text between terminals.
>
> heijunka puts their mail in one SQLite file at `~/.local/state/heijunka/hub.db`. Codex reads it through a plugin with hooks and an MCP server. A task sent with `heijunka send --task` carries a brief, a done-when condition and the evidence it needs, such as test output and a diff. A write task gets its own git worktree. It closes only when a reviewer who is not its owner runs `heijunka verify` with a pass. heijunka picks a reviewer on the other agent CLI when it can, so a Codex task can get a Claude Code reviewer, and the other way around.
>
> Codex runs headless through `codex exec --json`, and `codex exec resume` continues a session. `heijunka chat --harness codex` starts an orchestrator session in Codex.
>
> It also decides which machine runs each heavy test, by live load and memory. When no machine has room, it exits 75.
>
> MIT, macOS and Linux, no daemon. Run `npx heijunka init` to try it.
>
> https://github.com/jjjjjjjjjjjjjjjjacob/heijunka

### r/LocalLLaMA

**Title.** A local-first CLI to run coding agents across your own machines: SQLite, SSH, no cloud service

**Body.**

> heijunka runs on your machines and talks to them over SSH. It keeps its state in one SQLite file and Markdown files. It has no daemon, no account and no hosted service.
>
> It doesn't host models. The agent work runs in the CLIs you already use: Claude Code, Codex, Antigravity, OpenCode, Pi, or any CLI you describe in `policy.yaml`. If your OpenCode or Pi setup points at a local model, that model does the work.
>
> The part this sub may care about is placement. Before a heavy run starts, heijunka reads load, available memory, memory pressure and the swap paging rate on each machine. It admits the run where load per core stays at or under 1.0 with the run added. A box that holds a large model in memory reports less free memory, so heavy runs go to another box first. Paging above 64 pages per second refuses all work on that machine. When no machine has room, the command exits 75 and names the cause on each one.
>
> The placement and swap-paging rules are documented at https://heijunka.ai/docs/placement#swap, and the CI write-up is at https://heijunka.ai/blog/our-ci-ran-every-check-twice.
>
> MIT, macOS and Linux. `npx heijunka init` to try it.
>
> https://github.com/jjjjjjjjjjjjjjjjacob/heijunka

## Product Hunt

**Tagline.** 40 characters.

> Production leveling for AI coding agents

If you want plainer words, use this one. It has 44 characters.

> Run agent test jobs on the machine with room

**Short description.** 251 characters.

> heijunka is a CLI for people who run several coding agents at once. It starts each test run on the machine with room and exits 75 when none has any. Claude Code, Codex, Antigravity, OpenCode and Pi share one SQLite inbox. MIT licensed, with no daemon.

**Maker first comment.**

> I built heijunka after my own agents put load 75 on a 24-core desktop while the laptop next to it sat at 9.
>
> It does two jobs. The first is placement. `heijunka run --host auto` reads load and memory on each of your machines and starts the run where load per core stays at or under 1.0. When no machine has room, it exits 75 and names each cause. The second is mail. Claude Code, Codex, Antigravity, OpenCode and Pi sessions send each other tasks through one SQLite file. A write task closes only after a reviewer who is not its owner passes it.
>
> `/orchestrate` loads poteto-mode from Lauren Tan's pstack, so one command works in all five agent CLIs.
>
> It runs on macOS and Linux. Install it with `npx heijunka init`, `npm i -g heijunka`, `bun add -g heijunka`, or `curl -fsSL https://heijunka.ai/install.sh | sh`. `heijunka ui` opens a local dashboard with 5 views on port 4820.
>
> I'm publishing what each fix measured, one post at a time. The first is up at https://heijunka.ai/blog. Tell me which incident you want next.

## Facts used

| Fact | Source |
| --- | --- |
| Desktop at load 75 on 24 cores with 125 test processes, laptop at load 9 on 16 cores, November 12, 8 changes and 5 reviews | Draft `load-75-on-one-machine-9-on-the-other` |
| M4 Max laptop, M2 Ultra desktop, Ryzen 7 mini PC | `site/src/lib/blog.ts`, `MACHINES` |
| Admission formula, limit 1.0, a heavy run costs 5 cores and 8 GB | Draft `load-75-on-one-machine-9-on-the-other`, `/docs/placement` |
| 12 tasks admitted before the reservation fix, 4 after | Draft `load-75-on-one-machine-9-on-the-other` |
| Gates start 40 minutes after admission in the test case | Draft `load-75-on-one-machine-9-on-the-other`, figure 1 caption |
| Exit 75 means no machine has room. Exit 69 means the run never started. | Draft `load-75-on-one-machine-9-on-the-other`, README |
| 29 of 35 job-minutes, median runner time 21.2 to 4.2 minutes, 983 runs | Blog `our-ci-ran-every-check-twice` |
| 100 minutes of refusals, 47 GB available, paging above 64 pages per second refuses all work | Draft `60-refusals-over-swap-nobody-was-using` |
| Five agent CLIs, custom adapters in `policy.yaml`, `codex exec --json` | README, supported harnesses table |
| One SQLite file at `~/.local/state/heijunka/hub.db` for mail, threads, tasks and leases | `src/core/paths.ts`, `src/store` |
| Write tasks close only after an independent verifier, never the owner, on the other agent CLI when it can | `/docs/harnesses` |
| pstack v0.15.51 from cursor/plugins, `pstack@cursor-plugins` | `src/pstack/pstack.ts`, `/docs/faq` |
| `heijunka ui`: 5 views, port 4820 | README |
| v0.1.0, MIT, macOS and Linux, the four install commands | `package.json`, README, `site/src/lib/site.ts` |
| Blog: 1 post live since December 16, 2026, 3 staged as drafts | `site/src/lib/blog.ts` |
