# Our merge train usually carried one commit

Part 4 of 7 in "Where the work waited", a flashback to October 31. Published December 16, 2026.
Where work waited: land. Finished changes waited in line for one slow check at a time.
Web version, with charts: https://heijunka.ai/blog/our-merge-train-usually-carried-one-commit

---

Of the 87 merge trains that landed, 73 carried one change. Eight carried two, five carried three, and one carried four. I had built the train to carry up to eight.

This post goes back to the week before part 1, from October 31 to November 3. I put it fourth because it makes more sense once the other constraints are on the table.

## One check at a time

Every change landed through a queue script on the laptop. The script rebased the change onto the development branch and pushed it. The pre-push hook then ran every gate, which took 10 to 15 minutes. One push held the lock at a time. The median run that landed a change took 11.4 minutes.

From the early hours of October 31 until 8:58 p.m. that day, the script landed one change per run. It made 52 runs and landed 37 changes. Agents finished changes faster than that.

## The train

At 8:58 p.m. I replaced the script with a train. When the lock came free, the train took up to 8 waiting changes, applied them in order on top of the development branch, and ran the hook once for all of them. If the run failed, the train split the changes and tried again. A run that looked like a flake got one retry. If the development branch moved during a run, the train rebuilt the run.

The reasoning was that one hook run costs about 11 minutes whether it checks one change or eight. Eight changes that share a run pay under a minute and a half each.

## What the train carried

The train ran from October 31 to November 3 and started 155 runs. 121 of them started with one change, because one change was all that was waiting. 22 started with two, 9 with three, and one each with four, five and six. None started with seven or eight.

Of the 34 runs that started with more than one change, 14 landed more than one. The other 20 landed one change or none.

Two things worked against batching. Most of the time there was no batch to make. When there was one, failures broke it up. Across both the serial script and the train, 64 of 218 landing attempts failed, which is 29%. In 44 of them the hook itself failed. 13 were cherry-pick conflicts, 5 were rebase conflicts, and 2 were dirty work trees.

## The arithmetic I should have done first

Suppose each change fails on its own with probability f, and a run lands its changes only if all of them pass. A run of n changes then lands all n with probability (1 − f)^n, and nothing otherwise. The expected landings per run are:

$$
E[landed] = n × (1 − f)^n
$$

At f = 29%, that peaks at n = 3, with 1.07 landings per run. At n = 8 it is 0.52. If only the hook's own failures count, f is 44 of 218, or 20%, and the peak moves to n = 4. The real train retried after a split, which this model ignores. It still shows where batching stops paying.

The peak sits at n = −1 ÷ ln(1 − f). For f = 29% that is 2.9, and for f = 20% it is 4.4. A batch of 8 beats a batch of 7 only when 12.5% of changes fail, or fewer.

<!-- chart: merge-train -->
> **Figure 1.** Left: merge train runs by size, October 31 to November 3. Gray bars are the 155 runs, by the number of changes each one started with, from the queue's results log. Green bars are the 87 runs that landed, by the number of changes each one landed, from the train's run logs. Right: expected landings per run, n × (1 − f)^n, for batch sizes 1 to 8. Set the failure rate f. The green point is the best batch size at that rate. The slider starts at the measured 29%.

## Busy hours

With the serial script, the queue landed 3.3 changes per busy hour: 37 landings in 11.2 hours of hook runs. With the train it landed 4.8: 108 landings in 22.4 hours. The two periods ran different changes from different agents, so I don't count that difference as the train's effect.

On November 4 the queue moved to the desktop. The same day, CI started to read the proof from part 1.

## What to steal

- Measure your pass rate before you choose a batch size. With pass rate p, the best size is near −1 ÷ ln(p).
- Log the number of changes each run carried, not only the configured maximum.
- Raise the pass rate before you build a train. A shorter check helps at every batch size.
- A batch needs a queue. If one change is usually all that is waiting, a train has nothing to combine.
- In heijunka, a landing goes first on its host, and full gates run one per host at a time. See [gates and landings](/docs/placement#gates).
