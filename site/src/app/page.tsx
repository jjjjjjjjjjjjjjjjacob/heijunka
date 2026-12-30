import Link from "next/link";
import { CodeBlock } from "@/components/code-block";
import { FloorSim } from "@/components/floor-sim";
import { InstallBar } from "@/components/install-bar";
import { FleetTopology3D } from "@/components/lazy-3d";
import { UseCases } from "@/components/use-cases";
import { SKIP_WHEN, USE_WHEN } from "@/app/docs/compare/fit";
import { plain, QUESTIONS } from "@/app/docs/faq/questions";
import { Ticks } from "@/app/docs/faq/ticks";
import { faqPage, graph, JsonLd, softwareApplication, webSite } from "@/lib/jsonld";
import { SITE } from "@/lib/site";

const HARNESSES = [
  { id: "claude", name: "Claude Code", run: "claude -p --output-format json", resume: "--resume" },
  { id: "codex", name: "Codex", run: "codex exec --json", resume: "codex exec resume" },
  { id: "agy", name: "Antigravity", run: "agy -p --output-format json --mode auto|plan", resume: "--resume" },
  { id: "opencode", name: "OpenCode", run: "opencode run --format json", resume: "--session" },
  { id: "pi", name: "Pi", run: "pi -p --mode json", resume: "--session" },
] as const;

const VIEWS = [
  { key: "1", name: "Graph", body: "Hosts, agents, tasks, leases and mail as one live force graph." },
  { key: "2", name: "3D Space", body: "The same fleet in 3D. Drag to orbit, scroll to zoom, click to inspect." },
  { key: "3", name: "Flow & Metrics", body: "A Gantt of every run per host, warm-pool hits and telemetry samples." },
  { key: "4", name: "Diagnose & Tune", body: "A refusal heatmap, host skew, kind mis-sizing and AIMD governor caps." },
  { key: "5", name: "Work & Projects", body: "Task briefs in plain words, git branches, live sessions and local CLI processes, by project." },
] as const;

const PROBLEMS = [
  {
    problem: "Parallel agents push one Mac into swap.",
    fix: "Each run asks for room first. Paging above 64 pages/s refuses all work, and a refused run exits 75 instead of piling on.",
    href: "/docs/faq#swap-thrash",
  },
  {
    problem: "Claude Code and Codex cannot hand work to each other.",
    fix: "One SQLite inbox, an MCP server and turn-boundary hooks carry mail and contracted tasks across five harnesses.",
    href: "/docs/faq#cross-provider-mail",
  },
  {
    problem: "Docker tests need Linux. Simulators need a Mac.",
    fix: "Capability checks such as `docker info` and `xcodebuild -version` send each run to a host where the check passes now.",
    href: "/docs/faq#mac-linux-placement",
  },
  {
    problem: "Two agents start the same full gate at once.",
    fix: "Each host runs one full gate at a time. A second gate waits, and a merge-train landing goes first.",
    href: "/docs/faq#duplicate-checks",
  },
  {
    problem: "A killed agent leaves test runners on a remote host.",
    fix: "The holder reads a stdin pipe. When the caller dies, even by SIGKILL, every process group of the run stops.",
    href: "/docs/placement#teardown",
  },
  {
    problem: "Every fresh worktree reinstalls dependencies.",
    fix: "Warm pool slots keep `node_modules`. When the dependency hash matches, heijunka skips the install.",
    href: "/docs/faq#duplicate-checks",
  },
] as const;

const HOME_QUESTIONS = QUESTIONS.filter((q) => q.home);

const JSON_LD = graph(softwareApplication(), webSite(), faqPage(HOME_QUESTIONS.map((q) => ({ q: q.q, a: plain(q.short) })), "/"));

function Code({ children }: { children: React.ReactNode }) {
  return <code className="text-[0.86em] text-ink">{children}</code>;
}

function Section({ id, owner, title, children, aside }: { id: string; owner: string; title: string; children: React.ReactNode; aside: React.ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="border-t border-rule">
      <div className="mx-auto grid max-w-[1240px] grid-cols-1 gap-10 px-5 py-16 md:px-8 md:py-20 lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-5">
          <p className="font-mono text-[12px] text-mute">{owner}</p>
          <h2 id={`${id}-title`} className="wide mt-3 text-[1.875rem] font-bold leading-[1.05] tracking-[-0.01em] md:text-[2.25rem]">
            {title}
          </h2>
          <div className="mt-5 grid gap-4 text-[15px] leading-relaxed text-graphite">{children}</div>
        </div>
        <div className="grid min-w-0 content-start gap-4 lg:col-span-7">{aside}</div>
      </div>
    </section>
  );
}

function Facts({ items }: { items: React.ReactNode[] }) {
  return (
    <ul className="grid gap-2.5 border-l border-ink pl-4">
      {items.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ul>
  );
}

const MORE = "plate w-fit border-b border-ink pb-0.5 text-ink hover:border-transparent";

function More({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link href={href} className={MORE}>
      {children}
    </Link>
  );
}

function FitList({ title, items, strong }: { title: string; items: string[]; strong?: boolean }) {
  return (
    <div className={`min-w-0 border bg-sheet px-5 py-4 ${strong ? "border-ink" : "border-rule"}`}>
      <h3 className="plate text-mute">{title}</h3>
      <ul className="mt-3 grid list-[square] gap-2 pl-4 text-[13.5px] leading-relaxed text-graphite marker:text-rule">
        {items.map((item) => (
          <li key={item}>
            <Ticks text={item} code={Code} />
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function Home() {
  return (
    <main>
      <JsonLd data={JSON_LD} />
      <section className="mx-auto max-w-[1240px] px-5 pb-12 pt-16 md:px-8 md:pb-14 md:pt-24">
        <h1 className="wide text-balance text-[clamp(2.4rem,6.6vw,5.5rem)] font-extrabold leading-[0.93] tracking-[-0.025em]">{SITE.tagline}</h1>
        <div className="mt-10 grid grid-cols-1 items-end gap-8 md:mt-12 lg:grid-cols-[minmax(0,1fr)_minmax(0,500px)] lg:gap-14">
          <div className="max-w-[56ch]">
            <p className="semiwide text-balance text-[1.35rem] font-semibold leading-snug tracking-[-0.005em] text-ink md:text-[1.55rem]">
              Stop melting your laptop while your other machines sit idle.
            </p>
            <p className="mt-4 text-[17px] leading-relaxed text-graphite md:text-lg">
              heijunka is a headless, harness-agnostic CLI. It orchestrates Claude Code, Codex, Antigravity, OpenCode and Pi, carries mail between them, and starts
              heavy work only on the machine that has room for it. When no machine has room, the run exits 75 and says why. No daemon, no control plane.
            </p>
          </div>
          <InstallBar />
        </div>
      </section>

      <div className="mx-auto max-w-[1240px] px-5 md:px-8">
        <FloorSim />
        <p className="mt-3 text-[13px] text-mute">
          The panel runs a port of{" "}
          <a href={`${SITE.github}/blob/main/src/hosts/admission.ts`} className="underline decoration-rule underline-offset-2 hover:text-ink" rel="noreferrer">
            src/hosts/admission.ts
          </a>{" "}
          with its default costs and limits. The sample hosts are fixed readings, not live telemetry. The Without heijunka view starts every run on the laptop
          and uses the same formula only to estimate the load.
        </p>
      </div>

      <div className="mt-16 md:mt-24">
        <UseCases />

        <Section
          id="placement"
          owner="heijunka run · hosts · lease"
          title="Live compute placement"
          aside={
            <>
              <CodeBlock
                title="terminal"
                code={`# A full suite from uncommitted edits, on whichever host has room
heijunka run --kind heavy --snapshot -- bun test

# A targeted check on one commit; it runs beside a landing
heijunka run --kind check --commit HEAD -- bun test src/hosts

# A second full gate waits for the first instead of piling on
heijunka run --kind heavy --gate --wait=30m -- bun run check`}
              />
              <CodeBlock
                title="~/.config/heijunka/fleet.yaml"
                code={`hosts:
  - name: workstation
    ssh: workstation
    role: worker       # omit caps & limits; admission scales from live CPU and RAM
  - name: linux-worker
    ssh: linux-worker
    role: worker
    tags: [docker, linux]
  - name: laptop
    ssh: null          # this machine
    role: interactive`}
              />
            </>
          }
        >
          <p>
            Before a unit of work starts, heijunka reads every host: load1, cores, available memory, kernel memory pressure, swap paging and booted
            simulators. A host admits the work only if it still keeps headroom after it. The host with the most headroom gets the work, with a bias toward
            worker hosts over interactive ones.
          </p>
          <Facts
            items={[
              <>Stale swap at 0 pages/s does not block. Paging above 64 pages/s refuses all work. Swap growth of 1 page/s refuses heavy and sim work.</>,
              <>Full gates run one per host. Landings go first. Checks keep flowing beside them.</>,
              <>
                <code className="text-[0.86em] text-ink">--snapshot</code> and <code className="text-[0.86em] text-ink">--commit</code> run in a warm worktree pool on the chosen host. When
                stdin closes, every process group of the run stops.
              </>,
              <>
                <code className="text-[0.86em] text-ink">exit 75</code> means no host has room, and the error names each host and cause. <code className="text-[0.86em] text-ink">exit 69</code>{" "}
                means the command never started.
              </>,
            ]}
          />
          <More href="/docs/placement">Admission math</More>
        </Section>

        <Section
          id="harnesses"
          owner="policy.yaml › adapters"
          title="Modular harnesses"
          aside={
            <>
              <div className="min-w-0 overflow-x-auto border border-rule bg-sheet">
                <table className="w-full text-left text-[13px]">
                  <caption className="sr-only">Built-in harness adapters and their headless commands</caption>
                  <thead>
                    <tr className="border-b border-rule">
                      <th scope="col" className="plate px-4 py-2.5 text-mute">
                        Harness
                      </th>
                      <th scope="col" className="plate px-4 py-2.5 text-mute">
                        Headless run
                      </th>
                      <th scope="col" className="plate px-4 py-2.5 text-mute">
                        Resume
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {HARNESSES.map((h) => (
                      <tr key={h.id} className="border-b border-rule last:border-0">
                        <th scope="row" className="whitespace-nowrap px-4 py-2.5 font-medium">
                          {h.name} <span className="font-mono text-[11px] font-normal text-mute">{h.id}</span>
                        </th>
                        <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[12px]">{h.run}</td>
                        <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[12px] text-graphite">{h.resume}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <CodeBlock
                title="~/.config/heijunka/policy.yaml"
                code={`adapters:
  my-agent:
    command: my-agent-cli
    args: ["run"]
    prompt_mode: stdin          # stdin | arg
    model_flag: "--model"
    effort_flag: "--effort"
    resume_flag: "--session"
    output_format: json         # text | json | jsonl
    session_id_field: session_id
    result_field: result`}
              />
            </>
          }
        >
          <p>
            Five harnesses ship as adapters. Each one runs headless, reports its session id and resumes it. Any other command-line agent joins with a few lines
            of YAML. You write no TypeScript.
          </p>
          <Facts
            items={[
              <>
                Mail crosses providers. A Codex agent and a Claude Code agent share one SQLite inbox through <code className="text-[0.86em] text-ink">heijunka mcp</code> and
                turn-boundary hooks.
              </>,
              <>Memory has three Markdown layers: role, project, and role × project.</>,
              <>A task carries a contract: a brief, a done-when condition, the evidence it needs, a worktree and an independent verifier.</>,
            ]}
          />
          <More href="/docs/harnesses">Adapter reference</More>
        </Section>

        <Section
          id="orchestrate"
          owner="/orchestrate · heijunka pstack"
          title={"One /orchestrate, upstream pstack"}
          aside={
            <>
              <CodeBlock
                title="terminal"
                code={`# Show the steps, then run them: clone the pinned cursor/plugins,
# install pstack@cursor-plugins, write the model sheets
heijunka pstack install
heijunka pstack install --yes

# Rewrite pstack-models.md from your heijunka policy
heijunka pstack sync`}
              />
              <CodeBlock
                title="inside any session"
                code={`/orchestrate

# or hand off a contracted task from the shell
heijunka send backend --task \\
  --done-when "bun test passes on a clean tree" \\
  --evidence test-output,diff \\
  "Add retry with backoff to the webhook sender"`}
              />
            </>
          }
        >
          <p>
            Type <code className="text-[0.86em] text-ink">/orchestrate</code> once. It loads poteto-mode from pstack when pstack is installed. A focused task runs in the
            session. A larger goal splits into contracted tasks across roles, providers and machines. Each write task closes only after an independent reviewer
            passes it.
          </p>
          <Facts
            items={[
              <>
                pstack comes from its upstream,{" "}
                <a href={SITE.pstack} className="underline decoration-rule underline-offset-2 hover:text-ink" rel="noreferrer">
                  cursor/plugins
                </a>
                , by Lauren Tan (@poteto). heijunka pins a reviewed commit, v0.15.51.
              </>,
              <>Claude Code gets the official plugin. Codex, agy, OpenCode and Pi get the upstream skills plus a short runtime adapter doc each.</>,
              <>The pstack model sheets follow your heijunka policy, for every runtime.</>,
            ]}
          />
          <More href="/docs/harnesses#pstack">pstack setup</More>
        </Section>

        <Section
          id="floor"
          owner="heijunka ui"
          title="A visible floor"
          aside={
            <>
              <FleetTopology3D />
              <ol className="border border-rule bg-sheet">
                {VIEWS.map((v) => (
                  <li key={v.key} className="grid grid-cols-[2.5rem_1fr] gap-x-2 border-b border-rule px-4 py-3 last:border-0 sm:grid-cols-[2.5rem_11rem_1fr]">
                    <kbd className="font-mono text-[12px] text-mute">{v.key}</kbd>
                    <span className="font-medium">{v.name}</span>
                    <span className="col-start-2 text-[13.5px] text-graphite sm:col-start-3">{v.body}</span>
                  </li>
                ))}
              </ol>
              <CodeBlock
                title="terminal"
                code={`heijunka ui --open        # http://127.0.0.1:4820
heijunka ui --install     # keep it running: launchd or systemd --user`}
              />
            </>
          }
        >
          <p>
            <code className="text-[0.86em] text-ink">heijunka ui</code> serves a local dashboard over live server-sent events. One background loop polls the fleet, so every
            open tab shares one SSH mux. Keys 1 to 5 switch views. The 3D preview here is view 2, 3D Space, on the simulator&apos;s sample hosts.
          </p>
          <Facts
            items={[
              <>Diagnose & Tune maps the last hour of refusals by caller and cause, beside each AIMD governor&apos;s live cap.</>,
              <>Work & Projects groups tasks, branches, sessions and processes by project, in plain words.</>,
              <>It binds to 127.0.0.1 by default.</>,
            ]}
          />
          <More href="/docs/cli#ui">Dashboard reference</More>
        </Section>

        <Section
          id="problems"
          owner="docs/faq"
          title="Problems it solves"
          aside={
            <dl className="border border-rule bg-sheet">
              {PROBLEMS.map((p) => (
                <div key={p.problem} className="grid gap-1.5 border-b border-rule px-4 py-3.5 last:border-0 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] sm:gap-6">
                  <dt className="font-medium leading-snug text-ink">{p.problem}</dt>
                  <dd className="text-[13.5px] leading-relaxed text-graphite">
                    <Ticks text={p.fix} code={Code} />{" "}
                    <Link href={p.href} className="whitespace-nowrap text-ink underline decoration-rule underline-offset-2 hover:decoration-ink">
                      How it works
                    </Link>
                  </dd>
                </div>
              ))}
            </dl>
          }
        >
          <p>Each fix is a mechanism in the CLI, with a default that you can read in the source. It holds whether or not an agent remembers a rule.</p>
          <More href="/docs/faq">All answers</More>
        </Section>

        <Section
          id="fit"
          owner="docs/compare"
          title="When to use it"
          aside={
            <div className="grid gap-4 sm:grid-cols-2">
              <FitList title="Use heijunka when" items={USE_WHEN} strong />
              <FitList title="Use something else when" items={SKIP_WHEN} />
            </div>
          }
        >
          <p>
            heijunka fits a developer who runs several coding agents on machines they own. Agent frameworks, single-provider subagents and cloud CI each fit a
            different job, and heijunka runs beside them.
          </p>
          <More href="/docs/compare">Comparison matrix</More>
        </Section>

        <Section
          id="faq"
          owner="docs/faq · llms.txt"
          title="Questions"
          aside={
            <div className="border border-rule bg-sheet">
              {HOME_QUESTIONS.map((q, i) => (
                <details key={q.id} className="group border-b border-rule last:border-0" open={i === 0}>
                  <summary className="flex cursor-pointer list-none items-start justify-between gap-4 px-4 py-3.5 font-medium leading-snug hover:bg-paper [&::-webkit-details-marker]:hidden">
                    <h3>{q.q}</h3>
                    <span aria-hidden className="font-mono text-[13px] text-mute group-open:hidden">
                      +
                    </span>
                    <span aria-hidden className="hidden font-mono text-[13px] text-mute group-open:inline">
                      −
                    </span>
                  </summary>
                  <div className="grid gap-3 px-4 pb-4 text-[14px] leading-relaxed text-graphite">
                    <p>
                      <Ticks text={q.short} code={Code} />
                    </p>
                    <Link href={`/docs/faq#${q.id}`} className={MORE}>
                      Full answer
                    </Link>
                  </div>
                </details>
              ))}
            </div>
          }
        >
          <p>Short answers to the questions that developers and agents ask first. Each one links to the full answer, with config and commands.</p>
          <div className="flex flex-wrap gap-x-6 gap-y-3">
            <More href="/docs/faq">FAQ</More>
            <More href="/blog">Blog</More>
            <a href="/llms.txt" type="text/plain" className={MORE}>
              llms.txt
            </a>
          </div>
        </Section>
      </div>

      <section aria-labelledby="status-title" className="border-t border-rule">
        <div className="mx-auto grid max-w-[1240px] gap-4 px-5 py-12 md:grid-cols-12 md:px-8">
          <h2 id="status-title" className="plate text-mute md:col-span-5">
            Status
          </h2>
          <p className="max-w-[60ch] text-[15px] leading-relaxed md:col-span-7">
            The MIT-licensed engine, CLI and full dashboard run on your machines. Scratchi is the cloud platform for Heijunka. Its separate proprietary hosting can show
            agent status, tasks and handoffs for one project. To connect, install Heijunka and a Scratchi CLI with Heijunka sync on your PATH. Sign in to a compatible
            Scratchi installation with project write access, then run <code>heijunka cloud connect PROJECT_ID</code> from the repository.
          </p>
        </div>
      </section>
    </main>
  );
}
