"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useReducer, useRef } from "react";
import {
  DEFAULT_COSTS,
  describeCause,
  type Evaluation,
  type FloorHost,
  type Lease,
  leaseLine,
  place,
  refusalLines,
  SWAP_PAGES_PER_S,
  ulid,
} from "@/lib/floor";
import { DISPATCHES, type DispatchId, ORCHESTRATOR, SCENARIOS, type ScenarioId } from "@/lib/floor-scenarios";
import type { FloorMode, FloorPulse, Station } from "./floor-3d";
import { StagePlaceholder } from "./three-kit";

const STAGE_H = "h-[380px] sm:h-[400px] lg:h-[460px]";
const Floor3D = dynamic(() => import("./floor-3d").then((m) => m.Floor3D), {
  ssr: false,
  loading: () => <StagePlaceholder className={STAGE_H} label="Loading the 3D floor" />,
});

type Entry = { n: number; argv: string; lines: string[]; status: "lease" | "refused" | "forced" };
type State = {
  scenario: ScenarioId;
  hosts: FloorHost[];
  log: Entry[];
  preview: DispatchId;
  n: number;
  mode: FloorMode;
  /** Runs started on each host with no admission check, in the "without heijunka" comparison. */
  forced: Record<string, number>;
  pulses: FloorPulse[];
};
type Action =
  | { type: "scenario"; id: ScenarioId }
  | { type: "reset" }
  | { type: "mode"; mode: FloorMode }
  | { type: "preview"; id: DispatchId }
  | { type: "dispatch"; id: DispatchId; leaseId: string; expires: string }
  | { type: "force"; id: DispatchId; host: string; leaseId: string };

const LOG_LIMIT = 8;
const PULSE_LIMIT = 16;
/** The comparison: the same six `bun test` runs, with and without admission. */
const COMPARE_RUNS = 6;
/** A mixed burst: two full gates serialize one per host, and overflow exits 75. */
const BURST: DispatchId[] = ["heavy", "gate", "gate", "check", "heavy"];

const hostsOf = (id: ScenarioId) => structuredClone(SCENARIOS.find((s) => s.id === id)!.hosts);
const dispatchOf = (id: DispatchId) => DISPATCHES.find((d) => d.id === id)!;
const initial = (scenario: ScenarioId): State => ({ scenario, hosts: hostsOf(scenario), log: [], preview: "heavy", n: 0, mode: "leveled", forced: {}, pulses: [] });

/** Load and memory a host would carry with its leases, by the admission formula, before any new work. */
function estimate(h: FloorHost) {
  const sum = (ls: Lease[]) => ls.reduce((a, l) => ({ cores: a.cores + DEFAULT_COSTS[l.kind].cores, mem: a.mem + DEFAULT_COSTS[l.kind].mem }), { cores: 0, mem: 0 });
  const starting = sum(h.leases.filter((l) => l.starting));
  const reserved = sum(h.leases);
  const load = Math.max(h.reading.load1 + starting.cores, reserved.cores) / Math.max(1, h.cores);
  const need = Math.max(h.memTotal - h.reading.memAvailable + starting.mem, reserved.mem);
  return { load, free: h.memTotal - need };
}

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "scenario":
      return initial(action.id);
    case "reset":
      return { ...initial(state.scenario), preview: state.preview };
    case "mode":
      return { ...initial(state.scenario), preview: state.preview, mode: action.mode, pulses: state.pulses };
    case "preview":
      return state.preview === action.id ? state : { ...state, preview: action.id };
    case "dispatch": {
      const d = dispatchOf(action.id);
      const placement = place(state.hosts, d.job);
      const n = state.n + 1;
      if (!placement.ok) {
        const entry: Entry = { n, argv: d.argv, lines: refusalLines(d.job, placement.evaluations, ORCHESTRATOR), status: "refused" };
        const pulse: FloorPulse = { to: null, refused: placement.evaluations.map((e) => e.host.name), chaos: false };
        return { ...state, mode: "leveled", preview: action.id, n, log: [...state.log, entry].slice(-LOG_LIMIT), pulses: [...state.pulses, pulse].slice(-PULSE_LIMIT) };
      }
      const winner = placement.evaluations.find((e) => e.host.name === placement.host)!;
      const lease: Lease = { id: action.leaseId, kind: d.job.kind, label: d.job.label, holder: d.job.holder, starting: true, ...(d.job.gate ? { gate: true } : {}) };
      const hosts = state.hosts.map((h) => (h.name === placement.host ? { ...h, leases: [...h.leases, lease] } : h));
      const entry: Entry = { n, argv: d.argv, lines: [leaseLine(lease, placement.host, winner.headroom, action.expires)], status: "lease" };
      const pulse: FloorPulse = { to: placement.host, refused: [], chaos: false };
      return {
        ...state,
        mode: "leveled",
        hosts,
        preview: action.id,
        n,
        log: [...state.log, entry].slice(-LOG_LIMIT),
        pulses: [...state.pulses, pulse].slice(-PULSE_LIMIT),
      };
    }
    case "force": {
      const d = dispatchOf(action.id);
      const lease: Lease = { id: action.leaseId, kind: d.job.kind, label: d.job.label, holder: d.job.holder, starting: true };
      const hosts = state.hosts.map((h) => (h.name === action.host ? { ...h, leases: [...h.leases, lease] } : h));
      const target = hosts.find((h) => h.name === action.host)!;
      const { load, free } = estimate(target);
      const n = state.n + 1;
      const mem = free >= 0 ? `${fmt(free)} GB memory free` : `${fmt(-free)} GB more than its ${target.memTotal} GB of RAM`;
      const entry: Entry = { n, argv: d.job.label, lines: [`${target.name}: est. load ${load.toFixed(2)} per core (limit 1.00), ${mem}`], status: "forced" };
      const pulse: FloorPulse = { to: action.host, refused: [], chaos: true };
      return {
        ...state,
        mode: "chaos",
        hosts,
        n,
        forced: { ...state.forced, [action.host]: (state.forced[action.host] ?? 0) + 1 },
        log: [...state.log, entry].slice(-LOG_LIMIT),
        pulses: [...state.pulses, pulse].slice(-PULSE_LIMIT),
      };
    }
  }
}

const fmt = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
const pct = (v: number, scale: number) => `${Math.max(0, Math.min(100, (v / scale) * 100))}%`;

type Verdict = "runs" | "admits" | "refuses" | "swamped" | "idle";
const LAMP: Record<Verdict, string> = { runs: "bg-go", admits: "bg-hold", refuses: "bg-stop", swamped: "bg-stop", idle: "bg-panel-line" };
const TEXT: Record<Verdict, string> = { runs: "text-go", admits: "text-hold", refuses: "text-stop", swamped: "text-stop", idle: "text-panel-dim" };
const BORDER: Record<Verdict, string> = { runs: "border-go", admits: "border-hold", refuses: "border-stop", swamped: "border-stop", idle: "border-panel-line" };
const WORD: Record<Verdict, string> = { runs: "Runs here", admits: "Admits", refuses: "Refuses", swamped: "Swamped", idle: "Idle" };

const STATUS: Record<Entry["status"], { text: string; tone: string }> = {
  lease: { text: "lease held · command runs", tone: "text-go" },
  refused: { text: "exit 75", tone: "text-stop" },
  forced: { text: "no admission check · started anyway", tone: "text-stop" },
};

const COMPARE_BTN = "flex items-center gap-2 border px-3 py-2 text-[13px] font-medium transition-colors";

export function FloorSim() {
  const [state, send] = useReducer(reducer, "nominal", initial);
  const scenario = SCENARIOS.find((s) => s.id === state.scenario)!;
  const preview = dispatchOf(state.preview);
  const placement = useMemo(() => place(state.hosts, preview.job), [state.hosts, preview]);
  const logRef = useRef<HTMLDivElement>(null);
  const timers = useRef<number[]>([]);
  const chaos = state.mode === "chaos";

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.log]);

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const t of pending) window.clearTimeout(t);
    };
  }, []);

  function clearTimers() {
    for (const t of timers.current) window.clearTimeout(t);
    timers.current.length = 0;
  }

  function sequence(steps: (() => void)[], gap: number) {
    clearTimers();
    steps.forEach((step, i) => timers.current.push(window.setTimeout(step, 280 + i * gap)));
  }

  function dispatch(id: DispatchId) {
    const now = Date.now();
    send({ type: "dispatch", id, leaseId: ulid(now), expires: new Date(now + 10 * 60_000).toTimeString().slice(0, 5) });
  }

  /** Every agent runs its tests where it lives: here, the interactive machine. */
  function withoutHeijunka() {
    const host = (state.hosts.find((h) => h.role === "interactive") ?? state.hosts[state.hosts.length - 1]!).name;
    send({ type: "mode", mode: "chaos" });
    sequence(
      Array.from({ length: COMPARE_RUNS }, () => () => send({ type: "force", id: "heavy", host, leaseId: ulid(Date.now()) })),
      300,
    );
  }

  function withHeijunka() {
    send({ type: "mode", mode: "leveled" });
    sequence(
      Array.from({ length: COMPARE_RUNS }, () => () => dispatch("heavy")),
      560,
    );
  }

  function burst() {
    send({ type: "mode", mode: "leveled" });
    sequence(
      BURST.map((id) => () => dispatch(id)),
      560,
    );
  }

  const stations = useMemo<Station[]>(() => {
    const verdictOf = (e: Evaluation): Verdict => (!e.ok ? "refuses" : placement.ok && placement.host === e.host.name ? "runs" : "admits");
    return placement.evaluations.map((e) => {
      const r = e.host.reading;
      const runs = state.forced[e.host.name] ?? 0;
      return {
        name: e.host.name,
        role: e.host.role,
        platform: e.host.platform,
        arch: e.host.arch,
        cores: e.host.cores,
        memTotal: e.host.memTotal,
        verdict: chaos ? (runs > 0 ? "swamped" : "idle") : verdictOf(e),
        terms: e.terms,
        leases: e.host.leases,
        causes: e.causes.map(describeCause),
        score: e.ok ? e.score : null,
        paging: Math.max(r.swapRate.ins, r.swapRate.outs) > SWAP_PAGES_PER_S,
        ghost: !chaos,
        ...(chaos ? { runs } : {}),
      };
    });
  }, [placement, chaos, state.forced]);

  const cost = DEFAULT_COSTS[preview.job.kind];
  const swamped = chaos ? state.hosts.find((h) => (state.forced[h.name] ?? 0) > 0) : undefined;
  const est = swamped ? estimate(swamped) : null;
  const idle = state.hosts.filter((h) => !(state.forced[h.name] ?? 0)).map((h) => h.name);
  const ran = swamped ? (state.forced[swamped.name] ?? 0) : 0;
  const label = chaos
    ? `3D floor, without heijunka: ${ran} of ${COMPARE_RUNS} runs started on ${swamped?.name ?? "the laptop"}${est ? `, estimated load ${est.load.toFixed(2)} per core` : ""}. ${idle.join(" and ")} took none.`
    : `3D floor: ${stations.map((s) => `${s.name} ${WORD[s.verdict].toLowerCase()}`).join(", ")}. Next ${preview.title} goes to ${placement.ok ? placement.host : "no host: exit 75"}.`;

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
        <div className="bg-panel px-4 py-3 md:px-5 lg:col-span-2">
          <div className="plate mb-2 text-panel-dim" id="compare-label">
            Compare · six <span className="font-mono normal-case tracking-normal">bun test</span> runs
          </div>
          <div role="group" aria-labelledby="compare-label" className="flex flex-wrap gap-2">
            <button
              type="button"
              aria-pressed={chaos}
              onClick={withoutHeijunka}
              className={`${COMPARE_BTN} ${chaos ? "border-stop bg-stop/15 text-stop" : "border-panel-line text-panel-dim hover:border-stop/70 hover:text-panel-ink"}`}
            >
              <span className={`size-2 rounded-full bg-stop ${chaos ? "shadow-[0_0_10px_var(--color-stop)]" : "opacity-70"}`} aria-hidden />
              Without heijunka
            </button>
            <button
              type="button"
              aria-pressed={!chaos}
              onClick={withHeijunka}
              className={`${COMPARE_BTN} ${!chaos ? "border-go bg-go/10 text-go" : "border-panel-line text-panel-dim hover:border-go/70 hover:text-panel-ink"}`}
            >
              <span className={`size-2 rounded-full bg-go ${!chaos ? "shadow-[0_0_10px_var(--color-go)]" : "opacity-70"}`} aria-hidden />
              With heijunka
            </button>
            <button type="button" onClick={burst} className={`${COMPARE_BTN} border-panel-line text-panel-ink hover:border-panel-dim`}>
              Run 5-job burst
              <span className="font-mono text-[11px] font-normal text-panel-dim">heavy · 2 gates · check · heavy</span>
            </button>
          </div>
        </div>
        <div className="min-w-0 bg-panel px-4 py-3 md:px-5">
          <div className="plate mb-2 text-panel-dim" id="dispatch-label">
            Dispatch
          </div>
          <div role="group" aria-labelledby="dispatch-label" className="flex flex-wrap gap-2">
            {DISPATCHES.map((d) => {
              const on = d.id === state.preview && !chaos;
              return (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => {
                    clearTimers();
                    dispatch(d.id);
                  }}
                  onMouseEnter={() => send({ type: "preview", id: d.id })}
                  onFocus={() => send({ type: "preview", id: d.id })}
                  className={`group flex items-baseline gap-2 whitespace-nowrap border px-3 py-2 text-left transition-colors ${on ? "border-panel-ink bg-panel-ink text-panel" : "border-panel-line hover:border-panel-dim"}`}
                >
                  <span className="font-mono text-[13px] font-medium">{d.title}</span>
                  <span className={`font-mono text-[11px] ${on ? "text-panel/70" : "text-panel-dim"}`}>{d.spec}</span>
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => {
                clearTimers();
                send({ type: "reset" });
              }}
              className="plate border border-transparent px-3 py-2 text-panel-dim hover:text-panel-ink"
            >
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
                  onClick={() => {
                    clearTimers();
                    send({ type: "scenario", id: s.id });
                  }}
                  className={`border px-3 py-2 text-[13px] transition-colors ${on ? "border-panel-ink text-panel-ink" : "border-panel-line text-panel-dim hover:text-panel-ink"}`}
                >
                  {s.title}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="border-t border-panel-line">
        <Floor3D stations={stations} pulses={state.pulses} mode={state.mode} label={label} className={STAGE_H} />
      </div>

      <div className="flex flex-col gap-3 border-y border-panel-line px-4 py-3 md:flex-row md:items-start md:justify-between md:px-5">
        {chaos ? (
          <>
            <p className="max-w-[68ch] text-[13px] leading-relaxed text-panel-dim">
              Without heijunka, each agent runs its tests where it lives. Nothing checks for room, so every run starts on {swamped?.name ?? "the laptop"} while{" "}
              {idle.join(" and ")} take none. Press With heijunka to send the same six runs through admission.
            </p>
            <p className="shrink-0 font-mono text-[12px]">
              <span className="text-panel-dim">{swamped?.name ?? "laptop"} </span>
              <span className="text-stop">
                {ran} runs{est ? ` · est. load ${est.load.toFixed(2)}/core` : ""}
                {est && est.free < 0 ? ` · ${fmt(-est.free)} GB over RAM` : ""}
              </span>
            </p>
          </>
        ) : (
          <>
            <p className="max-w-[68ch] text-[13px] leading-relaxed text-panel-dim">{scenario.note}</p>
            <p className="shrink-0 font-mono text-[12px]">
              <span className="text-panel-dim">next </span>
              {preview.title} <span className="text-panel-dim">→ </span>
              {placement.ok ? <span className="text-go">{placement.host}</span> : <span className="text-stop">exit 75</span>}
            </p>
          </>
        )}
      </div>

      <div className="grid grid-cols-1 gap-px bg-panel-line md:grid-cols-3">
        {stations.map((st, i) => (
          <HostCard key={st.name} e={placement.evaluations[i]!} verdict={st.verdict} costCores={cost.cores} costMem={cost.mem} ghost={st.ghost} runs={st.runs} />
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
              <p className="text-panel-dim">Press Without heijunka, then With heijunka. Or press a dispatch button: heijunka prints the lease it took, or the refusal for every host.</p>
            ) : (
              state.log.map((entry) => (
                <div key={entry.n} className="mb-3">
                  <div className="text-panel-dim">
                    <span className="select-none">$ </span>
                    {entry.argv}
                  </div>
                  {entry.lines.map((line, i) => (
                    <div key={i} className={`whitespace-pre-wrap break-words ${entry.status !== "lease" && i === 0 ? "text-stop" : ""}`}>
                      {line}
                    </div>
                  ))}
                  <div className={STATUS[entry.status].tone}>{STATUS[entry.status].text}</div>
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

function HostCard({
  e,
  verdict,
  costCores,
  costMem,
  ghost,
  runs,
}: {
  e: Evaluation;
  verdict: Verdict;
  costCores: number;
  costMem: number;
  ghost: boolean;
  runs?: number;
}) {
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
          <span className={`plate whitespace-nowrap ${TEXT[verdict]}`}>
            {runs !== undefined ? `${runs} of ${COMPARE_RUNS} runs · ` : ""}
            {WORD[verdict]}
          </span>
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
          {ghost ? <Ghost at={cpuBase} size={costCores} scale={cpuScale} verdict={verdict} /> : null}
        </Lane>
        <Lane label="mem" scale={t.memTotal} limit={t.memTotal - t.memReserve} limitLabel="reserve">
          <div className="hatch absolute inset-y-0 left-0 text-panel-dim/60" style={{ width: pct(t.memUsed, t.memTotal) }} />
          <Cards leases={starting} start={t.memUsed} scale={t.memTotal} size={(l) => DEFAULT_COSTS[l.kind].mem} />
          <Marker at={t.reservedMem} scale={t.memTotal} />
          {ghost ? <Ghost at={memBase} size={costMem} scale={t.memTotal} verdict={verdict} /> : null}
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
