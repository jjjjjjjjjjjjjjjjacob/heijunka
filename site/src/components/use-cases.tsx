// "Where people use heijunka": four setups, each with a small schematic. Every mechanism named here is
// in the CLI and documented in /docs; the schematics are drawings, not measurements.

import { Ticks } from "@/app/docs/faq/ticks";

const INK = "#dde2db";
const DIM = "#8a929a";
const LINE = "#2c3237";
const BODY = "#1b1f23";
const GO = "#34c27a";
const HOLD = "#f2b51d";
const STOP = "#f0503f";
const AGENT = "#a99ee0";
const WARM = "#62c6c0";
const MONO = { fontFamily: "var(--font-mono)", fontVariationSettings: '"wdth" 87.5' } as const;

function Code({ children }: { children: React.ReactNode }) {
  return <code className="text-[0.86em] text-ink">{children}</code>;
}

function T({ x, y, children, fill = DIM, size = 9, anchor = "start", weight = 400 }: { x: number; y: number; children: React.ReactNode; fill?: string; size?: number; anchor?: "start" | "middle" | "end"; weight?: number }) {
  return (
    <text x={x} y={y} fill={fill} fontSize={size} textAnchor={anchor} fontWeight={weight} style={MONO}>
      {children}
    </text>
  );
}

function Lamp({ x, y, color, pulse = false, id }: { x: number; y: number; color: string; pulse?: boolean; id: string }) {
  return (
    <g className={pulse ? "lamp-pulse" : undefined}>
      <circle cx={x} cy={y} r={6} fill={color} opacity={0.35} filter={`url(#${id}-glow)`} />
      <circle cx={x} cy={y} r={2.6} fill={color} />
    </g>
  );
}

function Frame({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return (
    <svg viewBox="0 0 360 140" role="img" aria-label={label} className="block h-auto w-full">
      <defs>
        <pattern id={`${id}-dots`} width="12" height="12" patternUnits="userSpaceOnUse">
          <circle cx="1" cy="1" r="0.8" fill={LINE} />
        </pattern>
        <filter id={`${id}-glow`} x="-100%" y="-100%" width="300%" height="300%">
          <feGaussianBlur stdDeviation="2.4" />
        </filter>
        {[
          ["go", GO],
          ["agent", AGENT],
        ].map(([name, color]) => (
          <marker key={name} id={`${id}-arrow-${name}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M0,0 L8,4 L0,8 z" fill={color} />
          </marker>
        ))}
      </defs>
      <rect width="360" height="140" fill={`url(#${id}-dots)`} />
      {children}
    </svg>
  );
}

function Chip({ x, y, w, children, stroke = LINE, fill = INK }: { x: number; y: number; w: number; children: React.ReactNode; stroke?: string; fill?: string }) {
  return (
    <g>
      <rect x={x - w / 2} y={y - 9} width={w} height={14} fill="#15181b" stroke={stroke} />
      <T x={x} y={y + 1} anchor="middle" fill={fill} size={8.5}>
        {children}
      </T>
    </g>
  );
}

function LaptopStudio() {
  const id = "uc-desk";
  return (
    <Frame id={id} label="A laptop marked interactive sends a heavy test run to a Mac Studio marked worker.">
      <rect x="44" y="30" width="78" height="50" rx="3" fill={BODY} stroke={DIM} />
      {[40, 50, 60].map((y, i) => (
        <rect key={y} x="52" y={y} width={[44, 36, 50][i]} height="3" fill={i === 0 ? AGENT : LINE} />
      ))}
      <path d="M36 82 L130 82 L138 90 L28 90 Z" fill="#23292e" stroke={DIM} />
      <Lamp id={id} x={114} y={38} color={HOLD} />
      <T x={83} y={106} anchor="middle">
        laptop · interactive
      </T>
      <T x={83} y={120} anchor="middle" fill={INK}>
        you keep typing
      </T>

      <rect x="238" y="44" width="80" height="44" rx="9" fill={BODY} stroke={DIM} />
      <rect x="246" y="78" width="64" height="2" fill={LINE} />
      {[252, 260, 268].map((x) => (
        <circle key={x} cx={x} cy={70} r="1.6" fill={DIM} />
      ))}
      <Lamp id={id} x={306} y={54} color={GO} pulse />
      <T x={278} y={106} anchor="middle">
        mac studio · worker
      </T>
      <T x={278} y={120} anchor="middle" fill={INK}>
        runs the suite
      </T>

      <path d="M138 58 C 172 30, 204 30, 232 58" fill="none" stroke={GO} strokeWidth="1.6" className="flow-dash" markerEnd={`url(#${id}-arrow-go)`} />
      <Chip x={185} y={28} w={96}>
        heavy · bun test
      </Chip>
      <T x={185} y={70} anchor="middle" size={8}>
        most headroom wins
      </T>
    </Frame>
  );
}

function MacLinux() {
  const id = "uc-cap";
  return (
    <Frame id={id} label="heijunka run sends a simulator test to the Mac, where xcodebuild passes, and a Docker test to the Linux box, where docker info passes.">
      <rect x="16" y="56" width="92" height="28" fill={BODY} stroke={INK} />
      <T x={62} y={74} anchor="middle" fill={INK} size={9.5}>
        heijunka run
      </T>

      <path d="M108 66 C 150 66, 150 34, 196 34" fill="none" stroke={GO} strokeWidth="1.5" className="flow-dash" markerEnd={`url(#${id}-arrow-go)`} />
      <path d="M108 74 C 150 74, 150 106, 196 106" fill="none" stroke={GO} strokeWidth="1.5" className="flow-dash" markerEnd={`url(#${id}-arrow-go)`} />
      <Chip x={150} y={30} w={58}>
        --kind sim
      </Chip>
      <Chip x={150} y={120} w={70}>
        docker test
      </Chip>

      <rect x="200" y="14" width="140" height="40" rx="6" fill={BODY} stroke={DIM} />
      <T x={212} y={30} fill={INK} size={9.5}>
        mac · darwin/arm64
      </T>
      <T x={212} y={45} size={8.5}>
        xcodebuild -version ✓
      </T>
      <Lamp id={id} x={328} y={26} color={GO} pulse />

      <rect x="200" y="86" width="140" height="40" fill={BODY} stroke={DIM} />
      {[94, 100].map((y) => (
        <rect key={y} x="302" y={y} width="20" height="2" fill={LINE} />
      ))}
      <T x={212} y={102} fill={INK} size={9.5}>
        linux · x64
      </T>
      <T x={212} y={117} size={8.5}>
        docker info ✓
      </T>
      <Lamp id={id} x={328} y={116} color={GO} pulse />
    </Frame>
  );
}

function CrossReview() {
  const id = "uc-mail";
  const node = (x: number, y: number, name: string, role: string, anchor: "start" | "end" | "middle") => (
    <g>
      <circle cx={x} cy={y} r="13" fill={BODY} stroke={AGENT} strokeWidth="1.4" />
      <circle cx={x} cy={y} r="4" fill={AGENT} />
      <T x={anchor === "end" ? x - 20 : anchor === "start" ? x + 20 : x} y={y - 2} anchor={anchor} fill={INK} size={9.5}>
        {name}
      </T>
      <T x={anchor === "end" ? x - 20 : anchor === "start" ? x + 20 : x} y={y + 11} anchor={anchor} size={8.5}>
        {role}
      </T>
    </g>
  );
  return (
    <Frame id={id} label="A Codex agent sends a task through one shared inbox, a Claude Code agent reviews it, and the verdict comes back. Antigravity, OpenCode and Pi share the same inbox.">
      <ellipse cx="180" cy="52" rx="26" ry="7" fill="#23292e" stroke={DIM} />
      <path d="M154 52 L154 82 A26 7 0 0 0 206 82 L206 52" fill={BODY} stroke={DIM} />
      <ellipse cx="180" cy="52" rx="26" ry="7" fill="#23292e" stroke={DIM} />
      <T x={180} y={72} anchor="middle" fill={INK} size={8.5}>
        inbox
      </T>
      <T x={180} y={102} anchor="middle" size={8}>
        one SQLite store
      </T>

      {node(42, 42, "Codex", "writes", "start")}
      {node(318, 42, "Claude Code", "reviews", "end")}
      <path d="M56 48 C 100 70, 124 70, 150 66" fill="none" stroke={AGENT} strokeWidth="1.5" className="flow-dash" markerEnd={`url(#${id}-arrow-agent)`} />
      <path d="M210 66 C 240 70, 270 66, 304 48" fill="none" stroke={AGENT} strokeWidth="1.5" className="flow-dash" markerEnd={`url(#${id}-arrow-agent)`} />
      <path d="M310 30 C 260 4, 100 4, 50 30" fill="none" stroke={GO} strokeWidth="1.3" className="flow-dash" markerEnd={`url(#${id}-arrow-go)`} />
      <Chip x={98} y={80} w={36}>
        task
      </Chip>
      <Chip x={180} y={14} w={70} stroke={GO} fill={GO}>
        verdict · pass
      </Chip>

      <g>
        {[0, 1, 2].map((i) => (
          <circle key={i} cx={156 + i * 24} cy={124} r="5" fill={BODY} stroke={AGENT} strokeOpacity={0.6} />
        ))}
        <path d="M180 90 L180 116" stroke={LINE} strokeDasharray="2 3" />
        <T x={240} y={127} size={8.5}>
          Antigravity · OpenCode · Pi
        </T>
      </g>
    </Frame>
  );
}

function Worktrees() {
  const id = "uc-pool";
  return (
    <Frame id={id} label="Two warm pool slots keep node_modules, so a matching dependency hash skips the install. When an agent dies, the holder sees its stdin close and stops every process group of the run.">
      <T x={18} y={20} fill={INK} size={9.5}>
        warm pool
      </T>
      {[0, 1].map((i) => {
        const y = 32 + i * 30;
        return (
          <g key={i}>
            <rect x="18" y={y} width="140" height="22" fill={BODY} stroke={DIM} />
            <rect x="24" y={y + 6} width="10" height="10" fill={WARM} />
            <T x={42} y={y + 14.5} fill={INK} size={8.5}>
              slot {i + 1} · node_modules
            </T>
          </g>
        );
      })}
      <T x={18} y={106} size={8.5}>
        hash matches → skip install
      </T>
      <T x={18} y={120} size={8.5} fill={WARM}>
        no cold reinstall
      </T>

      <rect x="196" y="16" width="64" height="26" fill={BODY} stroke={STOP} />
      <T x={228} y={33} anchor="middle" fill={STOP} size={8.5}>
        agent ✕
      </T>
      <T x={268} y={33} size={8}>
        SIGKILL
      </T>
      <path d="M228 42 L228 64" stroke={DIM} strokeWidth="1.4" strokeDasharray="3 3" />
      <T x={234} y={57} size={8}>
        stdin closes
      </T>
      <rect x="196" y="64" width="64" height="24" fill={BODY} stroke={INK} />
      <T x={228} y={80} anchor="middle" fill={INK} size={8.5}>
        holder
      </T>
      {[0, 1, 2].map((i) => {
        const x = 186 + i * 30;
        return (
          <g key={i}>
            <path d={`M228 88 L${x + 12} 106`} stroke={LINE} />
            <rect x={x} y="106" width="24" height="16" fill={BODY} stroke={DIM} />
            <path d={`M${x + 4} 110 L${x + 20} 118 M${x + 20} 110 L${x + 4} 118`} stroke={STOP} strokeWidth="1.2" />
          </g>
        );
      })}
      <Lamp id={id} x={320} y={96} color={STOP} />
      <T x={344} y={114} anchor="end" size={8}>
        every group stops
      </T>
    </Frame>
  );
}

const CASES = [
  {
    tag: "heijunka run · placement",
    title: "Laptop + Mac Studio or desktop",
    before: "Three agents run test suites on the laptop you type on. The desktop on the shelf sits idle.",
    after:
      "Mark the laptop `interactive` and the desktop `worker`. Each heavy run goes to the host with the most headroom, with a bias toward workers, so the laptop stays responsive.",
    command: "heijunka run --kind heavy --snapshot -- bun test",
    art: <LaptopStudio />,
  },
  {
    tag: "capabilities · fleet.yaml",
    title: "A Mac and a Linux Docker box",
    before: "Integration tests need Docker on Linux. Simulator tests need Xcode on a Mac. Agents guess, and guess wrong.",
    after: "Capability checks such as `docker info` and `xcodebuild -version` send each run to a host where the check passes now.",
    command: "heijunka run --kind sim -- xcodebuild test -scheme App",
    art: <MacLinux />,
  },
  {
    tag: "heijunka send · mcp · hooks",
    title: "Claude Code + Codex + Antigravity, OpenCode or Pi",
    before: "One agent writes the change and grades its own work. Handing it to another provider means copy and paste.",
    after:
      "One SQLite inbox, an MCP server and turn-boundary hooks carry mail and contracted tasks across five harnesses. A write task closes only after an independent reviewer passes it.",
    command: 'heijunka send backend --task --done-when "bun test passes on a clean tree" "Add retry with backoff"',
    art: <CrossReview />,
  },
  {
    tag: "warm pool · teardown",
    title: "Parallel agent worktrees",
    before: "Every fresh worktree reinstalls dependencies from cold. A killed agent leaves test runners on a remote host.",
    after:
      "Warm pool slots keep `node_modules`, and heijunka skips the install when the dependency hash matches. When the caller dies, even by SIGKILL, every process group of the run stops.",
    command: "heijunka run --kind check --commit HEAD -- bun test src/hosts",
    art: <Worktrees />,
  },
] as const;

export function UseCases() {
  return (
    <section id="where" aria-labelledby="where-title" className="border-t border-rule">
      <div className="mx-auto max-w-[1240px] px-5 py-16 md:px-8 md:py-20">
        <div className="grid grid-cols-1 gap-x-10 gap-y-5 lg:grid-cols-12">
          <div className="lg:col-span-5">
            <p className="font-mono text-[12px] text-mute">who it is for</p>
            <h2 id="where-title" className="wide mt-3 text-[1.875rem] font-bold leading-[1.05] tracking-[-0.01em] md:text-[2.25rem]">
              Where people use heijunka
            </h2>
          </div>
          <p className="max-w-[60ch] self-end text-[15px] leading-relaxed text-graphite lg:col-span-7">
            heijunka is for the developer whose agents outgrew one machine, or one provider. Find the setup that looks like your desk. Each fix is a mechanism in the
            CLI, not a rule that an agent has to remember.
          </p>
        </div>
        <div className="mt-10 grid grid-cols-1 gap-4 md:grid-cols-2">
          {CASES.map((c) => (
            <article key={c.title} className="flex min-w-0 flex-col border border-rule bg-sheet">
              <div className="border-b border-rule bg-panel">{c.art}</div>
              <div className="flex flex-1 flex-col gap-3 px-5 py-4">
                <p className="font-mono text-[11px] text-mute">{c.tag}</p>
                <h3 className="semiwide text-[1.2rem] font-bold leading-tight tracking-[-0.005em]">{c.title}</h3>
                <p className="text-[14px] leading-relaxed text-graphite">
                  <span className="plate mr-2 text-stop-ink">Before</span>
                  {c.before}
                </p>
                <p className="text-[14px] leading-relaxed text-graphite">
                  <span className="plate mr-2 text-go-ink">With heijunka</span>
                  <Ticks text={c.after} code={Code} />
                </p>
                <pre className="mt-auto overflow-x-auto border border-rule bg-paper px-3 py-2 text-[12px] leading-relaxed text-ink">
                  <code>{c.command}</code>
                </pre>
              </div>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
