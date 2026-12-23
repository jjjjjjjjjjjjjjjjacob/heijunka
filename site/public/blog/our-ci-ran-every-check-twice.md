# Our CI ran every check twice

Published December 16, 2026.
Where work waited: check. Cloud CI repeated checks that the pushing machine had already passed.
Web version, with charts: https://heijunka.ai/blog/our-ci-ran-every-check-twice

---

In September our CI bill was about $227. One pull request caused 92% of it. An agent was pushing to that branch about every eight minutes, and a CI workflow I hadn't noticed kept re-running checks on every push that the pushing machine had already passed. I went looking for faster runners first. I should have looked at what was re-running, how our agents were orchestrated, and what belonged in cloud CI versus locally.

## Fixing the workflow waste and orchestration loop

I found four causes in September and fixed all four by October 2. One version of our package manager spent about 40 minutes per install on a single CPU. Pull request jobs had no shared install, so every job installed from cold. Some downstream jobs ran even after the jobs before them failed. The fourth cause was the agent's push rate.

The next month still cost about the same because cloud CI was still repeating the full static suite on every push. From October 5 to November 4, CI used 26,173 job-minutes, about $210. The codebase is a private TypeScript monorepo, and one install of it pulls 1,848 packages. Every push to the development branch ran one deploy workflow, and that workflow used about 35 job-minutes.

## Where the minutes went

Static checks took 29 of those 35 job-minutes. These are the type checks, the test shards and the integration suites, each on a hosted 4-vCPU Linux runner.

The pre-push hook ran the same checks. By the time CI started them, every push had already passed them on the machine that pushed. Each copy had its own reason to exist. The hook gave the agent an answer before the push left the machine. The workflow was the gate before deploy. Nothing connected the two, so CI could not know what the hook had already proved.

## A commit status as proof

On November 4 I changed both ends.

After every gate passes, the pre-push hook posts a commit status named `local/static-checks` with the state `success`. It posts only for a pushed commit that is the head of a clean work tree. That way the status describes the exact tree that ran the checks. The hook posts from the background once GitHub has the commit. If the GitHub CLI is missing or signed out, the hook prints a warning and the push goes on.

```sh pre-push, after the gates pass (a sketch of the idea, not the hook itself)
sha=$(git rev-parse HEAD)
git diff --quiet HEAD || exit 0   # a dirty tree proves nothing about the commit
gh api "repos/{owner}/{repo}/statuses/$sha" \
  -f state=success \
  -f context=local/static-checks \
  -f description="$checks_that_ran"
```

The first job of the CI workflow reads the commit's combined status and waits up to two minutes for it. With the proof, CI skips the static-check jobs and goes on to deploy. Without the proof, or on any error, it runs every check. The deploy still fails closed. The dependency snapshot still runs on every push. A nightly workflow runs every check on the development branch, and it skips the run when the branch has not moved since the last nightly pass.

## The next day the proof said too much

On November 5 I made the hook faster. It started to select only the checks that the pushed commits could affect. That broke the proof. A `success` from a hook that ran some of the checks says nothing about the ones it skipped.

So the proof had to name its checks. The hook now writes the selected checks into the status description. CI runs the same selection over the pushed range, and it skips its own checks only when the posted list contains every check that the range needs. A push of several branches at once runs every check. A check that the hook skipped, for any reason, withholds the proof.

## What changed (and what actually drove the drop)

<!-- chart: ci-wall -->
> **Figure 1.** Wall time of every successful run of the deploy workflow on the development branch, October 1 to December 8: 983 runs, one dot each, on a log scale. Gray dots ran before November 4. Green dots ran from November 4 onward, after we shifted static checks locally and paired the commit-status handoff with caching and tighter agent orchestration. The color marks the period, not whether an individual run found a proof, because the run list does not record that per run. The lines are each period's median.

The median wall time of a successful run fell from 7.9 minutes to 3.8 minutes. That compares 389 runs from October 1 to November 4 with 594 runs from November 4 to December 8. The slow tail moved too: the 90th percentile fell from 12.3 to 5.1 minutes. I stopped the comparison at December 8, because on December 9 we changed the CI jobs themselves.

Runner time is the sum of every job's minutes in one run, and it is what the bill counts. The median fell from 21.2 minutes per push to 4.2, in a sample of 35 runs whose job details I pulled: 14 runs before November 4 and 21 after.

<!-- chart: ci-runner -->
> **Figure 2.** Runner minutes per run for the 35 runs whose job details I pulled: 14 before November 4 and 21 after. One dot per run, on a log scale. The black tick is each group's median.

To be clear about attribution: the commit-status hook alone did not produce the 21.2 to 4.2 minute drop. The drop came from the combined system working together across that period:

- **Orchestration strategy and specific agents:** routing scoped work to the right agents instead of letting one runaway loop spam pushes every eight minutes.
- **Caching and warm installs:** keeping dependency and build caches hot so neither cloud CI nor local check runs paid cold-install penalties.
- **Balancing local checks vs. cloud CI:** running static checks locally where fast hardware sits idle, using the commit-status proof to skip duplicates in cloud CI, and keeping cloud CI focused on deploy gates and nightly full runs.

I don't have a bill for the months after the change, so I won't put a dollar figure on it. The runner minutes are the measurement.

## What this did not do

This change did not add local load. The hook already ran these checks before every push. What changed is where the only copy ran. Before November 4, CI caught what a slow or broken local machine missed. After it, the local machine was the check, and a push waited for whichever machine the agent was on.

That made local capacity matter in a new way. Eight days later, agents piled every test gate for 8 changes and 5 reviews onto one 24-core desktop, pushing it to load 75 with 125 test processes while the 16-core laptop next to it sat at load 9.

## How we solved the local bottleneck with heijunka

The orchestrator's prompt already said to spread heavy runs across machines, and it failed because nothing in the command path counted running jobs.

The fix moved admission out of the prompt and into the command every agent runs:

1. Probe live CPU load, available memory, memory pressure and swap paging across every local and SSH-reachable machine before starting a job.
2. Route each heavy run to the machine with the most headroom and reserve its cost for the lease's whole life, keeping `(max(load1 + starting, reserved) + cost) / cores <= 1.0`.
3. When no machine has room, return `exit 75` and name the blocking cause on every machine instead of piling onto an overloaded box.

That command is [heijunka](/). Running local gates through `heijunka run --kind heavy --snapshot -- bun run check` snapshots uncommitted work onto whichever machine has headroom, reuses warm worktree pools to skip cold installs, and lets you skip duplicate CI checks without melting one workstation while the rest of your machines sit idle.

Having `heijunka` in place in September would also have helped on both sides of the original CI spike:

- **Avoiding the push storm in the first place:** a `heijunka` write task runs in an isolated local git worktree with explicit evidence requirements and does not close until an independent reviewer passes `heijunka verify`, instead of one unsupervised agent pushing intermediate attempts onto a CI-watched branch every eight minutes.
- **Catching the unnoticed re-running workflow sooner:** `heijunka ui` pulls recent GitHub Actions runs (`gh run list`) alongside local check runs and active agent tasks (and `heijunka scout` surfaces failed workflows as signals), so a redundant workflow firing every few minutes shows up on screen right away rather than on the monthly invoice. It won't rewrite your `.github/workflows` YAML for you, but it keeps runaway push loops local and makes duplicate cloud runs hard to miss.

## What to steal

- Put your CI job list next to your pre-push hook before you buy faster runners. Count the minutes that appear in both.
- Make the proof name the checks it covers, and skip only those. Run everything when the proof is missing, incomplete or unreadable.
- Post the proof only for a clean tree at the pushed commit.
- Keep one nightly run of every check, so differences between the local machines and CI still show up.
- Once local checks become the real gate, enforce capacity in the command path instead of the prompt. `heijunka run --kind heavy --snapshot -- bun run check` puts heavy checks on the machine with headroom and exits 75 when none has room. See the [placement docs](/docs/placement#snapshots) for snapshots and warm pools.
