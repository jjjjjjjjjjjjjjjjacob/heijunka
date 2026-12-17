// The FAQ, in one place. /docs/faq, the landing page, both FAQPage JSON-LD blocks and
// public/docs/faq.md all come from this list. Text in backticks renders as code.

export type Question = {
  id: string;
  /** The short label in the docs sidebar. */
  title: string;
  q: string;
  /** A self-contained answer. The landing page and the FAQPage JSON-LD quote it. */
  short: string;
  body: string[];
  code?: { title: string; code: string }[];
  related: { href: string; label: string }[];
  /** Also answer it on the landing page. */
  home?: boolean;
};

export const QUESTIONS: Question[] = [
  {
    id: "swap-thrash",
    title: "Parallel agents and swap",
    q: "How do I stop parallel Claude Code or Codex agents from crashing or swap-thrashing my Mac?",
    short:
      "Run each heavy command through `heijunka run`. Before the command starts, heijunka reads load, memory pressure and swap paging on every host, and it starts the command only where room remains after it. When no host has room, the run exits 75 and names the cause, so the agent waits or moves the work instead of piling on.",
    body: [
      "Parallel agents each start their own test suites, builds and simulators. Together they can ask for more memory than the machine has. macOS then compresses memory and pages it to swap, and every agent slows down or times out.",
      "`heijunka run --kind heavy -- bun test` takes a heavy lease first. A heavy lease reserves 5 cores and 8 GiB until the command ends. The host admits it only if load per core stays at or below 1.0 and available memory stays above the reserve. The reserve is the larger of 2 GiB and 10% of memory.",
      "On macOS, heijunka reads `kern.memorystatus_vm_pressure_level`, the level that the kernel itself acts on. It refuses work while pressure is above normal. Paging faster than 64 pages/s, in either direction, refuses all work. Pages written to swap at 1 page/s or more refuse heavy and sim work.",
      "Leftover swap with no paging does not block work. A host can hold gigabytes of swap from an old overload and still admit work while its swap counters stand still.",
      "Add `--wait=30m` to wait for room instead of exiting 75. To catch an agent that forgets the wrapper, register `heijunka hook guard` as a PreToolUse hook. It advises or blocks a command that matches a workload or a full gate in `heijunka.yaml`, and it prints the `heijunka run` command to use.",
    ],
    code: [
      {
        title: "terminal",
        code: `heijunka hosts --caps                            # what each host admits now
heijunka run --kind heavy -- bun test            # exits 75 when no host has room
heijunka run --kind heavy --wait=30m -- bun test # waits up to 30 minutes for room`,
      },
    ],
    related: [
      { href: "/docs/placement#admission", label: "Admission math" },
      { href: "/docs/placement#swap", label: "Swap paging, not swap size" },
      { href: "/blog/60-refusals-over-swap-nobody-was-using", label: "60 refusals over swap nobody was using" },
    ],
    home: true,
  },
  {
    id: "cross-provider-mail",
    title: "Mail between harnesses",
    q: "How do I send tasks and messages between Claude Code, Codex, Antigravity, OpenCode, and Pi?",
    short:
      "Use `heijunka send`. All five harnesses share one SQLite mail store. A message to an idle agent wakes it in a headless run with the mail in its prompt, and its answer goes back to the sender. Hand-started Claude Code and Codex sessions also get the `heijunka mcp` tools, and hooks deliver new mail to them at turn boundaries.",
    body: [
      "A role names its harness in `~/.config/heijunka/roles/<role>.yaml`. The sender addresses the role and does not need to know which provider runs it.",
      "An address is a role, `<role>@<project>[#n]`, an instance id, `user`, or `auto` to let the router pick. `heijunka reply <id>` answers in the same thread. `heijunka thread <id>` shows the whole thread.",
      "A task is mail with a contract: a brief, a done-when condition that anyone can check, the evidence it needs, and an independent verifier. Add `--worktree` to give a write task its own git worktree.",
      "Claude Code gets heijunka's MCP server through `--mcp-config`. Codex gets it through `-c` overrides, so nothing in `~/.codex` changes. The hooks run at `SessionStart`, `UserPromptSubmit`, `PostToolUse` and `Stop`.",
      "Loops stop at 12 hops per thread and a spawn depth of 3. An overflow goes to you instead of spinning. Agent mail is written in ASD-STE100 Simplified Technical English, and heijunka lints it.",
    ],
    code: [
      {
        title: "terminal",
        code: `heijunka send reviewer "Check the retry change on branch task/retry."
heijunka send backend --task \\
  --done-when "bun test passes on a clean tree" \\
  --evidence test-output,diff \\
  --worktree \\
  "Add retry with backoff to the webhook sender"
heijunka inbox`,
      },
    ],
    related: [
      { href: "/docs/harnesses#mail", label: "Cross-provider mail" },
      { href: "/docs/harnesses#contracts", label: "Verified task contracts" },
    ],
    home: true,
  },
  {
    id: "mac-linux-placement",
    title: "Docker, simulators, Mac and Linux",
    q: "How do I balance agent builds, Docker integration tests, and iOS simulators across Mac and Linux machines?",
    short:
      "List the machines in `fleet.yaml`, define capability checks such as `docker info` and `xcodebuild -version` in `heijunka.yaml`, and run each command through `heijunka run`. Each run goes to a host where its checks pass now and the most headroom remains.",
    body: [
      "`fleet.yaml` names each host by its SSH alias. Every machine can share the same file. Each machine finds its own entry by `hostnames` or `match` and treats that entry as local.",
      "A capability check passes when its command exits 0 on that host at that moment. A workload in `heijunka.yaml` gives a command pattern a kind, a cost and the checks it needs. The built-in capabilities are the platform, the architecture and the host role: `darwin`, `macos`, `linux`, `arm64`, `x64`, `amd64`, and the role names.",
      "A `sim` lease reserves 4 cores and 8 GiB. By default a host admits at most max(1, floor(memory GiB / 16)) booted simulators, so a 64 GiB Mac runs 4 at a time.",
      "Placement scores every host that admits the work. The score is the headroom, plus a 0.15 bias toward `worker` and `build` hosts for heavy, check and gate work, plus 0.01 × priority. The highest score wins, so background work goes to worker hosts before the interactive laptop.",
      "`--snapshot` sends your uncommitted edits to the chosen host as a temporary commit. Your index and working tree do not change. `--commit <rev>` runs an existing commit.",
    ],
    code: [
      {
        title: "heijunka.yaml",
        code: `capabilities:
  checks:
    xcode: xcodebuild -version    # passes when it exits 0 on that host, now
    docker: docker info

workloads:
  e2e:
    kind: heavy
    needs: [docker]
    match: ["test:e2e"]
  ios:
    kind: sim
    needs: [xcode]`,
      },
      {
        title: "terminal",
        code: `heijunka run -- bun run test:e2e                  # heavy, only on a host with docker
heijunka run --workload ios -- xcodebuild test -scheme App
heijunka run --kind check --snapshot -- bun test src/api`,
      },
    ],
    related: [
      { href: "/docs#fleet", label: "fleet.yaml" },
      { href: "/docs#project", label: "heijunka.yaml" },
      { href: "/blog/load-75-on-one-machine-9-on-the-other", label: "Load 75 on one machine, 9 on the other" },
    ],
    home: true,
  },
  {
    id: "exit-codes",
    title: "Exit 75 and 69",
    q: "Why does heijunka return exit code 75 or 69 instead of queuing blindly?",
    short:
      "Exit 75 (EX_TEMPFAIL) means no host can admit the work now, and stderr names every host and cause. Exit 69 (EX_UNAVAILABLE) means heijunka could not start the command, and no part of it ran. The calling agent learns at once why the work did not start, so it can wait, free a host or route the work elsewhere.",
    body: [
      "A queue that the agent cannot see hides two facts: why the work waits, and whether it will start at all. An agent that cannot see the queue may retry and start the same work a second time.",
      "The exit 75 message names the bottleneck on each host: load per core, memory after the work, memory pressure, swap paging, simulators, caps, gates and landings. It also lists the leases that hold the host. The orchestrator gets a `placement:<kind>` notice, once per host and cause per 10 minutes.",
      "Exit 69 means one of these: the host did not answer, the commit did not reach it, the work tree could not be made, or the heijunka there is too old. The command is not at fault, so try again later.",
      "Any other exit code is the command's own. Do not pipe `heijunka run` into `tail`, because the pipe hides that code.",
      "To queue on purpose, add `--wait` or `--wait=30m`. The run prints which host holds it back, waits up to that time, and starts on the first host with room. `runs.default_wait` in `policy.yaml` sets a default wait.",
    ],
    code: [
      {
        title: "stderr · exit 75",
        code: `heijunka: no host can admit heavy work "bun test".
linux-worker: 1.0 GB memory available with this work (reserve 3.2 GB); swap grows: 4.0 pages/s to swap (limit 1 for heavy and sim work), with swap 2.2 GB in use; 1 heavy lease: test:e2e (backend@app)
laptop: 3.0 GB memory available with this work (reserve 3.6 GB); 1 agent lease: orchestrator (orchestrator@app)
Heijunka told orchestrator@app. Try again later, or add --wait.`,
      },
    ],
    related: [{ href: "/docs/placement#exit-codes", label: "Exit 75 and exit 69" }],
    home: true,
  },
  {
    id: "pstack",
    title: "pstack and /orchestrate",
    q: "How do I use Lauren Tan's poteto-mode (pstack) with /orchestrate outside Cursor?",
    short:
      "Run `heijunka pstack install --yes`, then type `/orchestrate` in any session. heijunka clones the reviewed pin of `cursor/plugins` (pstack v0.15.51), installs the official `pstack@cursor-plugins` plugin in Claude Code, and pairs the upstream skills with a runtime adapter doc for Codex, Antigravity, OpenCode and Pi.",
    body: [
      "pstack is Lauren Tan's (@poteto) set of engineering playbooks, and poteto-mode is its main skill. Its upstream is the `cursor/plugins` repository.",
      "`heijunka pstack install` prints the steps, and `--yes` runs them. heijunka sparse-clones commit `c6a1d764` into its state directory. In Claude Code, it adds the pinned `cursor-plugins` marketplace and installs `pstack@cursor-plugins`. For the other runtimes, it pairs `pstack/skills/` with a short doc that maps pstack's tools to that runtime.",
      "heijunka writes one `pstack-models.md` sheet per runtime from your heijunka model policy. `heijunka pstack sync` rewrites the sheets. `heijunka pstack status` shows the clone, the plugin and the skills.",
      "`/orchestrate` loads poteto-mode when pstack is installed. A focused task runs in the session under the matching playbook. A multi-role, cross-provider or multi-machine goal runs `heijunka orchestrate --bind` and splits into contracted tasks.",
      "heijunka never depends on pstack. Without it, `/orchestrate` keeps the same discipline and says once how to add pstack. Set `pstack.repo` and `pstack.ref` in `policy.yaml` to use another fork or commit.",
    ],
    code: [
      {
        title: "terminal",
        code: `heijunka pstack install           # show the steps
heijunka pstack install --yes     # run them
heijunka pstack status            # clone, plugin and skills state
heijunka pstack sync              # rewrite the model sheets from policy`,
      },
    ],
    related: [
      { href: "/docs/harnesses#pstack", label: "pstack and /orchestrate" },
      { href: "https://github.com/cursor/plugins/tree/main/pstack", label: "pstack upstream" },
    ],
    home: true,
  },
  {
    id: "no-daemon",
    title: "No daemon or account",
    q: "Does heijunka require a daemon, cloud account, or control plane?",
    short:
      "No. Each heijunka command is a short process. It reads YAML config, probes hosts over SSH, writes state to SQLite under `~/.local/state/heijunka`, and exits. heijunka needs no account and no hosted service.",
    body: [
      "Each machine keeps its own SQLite store and an append-only JSONL audit log. Config is YAML under `~/.config/heijunka`.",
      "A remote host needs SSH access and its own heijunka install. heijunka runs that copy over SSH to probe the host and to hold the lease.",
      "Background jobs are optional. `heijunka watch --install` retries stranded mail, clears stale locks and steps the AIMD governor. `heijunka ui --install` keeps the dashboard running. Both use launchd on macOS and systemd --user on Linux, under labels that start with `ai.heijunka.`.",
      "Each harness CLI calls its own provider with its own login. The optional Jev router classifier and the optional scout call outside APIs only after you turn them on.",
    ],
    related: [
      { href: "/docs#mental-model", label: "Mental model" },
      { href: "/docs/cli#services", label: "Background services" },
    ],
    home: true,
  },
  {
    id: "duplicate-checks",
    title: "Duplicate checks and warm pools",
    q: "How does heijunka avoid duplicate local and cloud CI checks, and how do warm worktree pools work?",
    short:
      "heijunka does not read or skip cloud CI. It stops duplicate local runs: each host runs one full gate at a time, a nested `heijunka run` reuses the outer lease, and the PreToolUse guard catches a gate command that an agent starts outside `heijunka run`. Warm pool slots keep installed dependencies, so a run skips the install when the dependency hash matches.",
    body: [
      "Keep cloud CI as the check of record on pull requests. `heijunka ui` can show recent GitHub CI runs through the `gh` CLI, next to the local runs.",
      "A full gate is a project's whole check run, named in `gates.commands`. Once it starts, it fans out far past one heavy run's cost, so each host runs one gate at a time. A second gate waits with `--wait`, or exits 75.",
      "A landing (`--landing --host <name>`) runs a merge train's gates, and it goes first. Plain heavy work waits while a landing runs or waits on that host. Checks keep running next to it when headroom allows.",
      "Inside a run, heijunka sets `HEIJUNKA_LEASE`. A nested `heijunka run` of the same kind reuses that lease instead of taking a second slot.",
      "`--snapshot` and `--commit` runs use a warm worktree pool slot on the chosen host: 2 per repository by default (`runs.warm_pool`). heijunka checks out the commit detached in the slot, cleans the tree, and keeps `node_modules` and `.turbo`.",
      "The dependency hash covers the lockfile, the root `package.json`, `bunfig.toml`, `.npmrc` and every file under `patches/`. When the hash matches, heijunka skips the install. When it changes, heijunka runs the frozen install for that lockfile, such as `bun install --frozen-lockfile` or `npm ci`.",
      "When every slot is busy, the run uses a clean temporary tree. `heijunka metrics` shows the warm-pool hit rate, and `heijunka diagnose` flags warm-pool starvation.",
    ],
    code: [
      {
        title: "terminal",
        code: `heijunka run --kind heavy --gate --wait=30m -- bun run check   # a second gate waits for the first
heijunka run --kind check --commit HEAD -- bun test src/api
heijunka run --kind heavy --snapshot --warm-pool=4 -- bun test`,
      },
    ],
    related: [
      { href: "/docs/placement#gates", label: "Full gates and landings" },
      { href: "/docs/placement#snapshots", label: "Snapshots, commits and warm pools" },
      { href: "/blog/our-ci-ran-every-check-twice", label: "Our CI ran every check twice" },
      { href: "/blog/our-merge-train-usually-carried-one-commit", label: "Our merge train usually carried one commit" },
    ],
  },
  {
    id: "security",
    title: "SSH and hook security",
    q: "What are the security boundaries of SSH placement and local hooks?",
    short:
      "heijunka adds no sandbox. A placed command runs on the remote host as your SSH user, with that user's permissions, through your own `ssh` and `~/.ssh/config`. Hooks run on your machine, read the local SQLite store, and exit 0 on any error. Run only code that you trust through heijunka.",
    body: [
      "heijunka calls the system `ssh` with `BatchMode=yes` and `ConnectTimeout=10`. It never asks for a password and stores no SSH keys. heijunka reaches a host only if your SSH config and keys already reach it.",
      "heijunka single-quotes each argument before it crosses SSH. On the remote host, heijunka's own copy makes the work tree and runs the command under a holder process.",
      "`--commit` and `--snapshot` push one commit into the host's clone of the repository, at `refs/heijunka/runs/<run-id>`. The holder removes the tree and the ref when the run ends. `heijunka watch` removes any that a killed run leaves behind.",
      "Role sandboxes (`read-only`, `write`, `yolo`) map to each harness's own flags, such as Codex `-s workspace-write`. For untrusted code, use a container, a VM or a hosted sandbox.",
      "The mail hooks run at `SessionStart`, `UserPromptSubmit`, `PostToolUse` and `Stop`. They read JSON on stdin, look up the session in the local store, and print new mail as context. A hook error never fails the session. Only `heijunka hook guard` in `block` mode can stop a tool call, and only after you register it.",
      "heijunka shows a diff and asks before it installs anything in `~/.claude` or `~/.codex`. `heijunka ui` binds to 127.0.0.1 by default. heijunka manages only background jobs whose label starts with `ai.heijunka.`. Secrets live in the OS keychain, and `HEIJUNKA_SECRET_<NAME>` overrides one.",
    ],
    related: [
      { href: "/docs/harnesses#adapters", label: "Sandbox mapping" },
      { href: "/docs/placement#teardown", label: "Teardown through stdin" },
      { href: "/docs/cli#services", label: "Background services" },
    ],
  },
];

/** The text without code marks, for JSON-LD. */
export const plain = (text: string) => text.replace(/`/g, "");

/** The whole answer as plain text: the short answer, then the body. */
export const answerText = (q: Question) => plain([q.short, ...q.body].join(" "));
