import { CodeBlock } from "@/components/code-block";
import { A, C, DocHeader, H2, Note, OL, P, Pager, Table } from "@/components/prose";
import { DocMeta, docMetadata } from "../doc-meta";

const HREF = "/docs/cli";

export const metadata = docMetadata(HREF);

type Command = { usage: string; does: React.ReactNode };

function Commands({ items, caption }: { items: Command[]; caption: string }) {
  return (
    <dl className="mt-6 border border-rule bg-sheet" aria-label={caption}>
      {items.map((c) => (
        <div key={c.usage} className="grid gap-1 border-b border-rule px-4 py-3 last:border-0">
          <dt className="overflow-x-auto whitespace-pre font-mono text-[12.5px] text-ink">{c.usage}</dt>
          <dd className="text-[14px] leading-relaxed text-graphite">{c.does}</dd>
        </div>
      ))}
    </dl>
  );
}

const PLACEMENT: Command[] = [
  {
    usage: "heijunka run [--kind heavy|sim|agent|check|dev] [--workload <name>] [--host auto|<name> | --lease <ref>]\n             [--gate] [--landing] [--wait[=1h]] [--commit <rev> | --snapshot] [--warm-pool[=N]] [--needs a,b] -- <cmd>",
    does: (
      <>
        Run one command on the host with room, then release the lease. Exits with the command&apos;s code, 75 when no host has room, or 69 when the command
        never started. <A href="/docs/placement">Placement</A> explains every flag.
      </>
    ),
  },
  {
    usage: "heijunka hosts [--caps | --json | --names]",
    does: "Each host's load, free memory, pressure, swap, leases, simulators, queues and capabilities, what it admits now, and the last hour of refusals. --names skips the probe.",
  },
  {
    usage: "heijunka lease acquire [--kind <kind>] [--workload <name>] [--host auto|<name>] [--needs a,b] [--ttl 2h] [--label \"...\"] [--wait]\nheijunka lease release <ref> | ls",
    does: (
      <>
        Hold a slot for work that your own agents run, such as a unit of subagent work. It prints the host and the lease ref (<C>id@host</C>). Run under it with{" "}
        <C>heijunka run --lease &lt;ref&gt;</C>.
      </>
    ),
  },
  { usage: "heijunka metrics [--self] [--hours 24] [--json]", does: "Host telemetry samples, run metrics, the warm-pool hit rate and AIMD governor state." },
  { usage: "heijunka diagnose [--hours 24] [--json]", does: "Flags fleet skew, swap contention, kind mis-sizing, warm-pool starvation and runtime regressions." },
  { usage: "heijunka ui [--port 4820] [--host 127.0.0.1] [--open] [--install | --uninstall]", does: <>The live dashboard. See <A href="#ui">heijunka ui</A>.</> },
];

const ORCHESTRATION: Command[] = [
  { usage: "heijunka chat [--harness <id>]", does: "Talk to the orchestrator in an interactive session on any harness, built-in or custom." },
  { usage: "heijunka orchestrate [--bind]", does: "Print the orchestrator context. --bind makes this session the orchestrator. /orchestrate runs it for you." },
  {
    usage: "heijunka send <to|auto> \"<text>\" [--urgent] [--thread <id>]\nheijunka send <to|auto> --task --done-when \"...\" --evidence test-output,diff [--worktree | --in-place] [--host auto|<name>] \"<brief>\"",
    does: "Send mail, or hand off a task with a contract. Write tasks get an independent verifier. --host places the task on the host with room first.",
  },
  { usage: "heijunka inbox | reply <id> \"<text>\" | thread <id> | status", does: "Read mail, answer in the same thread, show a thread, and list instances, sessions, tasks and unread threads." },
  { usage: "heijunka task ls | show | start | complete | fail", does: "Tasks and their contracts." },
  { usage: "heijunka verify <task> --verdict pass|fail \"<reasons>\"", does: "Give the independent verdict on a task you verify. A write task closes only on a pass." },
  {
    usage: "heijunka program create | ls | show | set | workstream | add | rm | land | decide | answer",
    does: "Programs: tasks grouped in workstreams, with landing events and the decisions that wait on you.",
  },
  {
    usage: "heijunka report --program <name> [--html <file> | --json | --linear-md] [--remote <ssh-host>]...",
    does: "One progress page per program, or a Linear state block. --remote merges another host's state.",
  },
  { usage: "heijunka ask | answer <id> \"<text>\"", does: "Open questions from agents to you, and your answers. The asking agent resumes." },
  { usage: "heijunka role ls | show | set | new | rm | approve | install", does: "Manage roles. A new role needs your approval." },
  { usage: "heijunka memory ls | read | write | forget | promote | proposals | approve | reject", does: "Manage the three memory layers and their proposals." },
  { usage: "heijunka route \"<brief>\" [--role r] [--json]", does: "Explain what the router would pick. It sends nothing." },
];

const LIFECYCLE: Command[] = [
  { usage: "heijunka init [--yes] [--roles a,b] [--install]", does: "Set up config, starter roles, plugins, skills and this repository. Safe to run again." },
  { usage: "heijunka doctor [--probe] [--fleet] [--json]", does: "Check paths, harnesses, models, hook latency and config. --fleet checks every host." },
  { usage: "heijunka config show [--role <name>] [--project <dir>] [--json]", does: "Show the merged config and the layer that set each value." },
  {
    usage: "heijunka pstack status | sync [--dry-run] [--force] | install [--yes]",
    does: (
      <>
        The optional pstack layer. See <A href="/docs/harnesses#pstack">pstack and /orchestrate</A>.
      </>
    ),
  },
  { usage: "heijunka watch [--once] [--install | --uninstall]", does: "Retry stranded mail, clear stale locks, drain the queue, and step the AIMD governor. --install keeps it running." },
  { usage: "heijunka pin | unpin | attach <instance>", does: "Long-lived agents: a Claude Code background session, or Codex in tmux." },
  { usage: "heijunka schedule add <to> \"<cron>\" --brief \"...\" | ls | rm <id>", does: "Scheduled jobs that send mail on a five-field cron (macOS launchd)." },
  { usage: "heijunka worktree ls | prune", does: "Task worktrees. prune removes closed, clean ones." },
  { usage: "heijunka mcp", does: "The stdio MCP server: mail, task, program and placement tools." },
  { usage: "heijunka hook <event> --harness claude|codex", does: "The hook entry point for SessionStart, UserPromptSubmit, PostToolUse and Stop." },
  {
    usage: 'heijunka hook guard [--command "<cmd>"] [--dir <dir>] [--mode advise|block] [--json]',
    does: "A PreToolUse command guard driven by the heijunka.yml workloads, gates and capabilities. It suggests the heijunka run command to use.",
  },
  { usage: "heijunka audit --thread <id>", does: "Rebuild a thread's timeline from the append-only audit log." },
  { usage: "heijunka version", does: "Print the version." },
];

export default function Cli() {
  return (
    <article>
      <DocHeader href={HREF} />
      <DocMeta href={HREF} />
      <P>
        Every command is a short process that exits. Run <C>heijunka help</C> for the full list, including the optional scout, secrets and iMessage bridge.
      </P>

      <H2 id="placement-commands">Placement and telemetry</H2>
      <Commands caption="Placement commands" items={PLACEMENT} />

      <H2 id="orchestration-commands">Orchestration, mail and contracts</H2>
      <Commands caption="Orchestration commands" items={ORCHESTRATION} />

      <H2 id="lifecycle-commands">Lifecycle and integrations</H2>
      <Commands caption="Lifecycle commands" items={LIFECYCLE} />

      <H2 id="config">Config layers</H2>
      <P>heijunka merges config from seven layers. A later layer wins.</P>
      <OL>
        <li>Built-in defaults</li>
        <li>
          <C>~/.config/heijunka/fleet.yaml</C>
        </li>
        <li>
          <C>~/.config/heijunka/policy.yaml</C>
        </li>
        <li>
          <C>~/.config/heijunka/local.yaml</C>
        </li>
        <li>
          <C>~/.config/heijunka/roles/&lt;role&gt;.yaml</C> (roles only)
        </li>
        <li>
          The project file: <C>heijunka.yml</C>, <C>heijunka.yaml</C>, <C>.heijunka.yml</C>, <C>.heijunka.yaml</C>, then the same two names under{" "}
          <C>.agents/heijunka/</C>
        </li>
        <li>CLI flags and task fields</li>
      </OL>
      <P>
        Objects merge deeply. Named lists merge item by item on their key: <C>hosts</C> and <C>workloads</C> by <C>name</C>, <C>queues</C> by <C>name</C>,{" "}
        <C>capabilities.rules</C> by <C>when</C>. Other lists and scalars replace. <C>fleet</C>, <C>policy</C> and <C>local</C> also read as <C>.yml</C>. Every value remembers the
        layer that set it, and <C>heijunka config show</C> prints both.
      </P>
      <CodeBlock
        className="mt-5"
        title="~/.config/heijunka/local.yaml"
        code={`# Only this machine: a bigger reserve on the shared workstation entry
hosts:
  - name: workstation
    limits: { mem_reserve_gib: 16 }`}
      />

      <H2 id="ui">heijunka ui</H2>
      <P>
        A local dashboard on <C>http://127.0.0.1:4820</C>. The server polls the fleet in one shared loop and streams snapshots over server-sent events, so
        every open tab shares one SSH mux.
      </P>
      <Table
        caption="Dashboard views"
        head={["Key", "View", "Shows"]}
        rows={[
          ["1", "Graph", "Hosts, repos, agents, tasks, leases, landing trains and mail as a live force graph"],
          ["2", "3D Space", "The same fleet in 3D: drag to orbit, scroll to zoom, click to inspect"],
          ["3", "Flow & Metrics", "A Gantt of runs per host with warm-pool hits, plus telemetry samples and run metrics"],
          ["4", "Diagnose & Tune", "The diagnose report, a refusal heatmap by caller and cause, AIMD governors and tune events"],
          ["5", "Work & Projects", "Task briefs, branches and worktrees, registered agent sessions and live local CLI processes, by project"],
        ]}
      />
      <P>
        Press <C>/</C> to filter hosts, agents, leases and tasks, and <C>P</C> to pause the stream. <C>--open</C> opens a browser.
      </P>

      <H2 id="services">Background services</H2>
      <P>
        heijunka has no daemon you must run. A few commands can install a background job. Every label starts with <C>ai.heijunka.</C>, and heijunka refuses
        to manage any job outside that prefix.
      </P>
      <Table
        caption="ai.heijunka services"
        head={["Label", "Installed by", "Runs on"]}
        rows={[
          [<C key="1">ai.heijunka.watch</C>, <C key="1b">heijunka watch --install</C>, "launchd (KeepAlive) or systemd --user"],
          [<C key="2">ai.heijunka.ui</C>, <C key="2b">heijunka ui --install</C>, "launchd or systemd --user"],
          [<C key="3">ai.heijunka.schedule.&lt;id&gt;</C>, <C key="3b">heijunka schedule add</C>, "launchd"],
          [<C key="4">ai.heijunka.scout</C>, <C key="4b">heijunka scout schedule</C>, "launchd"],
          [<C key="5">ai.heijunka.bridge.*</C>, <C key="5b">heijunka bridge imessage install</C>, "launchd"],
        ]}
      />
      <P>
        On macOS the agents live in <C>~/Library/LaunchAgents</C>. On Linux the units live in <C>~/.config/systemd/user</C> as <C>heijunka-&lt;name&gt;.service</C>
        , for example <C>heijunka-watch.service</C>. <C>heijunka watch --install</C> on Linux also enables user linger, so the watcher keeps running after you
        log out of SSH.
      </P>

      <H2 id="environment">Environment</H2>
      <Table
        caption="Environment variables"
        head={["Variable", "Meaning"]}
        rows={[
          [<C key="1">HEIJUNKA_HOME</C>, "One root for config and state, for tests and sandboxes"],
          [<C key="2">HEIJUNKA_CONFIG_HOME</C>, <>Config root (default <C key="2d">~/.config/heijunka</C>)</>],
          [<C key="3">HEIJUNKA_STATE_HOME</C>, <>State root (default <C key="3d">~/.local/state/heijunka</C>)</>],
          [<C key="4">HEIJUNKA_HOST</C>, "Force which fleet host this machine is"],
          [<C key="5">HEIJUNKA_LEASE</C>, <>Set inside a run: a nested <C key="5d">heijunka run</C> of the same kind reuses it</>],
          [<C key="6">HEIJUNKA_SECRET_&lt;NAME&gt;</C>, "A secret's value. It overrides the keychain item."],
        ]}
      />
      <Note>
        Exit codes: <C>0</C> success, <C>75</C> no host has room now, <C>69</C> the command never started. A run passes through its command&apos;s own code.
      </Note>

      <Pager href={HREF} />
    </article>
  );
}
