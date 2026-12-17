# 60 refusals over swap nobody was using

Part 3 of 7 in "Where the work waited". Published December 16, 2026.
Where work waited: place. A machine with room reported that it was full.
Web version, with charts: https://heijunka.ai/blog/60-refusals-over-swap-nobody-was-using

---

At 7:58 p.m. on November 21, the desktop refused a heavy test run because of swap. It held 33 GB of swap, past its 32 GB limit. Its memory pressure was normal, and it had 47 GB of memory available. It kept refusing heavy work on swap until 9:38 p.m.

The laptop's refusal table holds 60 refusals in those 100 minutes that name the desktop's swap, from 22 agents. In 26 of them, swap was the desktop's only cause. In the other 34, the desktop was also over its load limit once its reservations counted. (The commit message I wrote that night said 34 runs were refused; the numbers in this post come directly from the refusal table, where retried runs can appear more than once.)

The last two refusals of the evening, at 9:37 and 9:38 p.m., read load 7.9 and 7.0 on 24 cores, with 54 GB available and normal memory pressure.

## Where the swap came from

An hour earlier the desktop really had been overloaded. At 7:01 p.m. a refusal recorded load 2.55 per core, memory pressure at "warn" and 30 GB of swap. At 7:58 p.m. the largest process on the desktop was a virtual machine with 30 GB resident. When the overload ended, macOS left the swapped pages where they were. Nothing read them back, because nothing needed them.

Swap used is a size. It records what happened at some point since boot. Admission read it as a statement about the present.

## Size against rate

I read the desktop's swap counters a minute apart. It had 33.6 GB of swap in use, and neither counter moved: 0 pages per second in either direction. For comparison, the same desktop after 11 days and 7 hours of uptime had swapped 89,194,070 pages out and 84,091,768 in. That averages 91 and 86 pages per second, quiet stretches included.

The rule changed twice that night. At 9:47 p.m., swap past its limit started to refuse work only while it was in use. That meant memory pressure above normal, or swap that had grown by more than 1 GB since a reading 3 to 15 minutes old. Each machine started to keep its recent swap readings, at most one every 30 seconds, for 15 minutes.

At 10:55 p.m. a review replaced the growth test with a paging rate. Each probe reads the cumulative swap page counters, from `vm_stat` on macOS and `/proc/vmstat` on Linux. It compares them with the newest reading at least a minute old. Readings go into one file per 30-second slot, so two probes at once never overwrite each other. Swap past its limit refuses while the machine pages faster than 64 pages per second in either direction, or while memory pressure is not normal. 64 pages per second is 1 MiB a second with 16 KiB pages. That is under the desktop's long-run average and far over the quiet reading.

## The rate was wrong too

At 1:03 a.m. the next review round found that the rate could miss a burst. The base reading was the newest one between 1 and 15 minutes old, and on a quiet machine that could be 14.5 minutes old. One minute at 800 pages per second, averaged against that reading, came out at 55 pages per second. 55 is under 64, so admission would let heavy work onto a machine that was paging hard.

The arithmetic is plain. 800 pages a second for 60 seconds is 48,000 pages. Spread over 870 seconds, that is 55 a second.

The fix took the base reading from 1 to 2 minutes back. Paging above 64 pages per second also began to refuse at any swap size, not only past the size limit.

Two days later one more rule went in. Swap that grows, at 1 page per second or more written to swap, refuses heavy and simulator work. Swap read back in does not. Over 11 minutes on November 24, the desktop, with 1.9 GB of old swap, wrote 0 pages while a full gate took its free memory from 81% to 56%. The laptop had written 16 pages since boot. An hour before that, the overloaded desktop had paged at 3,500 to 53,000 pages per second. A threshold of 1 page per second sits just above the quiet reading. On November 25 both rates became per-machine limits, `swap_pages_per_s` and `swap_growth_pages_per_s`, with the same defaults.

<!-- chart: swap-timeline -->
> **Figure 1.** The desktop's refusals on swap, 7:50 to 9:50 p.m. on November 21, from the laptop's refusal table. Each refusal recorded the state of each machine. Top: the desktop's swap used, against its 32 GB limit. Bottom: measured load per core on both machines, on a log scale, against the limit of 1.0. Ticks: the 60 refusals that named the desktop's swap. Filled ticks are the 26 where swap was the desktop's only cause. Memory pressure read normal on all 60. The probe did not record a paging rate that night. GB here means 2^30 bytes, as macOS reports it.

## Other readings that were true once

Swap was not the only stale reading.

On December 4 a benchmark table said the laptop could not run the integration suites because it had no Docker. Docker Desktop was installed. It was not running when the benchmark ran. A rerun with Docker Desktop up took 189 seconds. A placement rule that trusted that table would have kept Docker work off the laptop for good. Since December 5, a capability is a shell command in the policy, such as `docker info`. The probe runs it when work that needs it is placed, waits up to 10 seconds, and keeps the answer for 60 seconds. A machine that fails the check is refused with the cause `needs`.

On December 11 at 7:03 p.m. the laptop read load 531.6 on 16 cores. It had no placed work, no agent processes and 121.6 GB of memory available. Under three minutes later it read 152.7, and about four minutes after the peak it read 60.8. It looks like load from waking up, but I couldn't confirm that. I haven't changed anything for it yet.

## What to steal

- Use a rate for pressure and a size for capacity. Swap used says what happened. Pages per second says what is happening.
- Take a rate's base reading from 1 to 2 minutes back, not from the oldest reading you still have.
- Check capabilities live when you place the job, and expire the answer within a minute.
- Store every observation with its time, the command that produced it and an expiry.
- heijunka's [swap limits](/docs/placement#swap) work this way. Paging above 64 pages per second refuses all work, and swap growth of 1 page per second refuses heavy and simulator work.
