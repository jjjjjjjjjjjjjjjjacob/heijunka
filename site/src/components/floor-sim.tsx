"use client";

import { useEffect, useMemo, useReducer, useRef } from "react";
import { DEFAULT_COSTS, describeCause, type Evaluation, type FloorHost, type Lease, leaseLine, place, refusalLines, ulid } from "@/lib/floor";
import { DISPATCHES, type DispatchId, ORCHESTRATOR, SCENARIOS, type ScenarioId } from "@/lib/floor-scenarios";

type Entry = { n: number; argv: string; lines: string[]; exit: 75 | null };
type State = { scenario: ScenarioId; hosts: FloorHost[]; log: Entry[]; preview: DispatchId; n: number };
type Action =
  | { type: "scenario"; id: ScenarioId }
  | { type: "reset" }
  | { type: "preview"; id: DispatchId }
  | { type: "dispatch"; id: DispatchId; leaseId: string; expires: string };

const LOG_LIMIT = 8;

const hostsOf = (id: ScenarioId) => structuredClone(SCENARIOS.find((s) => s.id === id)!.hosts);
const dispatchOf = (id: DispatchId) => DISPATCHES.find((d) => d.id === id)!;
const initial = (scenario: ScenarioId): State => ({ scenario, hosts: hostsOf(scenario), log: [], preview: "heavy", n: 0 });

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "scenario":
      return initial(action.id);
    case "reset":
      return { ...initial(state.scenario), preview: state.preview };
    case "preview":
      return state.preview === action.id ? state : { ...state, preview: action.id };
    case "dispatch": {
      const d = dispatchOf(action.id);
      const placement = place(state.hosts, d.job);
      const n = state.n + 1;
      if (!placement.ok) {
        const entry: Entry = { n, argv: d.argv, lines: refusalLines(d.job, placement.evaluations, ORCHESTRATOR), exit: 75 };
        return { ...state, preview: action.id, n, log: [...state.log, entry].slice(-LOG_LIMIT) };
      }
      const winner = placement.evaluations.find((e) => e.host.name === placement.host)!;
      const lease: Lease = { id: action.leaseId, kind: d.job.kind, label: d.job.label, holder: d.job.holder, starting: true, ...(d.job.gate ? { gate: true } : {}) };
      const hosts = state.hosts.map((h) => (h.name === placement.host ? { ...h, leases: [...h.leases, lease] } : h));
      const entry: Entry = { n, argv: d.argv, lines: [leaseLine(lease, placement.host, winner.headroom, action.expires)], exit: null };
      return { ...state, hosts, preview: action.id, n, log: [...state.log, entry].slice(-LOG_LIMIT) };
    }
  }
}

const fmt = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
const pct = (v: number, scale: number) => `${Math.max(0, Math.min(100, (v / scale) * 100))}%`;

type Verdict = "runs" | "admits" | "refuses";
const LAMP: Record<Verdict, string> = { runs: "bg-go", admits: "bg-hold", refuses: "bg-stop" };
const TEXT: Record<Verdict, string> = { runs: "text-go", admits: "text-hold", refuses: "text-stop" };
const BORDER: Record<Verdict, string> = { runs: "border-go", admits: "border-hold", refuses: "border-stop" };
const WORD: Record<Verdict, string> = { runs: "Runs here", admits: "Admits", refuses: "Refuses" };

export function FloorSim() {
  const [state, send] = useReducer(reducer, "nominal", initial);
  const scenario = SCENARIOS.find((s) => s.id === state.scenario)!;
  const preview = dispatchOf(state.preview);
  const placement = useMemo(() => place(state.hosts, preview.job), [state.hosts, preview]);
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.log]);

  function dispatch(id: DispatchId) {
    const now = Date.now();
    send({ type: "dispatch", id, leaseId: ulid(now), expires: new Date(now + 10 * 60_000).toTimeString().slice(0, 5) });
  }

  const verdictOf = (e: Evaluation): Verdict => (!e.ok ? "refuses" : placement.ok && placement.host === e.host.name ? "runs" : "admits");
  const cost = DEFAULT_COSTS[preview.job.kind];

  return (
    <section aria-labelledby="floor-title" className="bg-panel text-panel-ink">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-panel-line px-4 py-3 md:px-5">
        <h2 id="floor-title" className="plate text-panel-ink">
          Floor · admission simulator
        </h2>
        <p className="text-[13px] text-panel-dim">
          The rules of <code className="text-panel-ink">heijunka run --host auto</code>, on three sample hosts. Each lease holds its room until you reset.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-px bg-panel-line lg:grid-cols-[minmax(0,1fr)_auto]">
        <div className="min-w-0 bg-panel px-4 py-3 md:px-5">
          <div className="plate mb-2 text-panel-dim" id="dispatch-label">
            Dispatch
          </div>
          <div role="group" aria-labelledby="dispatch-label" className="flex flex-wrap gap-2">
            {DISPATCHES.map((d) => {
              const on = d.id === state.preview;
              return (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => dispatch(d.id)}
                  onMouseEnter={() => send({ type: "preview", id: d.id })}
                  onFocus={() => send({ type: "preview", id: d.id })}
                  className={`group flex items-baseline gap-2 border px-3 py-2 text-left transition-colors ${on ? "border-panel-ink bg-panel-ink text-panel" : "border-panel-line hover:border-panel-dim"}`}
                >
                  <span className="font-mono text-[13px] font-medium">{d.title}</span>
                  <span className={`font-mono text-[11px] ${on ? "text-panel/70" : "text-panel-dim"}`}>{d.spec}</span>
                </button>
              );
            })}
            <button type="button" onClick={() => send({ type: "reset" })} className="plate border border-transparent px-3 py-2 text-panel-dim hover:text-panel-ink">
              Reset
            </button>
          </div>
        </div>
        <div className="bg-panel px-4 py-3 md:px-5">
          <div className="plate mb-2 text-panel-dim" id="scenario-label">
            Scenario
          </div>
          <div role="group" aria-labelledby="scenario-label" className="flex flex-wrap gap-2">
            {SCENARIOS.map((s) => {
              const on = s.id === state.scenario;
              return (
                <button
                  key={s.id}
                  type="button"
                  aria-pressed={on}
                  onClick={() => send({ type: "scenario", id: s.id })}
                  className={`border px-3 py-2 text-[13px] transition-colors ${on ? "border-panel-ink text-panel-ink" : "border-panel-line text-panel-dim hover:text-panel-ink"}`}
                >
                  {s.title}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-3 border-y border-panel-line px-4 py-3 md:flex-row md:items-start md:justify-between md:px-5">
        <p className="max-w-[68ch] text-[13px] leading-relaxed text-panel-dim">{scenario.note}</p>
        <p className="shrink-0 font-mono text-[12px]">
          <span className="text-panel-dim">next </span>
          {preview.title} <span className="text-panel-dim">→ </span>
          {placement.ok ? <span className="text-go">{placement.host}</span> : <span className="text-stop">exit 75</span>}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-px bg-panel-line md:grid-cols-3">
        {placement.evaluations.map((e) => (
          <HostCard key={e.host.name} e={e} verdict={verdictOf(e)} costCores={cost.cores} costMem={cost.mem} />
        ))}
      </div>

      <div className="grid grid-cols-1 gap-px border-t border-panel-line bg-panel-line lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0 bg-panel">
          <div className="plate flex items-center justify-between px-4 pt-3 text-panel-dim md:px-5">
            <span>stderr</span>
            <span className="font-mono normal-case tracking-normal">exit 75 = no host has room</span>
          </div>
          <div ref={logRef} aria-live="polite" className="h-56 overflow-y-auto px-4 pb-4 pt-2 font-mono text-[12px] leading-[1.7] md:px-5 lg:h-80">
            {state.log.length === 0 ? (
              <p className="text-panel-dim">Press a dispatch button. heijunka prints the lease it took, or the refusal for every host.</p>
            ) : (
              state.log.map((entry) => (
                <div key={entry.n} className="mb-3">
                  <div className="text-panel-dim">
                    <span className="select-none">$ </span>
                    {entry.argv}
                  </div>
                  {entry.lines.map((line, i) => (
                    <div key={i} className={`whitespace-pre-wrap break-words ${entry.exit === 75 && i === 0 ? "text-stop" : ""}`}>
                      {line}
                    </div>
                  ))}
                  <div className={entry.exit === 75 ? "text-stop" : "text-go"}>{entry.exit === 75 ? "exit 75" : "lease held · command runs"}</div>
                </div>
              ))
            )}
          </div>
        </div>
        <dl className="grid min-w-0 content-start gap-2 bg-panel px-4 py-3 font-mono text-[11px] leading-relaxed text-panel-dim md:px-5">
          <div className="plate text-panel-dim">The rule</div>
          <div>
            <dt className="text-panel-ink">load after</dt>
            <dd>(max(load1 + starting, reserved) + cost) / cores ≤ 1.00</dd>
          </div>
          <div>
            <dt className="text-panel-ink">memory after</dt>
            <dd>total − max(used + starting, reserved) − cost ≥ reserve</dd>
          </div>
          <div>
            <dt className="text-panel-ink">score</dt>
            <dd>min(cpu room, memory room) ± 0.15 role weight</dd>
          </div>
          <div className="mt-1 grid grid-cols-[1.75rem_1fr] items-center gap-x-2 gap-y-1.5" aria-hidden>
            <span className="hatch h-2.5 text-panel-dim/60 ring-1 ring-inset ring-panel-line" />
            <span>measured load1 or memory in use</span>
            <span className="h-2.5 bg-panel-ink/80" />
            <span>leases still starting (under 3 min)</span>
            <span className="h-2.5 border-l border-dashed border-panel-ink/60" />
            <span>reserved by every live lease</span>
            <span className="h-2.5 border-[1.5px] border-panel-dim" />
            <span>this dispatch</span>
            <span className="hatch h-2.5 text-stop/40" />
            <span>past the limit or into the reserve</span>
          </div>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
            {(["runs", "admits", "refuses"] as const).map((v) => (
              <span key={v} className="flex items-center gap-1.5">
                <span className={`size-2 rounded-full ${LAMP[v]}`} aria-hidden />
                {WORD[v].toLowerCase()}
              </span>
            ))}
          </div>
        </dl>
      </div>
    </section>
  );
}

function HostCard({ e, verdict, costCores, costMem }: { e: Evaluation; verdict: Verdict; costCores: number; costMem: number }) {
  const { host, terms: t } = e;
  const r = host.reading;
  const swapRate = Math.max(r.swapRate.ins, r.swapRate.outs);
  const swapRefuses = e.causes.some((c) => c.cause === "swap");
  const pressureRefuses = e.causes.some((c) => c.cause === "pressure");
  const cpuScale = t.cores * t.loadLimit * 1.25;
  const cpuBase = Math.max(t.load1 + t.startingCores, t.reservedCores);
  const memBase = Math.max(t.memUsed + t.startingMem, t.reservedMem);
  const starting = host.leases.filter((l) => l.starting);
  const bias = e.score - e.headroom;

  return (
    <article className="flex min-w-0 flex-col gap-3 bg-panel px-4 py-4 md:px-5" aria-label={`${host.name}: ${WORD[verdict]}`}>
      <header>
        <div className="flex items-center justify-between gap-3">
          <h3 className="flex items-center gap-2 font-mono text-[14px] font-medium text-panel-ink">
            <span className={`size-2.5 rounded-full ${LAMP[verdict]} ${verdict === "runs" ? "shadow-[0_0_10px_var(--color-go)]" : ""}`} aria-hidden />
            {host.name}
          </h3>
          <span className={`plate whitespace-nowrap ${TEXT[verdict]}`}>{WORD[verdict]}</span>
        </div>
        <p className="mt-1 font-mono text-[11px] text-panel-dim">
          {host.role} · {host.platform}/{host.arch} · {host.cores} cores · {host.memTotal} GB
        </p>
      </header>

      <div className="grid gap-2" aria-hidden>
        <Lane label="cpu" scale={cpuScale} limit={t.cores * t.loadLimit} limitLabel="limit">
          <div className="hatch absolute inset-y-0 left-0 text-panel-dim/60" style={{ width: pct(t.load1, cpuScale) }} />
          <Cards leases={starting} start={t.load1} scale={cpuScale} size={(l) => DEFAULT_COSTS[l.kind].cores} />
          <Marker at={t.reservedCores} scale={cpuScale} />
          <Ghost at={cpuBase} size={costCores} scale={cpuScale} verdict={verdict} />
        </Lane>
        <Lane label="mem" scale={t.memTotal} limit={t.memTotal - t.memReserve} limitLabel="reserve">
          <div className="hatch absolute inset-y-0 left-0 text-panel-dim/60" style={{ width: pct(t.memUsed, t.memTotal) }} />
          <Cards leases={starting} start={t.memUsed} scale={t.memTotal} size={(l) => DEFAULT_COSTS[l.kind].mem} />
          <Marker at={t.reservedMem} scale={t.memTotal} />
          <Ghost at={memBase} size={costMem} scale={t.memTotal} verdict={verdict} />
        </Lane>
      </div>

      <div className="overflow-x-auto font-mono text-[11px] leading-[1.75]">
        <p className="whitespace-nowrap">
          <span className="text-panel-dim">load </span>(max({fmt(t.load1)} + {fmt(t.startingCores)}, {fmt(t.reservedCores)}) + {fmt(t.costCores)}) / {t.cores} ={" "}
          <span className={t.loadAfter > t.loadLimit ? "text-stop" : "text-panel-ink"}>{t.loadAfter.toFixed(2)}</span>
        </p>
        <p className="whitespace-nowrap">
          <span className="text-panel-dim">mem </span>
          {fmt(t.memTotal)} − max({fmt(t.memUsed)} + {fmt(t.startingMem)}, {fmt(t.reservedMem)}) − {fmt(t.costMem)} ={" "}
          <span className={t.memAfter < t.memReserve ? "text-stop" : "text-panel-ink"}>{fmt(t.memAfter)}</span>
          <span className="text-panel-dim"> ≥ {fmt(t.memReserve)}</span>
        </p>
        <p className="whitespace-nowrap text-panel-dim">
          swap {fmt(r.swapUsed)} GB · <span className={swapRefuses ? "text-stop" : ""}>{fmt(swapRate)} p/s</span> · pressure{" "}
          <span className={pressureRefuses ? "text-stop" : ""}>{r.pressure}</span>
        </p>
        <p className="whitespace-nowrap">
          <span className="text-panel-dim">score </span>
          {e.ok ? (
            <>
              {e.headroom.toFixed(3)} {bias < 0 ? "−" : "+"} {Math.abs(bias).toFixed(3)} = <span className={TEXT[verdict]}>{e.score.toFixed(3)}</span>
            </>
          ) : (
            <span className="text-panel-dim">none: {e.causes.length} cause{e.causes.length === 1 ? "" : "s"}</span>
          )}
        </p>
      </div>

      {e.causes.length > 0 ? (
        <ul className="grid gap-1.5 border-l-2 border-stop pl-3 font-mono text-[11px] leading-snug text-panel-ink">
          {e.causes.map((c, i) => (
            <li key={i}>{describeCause(c)}</li>
          ))}
        </ul>
      ) : null}

      <ul className="mt-auto flex flex-wrap gap-1.5 font-mono text-[10.5px]">
        {host.leases.map((l) => (
          <li key={l.id} className={`border px-1.5 py-0.5 ${l.starting ? "border-panel-ink/60 text-panel-ink" : "border-panel-line text-panel-dim"}`}>
            {l.kind}
            {l.gate ? " gate" : l.landing ? " landing" : ""} · {l.label}
          </li>
        ))}
      </ul>
    </article>
  );
}

function Lane({ label, scale, limit, limitLabel, children }: { label: string; scale: number; limit: number; limitLabel: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[2.25rem_1fr] items-center gap-2">
      <span className="plate text-panel-dim">{label}</span>
      <div className="relative h-5 overflow-hidden bg-panel-2 ring-1 ring-inset ring-panel-line">
        <div className="hatch absolute inset-y-0 right-0 text-stop/25" style={{ left: pct(limit, scale) }} title={limitLabel} />
        <div className="absolute inset-y-0 w-px bg-panel-ink/70" style={{ left: pct(limit, scale) }} />
        {children}
      </div>
    </div>
  );
}

function Cards({ leases, start, scale, size }: { leases: Lease[]; start: number; scale: number; size: (l: Lease) => number }) {
  let at = start;
  return (
    <>
      {leases.map((l) => {
        const left = at;
        at += size(l);
        return (
          <div
            key={l.id}
            className="absolute inset-y-[3px] border-r border-panel bg-panel-ink/80 transition-[left,width] duration-300"
            style={{ left: pct(left, scale), width: pct(size(l), scale) }}
          />
        );
      })}
    </>
  );
}

function Marker({ at, scale }: { at: number; scale: number }) {
  if (at <= 0) return null;
  return <div className="absolute inset-y-0 border-l border-dashed border-panel-ink/60" style={{ left: pct(at, scale) }} />;
}

function Ghost({ at, size, scale, verdict }: { at: number; size: number; scale: number; verdict: Verdict }) {
  return (
    <div
      className={`absolute inset-y-[2px] border-[1.5px] ${BORDER[verdict]} transition-[left,width] duration-300`}
      style={{ left: pct(at, scale), width: pct(size, scale) }}
    />
  );
}
