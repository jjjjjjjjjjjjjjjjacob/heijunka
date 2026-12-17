import { CodeBlock } from "@/components/code-block";
import { A, C, DocHeader, H2, Note, OL, P, Pager, Table, UL } from "@/components/prose";
import { howTo } from "@/lib/jsonld";
import { SITE } from "@/lib/site";
import { DocMeta, docMetadata } from "./doc-meta";

const HREF = "/docs";

export const metadata = docMetadata(HREF);

const QUICKSTART = howTo(HREF, "Install heijunka and place a first run across two machines", [
  { name: "Install", anchor: "install", text: "Run npx heijunka init, or install globally with npm i -g heijunka, bun add -g heijunka, or the install script." },
  {
    name: "Set up",
    anchor: "first-run",
    text: "Run heijunka init. It detects your harnesses, writes ~/.config/heijunka/policy.yaml, installs the starter roles and scaffolds .agents/heijunka/ in the repository.",
  },
  { name: "Check", anchor: "first-run", text: "Run heijunka doctor --probe. Add --fleet to check every host." },
  { name: "List the machines", anchor: "fleet", text: "List each machine in ~/.config/heijunka/fleet.yaml by its SSH alias and role. Omit caps and limits by default so admission scales from live CPU and RAM." },
  {
    name: "Name the workloads",
    anchor: "project",
    text: "In heijunka.yaml, name the full gates, the capability checks and the workloads with their kinds, costs and needs.",
  },
  {
    name: "Place work",
    anchor: "project",
    text: "Run heijunka run -- <command>. It runs on the host with the most headroom, or exits 75 and names the bottleneck on every host.",
  },
  { name: "Orchestrate", anchor: "first-run", text: "Type /orchestrate in a Claude Code, Codex or other session, or run heijunka chat from a shell." },
]);

export default function Quickstart() {
  return (
    <article>
      <DocHeader href={HREF} />
      <DocMeta href={HREF} extra={[QUICKSTART]} />

      <H2 id="install">Install</H2>
      <P>Run directly with <C>npx heijunka</C>, or install globally to put <C>heijunka</C> on your PATH.</P>
      <CodeBlock
        className="mt-5"
        title="terminal"
        code={`npx heijunka init         # run without a global install
npm i -g heijunka
bun add -g heijunka
curl -fsSL ${SITE.url}/install.sh | sh

heijunka version          # 0.1.0`}
      />
      <UL>
        <li>
          The unscoped <C>heijunka</C> package (supporting <C>npx heijunka</C>) pulls the matching prebuilt binary from <C>@heijunka/darwin-arm64</C>,{" "}
          <C>@heijunka/darwin-x64</C>, <C>@heijunka/linux-x64</C> or <C>@heijunka/linux-arm64</C>. npm installs only the one that matches your machine. On any
          other platform the launcher runs the bundled JavaScript on Bun 1.3 or later.
        </li>
        <li>
          The <A href="/install.sh">install script</A> downloads the matching binary from the latest GitHub release into <C>~/.local/bin</C>. With no release
          for your platform, it falls back to <C>bun add -g</C>, then <C>npm i -g</C>.
        </li>
        <li>
          From source: clone the repository, run <C>bun install</C>, then <C>bun run link</C>. That compiles <C>dist/heijunka</C> and links it into{" "}
          <C>~/.local/bin</C>.
        </li>
      </UL>

      <H2 id="mental-model">Mental model</H2>
      <P>
        Heijunka is the Toyota Production System term for production leveling: spread work evenly across the line instead of piling it on one station.
        heijunka applies it to coding agents. Six nouns cover the whole tool.
      </P>
      <Table
        caption="heijunka concepts"
        head={["Noun", "What it is"]}
        rows={[
          ["Host", <>A machine in <C>fleet.yaml</C>. heijunka reads its live load, memory, pressure, swap and simulators when work starts, over SSH.</>],
          [
            "Lease",
            <>
              A slot of one kind (<C>heavy</C>, <C>check</C>, <C>sim</C>, <C>agent</C>, <C>dev</C>) on one host. It reserves that kind&apos;s cost for its
              whole life.
            </>,
          ],
          ["Run", <><C>heijunka run</C> takes a lease, runs one command under it, and releases it when the command ends.</>],
          ["Role", <>A persistent agent definition (backend, reviewer, mobile, …). A role in a project is an instance, addressed as <C>role@project</C>.</>],
          ["Task", "A contract handed to a role: a brief, a done-when condition, the evidence it needs, and an independent verifier."],
          ["Mail", "A SQLite inbox that every harness reads and writes, through MCP and turn-boundary hooks."],
        ]}
      />
      <P>
        There is no daemon and no control plane. Each command is a short process: it reads your config, probes hosts over SSH, writes state to SQLite under{" "}
        <C>~/.local/state/heijunka</C>, and exits. <C>heijunka watch</C> is optional. It retries stranded mail and clears stale locks from launchd or systemd.
      </P>

      <H2 id="first-run">First run</H2>
      <OL>
        <li>
          <C>heijunka init</C> detects your harnesses, writes <C>~/.config/heijunka/policy.yaml</C> with only the values you change, installs the starter roles,
          and scaffolds <C>.agents/heijunka/</C> in the current repository. It asks before it touches <C>~/.claude</C> or <C>~/.codex</C>, and it is safe to
          run again.
        </li>
        <li>
          <C>heijunka doctor --probe</C> checks paths, harnesses, models, hooks and config. Add <C>--fleet</C> to check every host.
        </li>
        <li>
          Start an orchestrator. Inside an existing Claude Code, Codex or other session, type <C>/orchestrate</C>. From a shell, run <C>heijunka chat</C>{" "}
          (add <C>--harness codex</C>, <C>agy</C>, <C>opencode</C>, <C>pi</C> or a custom adapter id).
        </li>
        <li>
          <C>heijunka ui --open</C> opens the floor at <C>http://127.0.0.1:4820</C>.
        </li>
      </OL>

      <H2 id="fleet">fleet.yaml: the machines</H2>
      <P>
        List your machines once. Every machine can share the same file: heijunka finds itself by <C>hostnames</C> or <C>match</C>, treats that entry as local,
        and reaches the others over SSH. Omit <C>caps</C> and <C>limits</C> by default so live admission and the AIMD governor scale each host automatically
        from its cores, usable RAM, pressure and swap paging.
      </P>
      <CodeBlock
        className="mt-5"
        title="~/.config/heijunka/fleet.yaml"
        code={`hosts:
  - name: workstation
    ssh: workstation              # an alias from ~/.ssh/config
    hostnames: [workstation.local]
    role: worker
  - name: linux-worker
    ssh: linux-worker
    match: { os: linux, arch: x64 }
    role: worker
    tags: [docker, linux]
  - name: laptop
    ssh: laptop
    hostnames: [laptop.local]
    role: interactive             # placement prefers workers for background work`}
      />
      <Table
        caption="Host fields"
        head={["Field", "Meaning"]}
        rows={[
          [<C key="n">name</C>, "Lowercase letters, digits, - or _. Unique in the fleet."],
          [<C key="s">ssh</C>, <>The SSH alias, or <C>null</C> for this machine. At most one host can be <C>null</C>.</>],
          [<C key="h">hostnames · match</C>, <>How a shared file finds the local host. <C>HEIJUNKA_HOST</C> overrides both.</>],
          [<C key="r">role</C>, <><C>worker</C>, <C>build</C>, <C>interactive</C> or <C>general</C>. Role weight 0.15 biases placement.</>],
          [<C key="c">caps</C>, "Optional hard caps on live leases per kind. Leave unset so live admission and the AIMD governor size the host dynamically; add caps only to reserve headroom for unrelated workloads."],
          [<C key="l">limits · costs</C>, <>Optional overrides for default limits and per-kind costs. Leave unset by default. See <A href="/docs/placement">Placement</A>.</>],
          [<C key="t">tags · priority · repo_roots</C>, "Static capabilities, a tie-break bias, and where each repository lives on that host."],
        ]}
      />

      <H2 id="project">heijunka.yaml: the project</H2>
      <P>
        A project file names its workloads, its full gates and the capabilities its commands need. heijunka reads the first of <C>heijunka.yml</C>,{" "}
        <C>heijunka.yaml</C>, <C>.heijunka.yml</C> and <C>.heijunka.yaml</C> at the repository root, then the same two names under{" "}
        <C>.agents/heijunka/</C>.
      </P>
      <CodeBlock
        className="mt-5"
        title="heijunka.yaml"
        code={`gates:
  commands: [check]               # "bun run check" is a full gate

capabilities:
  checks:
    xcode: xcodebuild -version    # passes when it exits 0 on that host, now
    docker: docker info
  rules:
    - { when: xcodebuild, needs: [xcode] }

workloads:
  unit:
    kind: check
    match: ["test:unit"]
  e2e:
    kind: heavy
    cores: 6
    mem_gib: 10
    needs: [docker]
    match: ["test:e2e"]
  ios:
    kind: sim
    needs: [xcode]`}
      />
      <P>Now place work. A command that matches a workload pattern takes that workload&apos;s kind, cost and needs.</P>
      <CodeBlock
        className="mt-5"
        title="terminal"
        code={`heijunka hosts --caps                  # what every host admits now
heijunka run -- bun run test:unit      # workload "unit": a check
heijunka run -- bun run test:e2e       # workload "e2e": heavy, only on a host with docker
heijunka run --workload ios -- xcodebuild test -scheme App`}
      />
      <Note>
        A run with no room exits 75 and names the bottleneck on every host. Add <C>--wait</C> (or <C>--wait=30m</C>) to wait for the first host with room.
      </Note>

      <H2 id="files">Where files live</H2>
      <Table
        caption="heijunka paths"
        head={["Path", "Holds"]}
        rows={[
          [<C key="1">~/.config/heijunka/fleet.yaml</C>, "Hosts. Shared across machines."],
          [<C key="2">~/.config/heijunka/policy.yaml</C>, "Models, router, limits, adapters, pstack, runs, workloads."],
          [<C key="3">~/.config/heijunka/local.yaml</C>, "Per-machine overrides that you do not share."],
          [<C key="4">~/.config/heijunka/roles/</C>, <>One <C>&lt;role&gt;.yaml</C> plus <C>&lt;role&gt;.md</C> per role.</>],
          [<C key="5">~/.local/state/heijunka/</C>, "SQLite state, run directories, and the append-only JSONL audit log."],
        ]}
      />
      <P>
        <C>HEIJUNKA_CONFIG_HOME</C> and <C>HEIJUNKA_STATE_HOME</C> move each root. <C>HEIJUNKA_HOME</C> moves both, for tests and sandboxes. See{" "}
        <A href="/docs/cli#config">config layers</A> for precedence.
      </P>

      <Pager href={HREF} />
    </article>
  );
}
