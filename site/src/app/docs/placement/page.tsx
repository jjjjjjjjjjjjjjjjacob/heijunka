import { CodeBlock } from "@/components/code-block";
import { A, C, DocHeader, Formula, H2, H3, Note, OL, P, Pager, Table, UL } from "@/components/prose";
import { DocMeta, docMetadata } from "../doc-meta";

const HREF = "/docs/placement";

export const metadata = docMetadata(HREF);

export default function Placement() {
  return (
    <article>
      <DocHeader href={HREF} />
      <DocMeta href={HREF} />

      <H2 id="admission">Admission math</H2>
      <P>
        Before a unit of work starts, heijunka probes every host it may use and asks one question per host: with this unit added, does the host stay inside its
        limits? Two sums of lease costs feed the answer.
      </P>
      <UL>
        <li>
          <strong className="text-ink">starting</strong>: the cost of live leases younger than 3 minutes. <C>load1</C> is a one-minute moving average, so their
          load does not show yet. After 3 minutes it shows about 95% of a steady load.
        </li>
        <li>
          <strong className="text-ink">reserved</strong>: the cost of every live lease. A task&apos;s gates run long after the task starts, so a quiet lease
          still holds its room.
        </li>
      </UL>
      <Formula>
        load_after = (max(load1 + starting.cores, reserved.cores) + cost.cores) / cores <span className="text-mute">≤ load_per_core</span>
        <br />
        mem_after = mem_total − max(mem_used + starting.mem, reserved.mem) − cost.mem <span className="text-mute">≥ mem_reserve</span>
        <br />
        <br />
        headroom = min(1 − load_after / load_per_core, (mem_after − mem_reserve) / (mem_total − mem_reserve))
        <br />
        score = headroom + role_bias + 0.01 × priority
      </Formula>
      <P>
        Measured use already holds the older leases&apos; running work. The reservation holds their quiet work. Taking the larger of the two counts each lease
        once. Every admitted host gets a score, and the highest score wins. Ties keep the order of <C>fleet.yaml</C>.
      </P>
      <H3>Role bias</H3>
      <P>
        <C>placement.role_weight</C> (default 0.15) moves background work off interactive machines. <C>--prefer worker|build|interactive|local|any</C>, or a
        workload&apos;s <C>prefer</C>, changes the table.
      </P>
      <Table
        caption="Role bias with prefer: any"
        head={["Work", "worker · build", "interactive", "general"]}
        rows={[
          ["heavy, check, gate", "+0.15", "−0.15", "0"],
          ["sim", "+0.075", "−0.075", "0"],
          ["agent, dev", "+0.0375", "0", "0"],
        ]}
      />
      <H3>Default limits</H3>
      <P>
        Limits scale automatically with each host. Leave <C>limits</C>, <C>costs</C> and <C>caps</C> unset by default so live admission and the AIMD governor
        adapt to each machine&apos;s hardware without under-allocating or over-promising it. Override them per host only when you need to reserve headroom for
        unrelated workloads.
      </P>
      <Table
        caption="Default host limits"
        head={["Limit", "Default", "Refuses when"]}
        rows={[
          [<C key="a">load_per_core</C>, "1.0", "load_after is above it"],
          [<C key="b">mem_reserve_gib</C>, "max(2 GiB, 10% of memory)", "mem_after is below it"],
          [<C key="c">pressure</C>, <C key="c2">normal</C>, "the kernel reports a higher level"],
          [<C key="d">swap_gib</C>, "25% of memory", "swap is past it and pressure is not normal, or no rate is known yet"],
          [<C key="e">swap_pages_per_s</C>, "64", "pages move faster, in either direction"],
          [<C key="f">swap_growth_pages_per_s</C>, "1", "heavy or sim work, and pages go to swap this fast or faster"],
          [<C key="g">sims</C>, "max(1, floor(memory GiB / 16))", "a sim lease would pass it"],
        ]}
      />
      <CodeBlock
        className="mt-6"
        title="~/.config/heijunka/fleet.yaml (optional overrides)"
        code={`hosts:
  - name: workstation
    ssh: workstation
    # Omit limits, costs, and caps for automatic hardware sizing.
    # Set them only when reserving headroom for non-heijunka work:
    limits: { load_per_core: 1.25, mem_reserve_gib: 8 }
    costs:
      heavy: { cores: 6, mem_gib: 12 }
    caps: { heavy: 2 }`}
      />
      <Note>
        Try the arithmetic on the <A href="/#floor-title">landing-page simulator</A>. It runs a port of <C>src/hosts/admission.ts</C> with these defaults.
      </Note>

      <H2 id="costs">Default costs</H2>
      <P>A lease reserves its kind&apos;s cost from the moment it starts. Pick the smallest kind that fits the work.</P>
      <Table
        caption="DEFAULT_COSTS"
        head={["Kind", "Cores", "Memory", "Use it for"]}
        rows={[
          [<C key="h">heavy</C>, "5", "8 GiB", "Full test suites, multi-workspace builds, Docker integration, full gates"],
          [<C key="s">sim</C>, "4", "8 GiB", "An iOS Simulator or Android Emulator run"],
          [<C key="c">check</C>, "2", "2 GiB", "Targeted tests, typecheck, lint, contract smokes"],
          [<C key="a">agent</C>, "1", "2 GiB", "One agent loop"],
          [<C key="d">dev</C>, "1", "2 GiB", <>A long-running dev server (<C key="p">--port &lt;n&gt;</C>)</>],
        ]}
      />
      <P>
        A workload&apos;s <C>cores</C> and <C>mem_gib</C> override its kind&apos;s cost. With <C>runs.auto_tune</C> on (the default), heijunka learns from run
        telemetry. A heavy command with at least 3 successful runs in 14 days, whose p90 stays under 2,560 MB RSS, 250% CPU and 2 minutes, runs as a check.
        A check whose p90 reaches 4,096 MB or 450% CPU gets a larger learned cost. Gates, landings, exclusive runs and sim workloads are never down-classified.
      </P>

      <H2 id="memory">Memory pressure: macOS and Linux</H2>
      <Table
        caption="Platform memory probes"
        head={["", "macOS", "Linux"]}
        rows={[
          [
            "Pressure",
            <>
              <C key="m">kern.memorystatus_vm_pressure_level</C>: 1 normal, 2 warn, 4 critical
            </>,
            <>
              PSI, <C key="l">/proc/pressure/memory</C> (kernel 4.20+): warn at <C key="w">some avg10 ≥ 10</C>, critical at <C key="c">full avg10 ≥ 5</C>
            </>,
          ],
          ["Available", <C key="m2">kern.memorystatus_level</C>, <><C key="l2">MemAvailable</C> from <C key="l3">/proc/meminfo</C></>],
          ["Swap pages", <><C key="m3">vm_stat</C> Swapins / Swapouts</>, <><C key="l4">/proc/vmstat</C> pswpin / pswpout</>],
          ["Simulators", "Booted iOS simulators", "Running Android emulators"],
        ]}
      />
      <P>
        macOS keeps free pages low on purpose and fills memory with cache and compressed pages, so a free-page count says little. heijunka reads the level the
        kernel itself acts on. On Linux without PSI the level is <C>unknown</C>: it does not refuse work by itself, but swap past its limit then refuses as if
        under pressure.
      </P>

      <H2 id="swap">Swap paging, not swap size</H2>
      <P>
        Swap that an earlier overload left behind is not a problem by itself. Active paging is. heijunka compares the swap page counters with a reading 1 to 2
        minutes old and applies these rules in order:
      </P>
      <OL>
        <li>Paging faster than 64 pages/s, in or out, refuses any work at any swap size. The host is short of memory now.</li>
        <li>For heavy and sim work, 1 page/s or more written to swap refuses. Swap that grows below the paging rate still means memory is running out.</li>
        <li>Swap past its limit refuses while pressure is not normal, and while no rate is known yet.</li>
        <li>Leftover swap with no paging and normal pressure admits work.</li>
      </OL>
      <P>
        The thresholds come from real hosts. An overloaded 64 GB build host paged 3,500 to 53,000 pages/s. The same host with 33.6 GB of leftover swap read 0
        pages/s for a whole minute. 64 pages/s is 1 MiB a second with 16 KiB pages: far above the quiet reading, far below a real overload.
      </P>

      <H2 id="exit-codes">Exit 75 and exit 69</H2>
      <Table
        caption="Placement exit codes"
        head={["Exit", "Means", "Do"]}
        rows={[
          [
            "75",
            "No host can admit the work now (EX_TEMPFAIL). stderr names every host, every cause, and the leases there.",
            <>
              Wait (<C key="w">--wait</C>), free a host, or route elsewhere. Never start the work anyway.
            </>,
          ],
          [
            "69",
            "heijunka could not start the command, and no part of it ran (EX_UNAVAILABLE): the host did not answer, the commit did not reach it, the tree could not be made, or the heijunka there is too old.",
            "The command is not at fault. Try again later.",
          ],
          ["other", "The command's own exit code.", <>Do not pipe the run into <C key="t">tail</C>: that hides it.</>],
        ]}
      />
      <CodeBlock
        className="mt-6"
        title="stderr · exit 75"
        code={`heijunka: no host can admit heavy work "bun test".
workstation: load 0.91 per core, 1.12 with this work (limit 1.00); 0.0 GB memory available with this work (reserve 6.4 GB); memory pressure warn (limit normal); paging 3512 pages/s (limit 64), with swap 9.4 GB in use; 2 heavy leases: bun test (backend@app), build:ios (mobile@app); 1 check lease: lint (reviewer@app)
linux-worker: 1.0 GB memory available with this work (reserve 3.2 GB); swap grows: 4.0 pages/s to swap (limit 1 for heavy and sim work), with swap 2.2 GB in use; 1 heavy lease: test:e2e (backend@app)
laptop: 3.0 GB memory available with this work (reserve 3.6 GB); 1 agent lease: orchestrator (orchestrator@app)
Heijunka told orchestrator@app. Try again later, or add --wait.`}
      />
      <P>
        The orchestrator also gets a <C>placement:&lt;kind&gt;</C> notice, once per host and cause per 10 minutes. With <C>--wait</C>, the run prints which host
        holds it back, waits up to the given time, and starts on the first host with room.
      </P>

      <H2 id="gates">Full gates and landings</H2>
      <P>
        A full gate is a project&apos;s whole check run. Once it starts it fans out far past one heavy run&apos;s cost, so each host runs one gate at a time. A
        landing is a merge train&apos;s gates, and it goes first.
      </P>
      <Table
        caption="Gate and landing rules"
        head={["Work", "How to mark it", "Waits for"]}
        rows={[
          [
            "Full gate",
            <>
              <C key="g">--gate</C>, a <C key="gc">gates.commands</C> name as a word in the command (<C key="s">name:suite</C> counts), or a workload with{" "}
              <C key="k">kind: gate</C>
            </>,
            "Another gate or a landing on the host",
          ],
          [
            "Landing",
            <>
              <C key="l">--landing --host &lt;name&gt;</C>
            </>,
            "Memory pressure, swap, another landing, or a running gate. Not load, memory or caps.",
          ],
          ["Plain heavy", "—", "A landing that runs or waits on the host"],
          ["check, agent, dev, sim", "—", "Nothing extra. They run beside a landing when headroom allows."],
        ]}
      />
      <P>
        A gate that runs under <C>--lease &lt;ref&gt;</C> or <C>HEIJUNKA_LEASE</C> marks that lease as a gate while it runs, so a second gate still waits. A
        workload with <C>exclusive: host</C> needs an idle host.
      </P>

      <H2 id="snapshots">Snapshots, commits and warm pools</H2>
      <UL>
        <li>
          <C>--snapshot</C> commits your uncommitted edits through a temporary <C>GIT_INDEX_FILE</C>. Your index and working tree stay as they are. heijunka
          sends that commit to the host with room.
        </li>
        <li>
          <C>--commit &lt;rev&gt;</C> runs an existing commit, on any host.
        </li>
        <li>
          The run uses a warm worktree pool slot: <C>runs.warm_pool</C>, 2 per repository by default, 0 to turn it off, <C>--warm-pool=N</C> or{" "}
          <C>--no-warm-pool</C> per run. A slot keeps its dependencies. When the lockfile hash matches, heijunka skips the install.
        </li>
        <li>
          Lockfiles it knows: <C>bun.lock</C>, <C>bun.lockb</C>, <C>pnpm-lock.yaml</C>, <C>package-lock.json</C>, <C>yarn.lock</C>. Each gets its own frozen
          install.
        </li>
        <li>
          <C>runs.snapshot</C> sets the default: <C>never</C> (or <C>false</C>), <C>always</C> (or <C>true</C>), or <C>remote</C> / <C>auto</C>, which snapshots
          only when a remote host wins. When this machine wins, the run uses your directory in place.
        </li>
      </UL>

      <H2 id="teardown">Teardown through stdin</H2>
      <P>
        The command runs in its own process group under a holder process. The holder renews the lease while the command runs. It removes the tree and releases
        the lease only after every process group of the run is gone, so a lease never ends before its work.
      </P>
      <P>
        The holder is always a child of <C>heijunka run</C>, here or at the far end of ssh, with a pipe on its stdin. If the caller dies or stops, even by{" "}
        <C>SIGKILL</C>, the pipe ends and the holder stops every group the same way a signal does. No orphaned test runners stay on a remote host.
      </P>
      <P>
        A <C>heijunka run</C> inside another run&apos;s command reuses the outer lease (<C>HEIJUNKA_LEASE</C>) when the kind is the same and you give no{" "}
        <C>--host</C> or <C>--lease</C>. One nested run at a time uses it. A second takes a lease of its own.
      </P>

      <H2 id="governor">AIMD governor</H2>
      <P>
        <C>heijunka watch</C> steps a governor for each host&apos;s heavy and check caps (<C>runs.governor</C>, on by default). It works like TCP congestion
        control.
      </P>
      <Table
        caption="Governor rules"
        head={["Step", "Rule"]}
        rows={[
          ["Stress", "Swap paging above swap_pages_per_s, memory pressure warn or critical, or load per core above 1.25 × load_per_core"],
          ["Decrease", "Halve the dynamic cap (never below 1), then hold for a 5-minute cooldown"],
          ["Increase", "+1 after 15 minutes of clean samples, up to the host's hardware ceiling (or configured cap)"],
          ["Ceiling", "Without a configured cap: max(1, min(floor(cores × load_per_core / cost.cores), floor((mem_total - mem_reserve) / cost.mem)))"],
          ["Zero-lease guard", "No back-off while the host holds no placed leases. A lower cap cannot relieve load that placed work does not cause."],
        ]}
      />
      <P>
        <C>heijunka metrics</C> shows each governor&apos;s state. <C>heijunka diagnose</C> flags host skew, swap contention, kind mis-sizing, warm-pool
        starvation, runtime regressions and static <C>caps</C> or <C>limits.sims</C> overrides that over-promise or under-allocate a host.
      </P>

      <Pager href={HREF} />
    </article>
  );
}
