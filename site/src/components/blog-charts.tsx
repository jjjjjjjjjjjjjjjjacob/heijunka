"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useRef, useState } from "react";
import { MACHINES, MARK, STAGES, type Stage } from "@/lib/blog";
import { CI_AFTER, CI_BEFORE, CI_CUT, CI_END, CI_RUNS, CI_SUMMARY, DATE_TICKS, hoursToDate, median, RUNNER, RUNNER_AFTER, RUNNER_BEFORE } from "@/lib/ci-data";
import { webglAvailable } from "@/lib/webgl";
import { StagePlaceholder } from "./three-kit";

const STAGE_LOADING = () => <StagePlaceholder className="h-[360px] md:h-[440px]" label="Loading 3D chart" />;
const CiWall3D = dynamic(() => import("./blog-charts-3d").then((m) => m.CiWall3D), { ssr: false, loading: STAGE_LOADING });
const CiRunner3D = dynamic(() => import("./blog-charts-3d").then((m) => m.CiRunner3D), { ssr: false, loading: STAGE_LOADING });

/* ------------------------------------------------------------------------------------------------
 * Shared pieces
 * ---------------------------------------------------------------------------------------------- */

const GRID = "#dde1da";
const AXIS = "var(--color-mute)";
const TEXT = "var(--color-graphite)";
const INK = "var(--color-ink)";
const SURFACE = "#f6f7f4";

/** The width of the chart's box, so text stays its real size on a phone. */
function useWidth(initial = 720) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.max(300, Math.round(entry.contentRect.width)));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

const linear = (d0: number, d1: number, r0: number, r1: number) => (v: number) => r0 + ((v - d0) / (d1 - d0)) * (r1 - r0);
const logScale = (d0: number, d1: number, r0: number, r1: number) => {
  const a = Math.log(d0);
  const b = Math.log(d1);
  return (v: number) => r0 + ((Math.log(Math.max(v, d0)) - a) / (b - a)) * (r1 - r0);
};
const fmt = (v: number, digits = 1) => v.toFixed(digits);

function Tip({ x, y, width, children }: { x: number; y: number; width: number; children: React.ReactNode }) {
  const w = 190;
  const left = Math.min(Math.max(8, x + 12), width - w - 8);
  return (
    <div
      role="status"
      className="pointer-events-none absolute z-10 border border-rule bg-paper px-3 py-2 font-mono text-[11px] leading-[1.6] text-ink shadow-[0_1px_0_rgba(0,0,0,0.04)]"
      style={{ left, top: Math.max(4, y - 12), width: w }}
    >
      {children}
    </div>
  );
}

function Key({ color, label, shape = "dot", hollow = false }: { color: string; label: string; shape?: "dot" | "line" | "dash" | "tick" | "bar"; hollow?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[12px] text-graphite">
      <svg width="18" height="12" aria-hidden className="shrink-0">
        {shape === "dot" ? <circle cx="9" cy="6" r="4" fill={hollow ? "none" : color} stroke={color} strokeWidth={hollow ? 1.5 : 0} /> : null}
        {shape === "line" ? <line x1="1" y1="6" x2="17" y2="6" stroke={color} strokeWidth="2" strokeLinecap="round" /> : null}
        {shape === "dash" ? <line x1="1" y1="6" x2="17" y2="6" stroke={color} strokeWidth="1.5" strokeDasharray="4 3" /> : null}
        {shape === "tick" ? <rect x="7" y="0.75" width="4" height="10.5" fill={hollow ? "none" : color} stroke={color} strokeWidth={hollow ? 1.25 : 0} /> : null}
        {shape === "bar" ? <rect x="3" y="1" width="12" height="10" rx="2" fill={color} /> : null}
      </svg>
      {label}
    </span>
  );
}

function Legend({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-wrap gap-x-4 gap-y-1 px-4 pt-3 md:px-5">{children}</div>;
}

function DataTable({ caption, head, rows }: { caption: string; head: string[]; rows: (string | number)[][] }) {
  return (
    <details className="border-t border-rule px-4 py-2 md:px-5">
      <summary className="plate cursor-pointer select-none py-1 text-mute hover:text-ink">Data</summary>
      <div className="overflow-x-auto pb-2">
        <table className="mt-2 w-full text-left text-[12.5px] tabular-nums">
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr className="border-b border-rule">
              {head.map((h) => (
                <th key={h} scope="col" className="plate whitespace-nowrap py-1.5 pr-4 text-mute">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className="border-b border-rule last:border-0">
                {r.map((c, j) => (
                  <td key={j} className={`whitespace-nowrap py-1.5 pr-4 ${j === 0 ? "text-ink" : "text-graphite"}`}>
                    {c}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function AxisText({ x, y, children, anchor = "middle" }: { x: number; y: number; children: React.ReactNode; anchor?: "start" | "middle" | "end" }) {
  return (
    <text x={x} y={y} textAnchor={anchor} fill={AXIS} fontSize="10.5" style={{ fontFamily: "var(--font-mono)", fontVariationSettings: '"wdth" 87.5' }}>
      {children}
    </text>
  );
}

/** A direct label. The surface-colored halo keeps it legible where it crosses marks. */
function Label({ x, y, children, anchor = "start", weight = 500, fill = TEXT }: { x: number; y: number; children: React.ReactNode; anchor?: "start" | "middle" | "end"; weight?: number; fill?: string }) {
  return (
    <text
      x={x}
      y={y}
      textAnchor={anchor}
      fill={fill}
      fontSize="12"
      fontWeight={weight}
      stroke={SURFACE}
      strokeWidth="4"
      strokeLinejoin="round"
      paintOrder="stroke"
      style={{ fontFamily: "var(--font-sans)" }}
    >
      {children}
    </text>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Constraint strip: edit · place · check · land · deploy, with the post's stage filled in.
 * ---------------------------------------------------------------------------------------------- */

export function ConstraintStrip({ active, waited, compact = false }: { active: Stage; waited?: string; compact?: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <ol aria-label={`Where work waited: ${active}`} className="flex items-center">
        {STAGES.map((s, i) => {
          const on = s === active;
          return (
            <li key={s} className="flex items-center">
              {i > 0 ? (
                <span aria-hidden className={`text-rule ${compact ? "px-1" : "px-1 sm:px-1.5"}`}>
                  ·
                </span>
              ) : null}
              <span
                aria-current={on ? "step" : undefined}
                className={`plate border ${compact ? "px-1.5 py-px text-[10px]" : "px-1.5 py-0.5 sm:px-2"} ${on ? "border-ink bg-ink text-paper" : "border-rule text-mute"}`}
              >
                {s}
              </span>
            </li>
          );
        })}
      </ol>
      {waited ? <span className="text-[13px] text-graphite">{waited}</span> : null}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Part 1. CI wall time, 983 runs. Hours since 2026-10-01T00:00Z, wall minutes.
 * Source: src/lib/ci-data.ts.
 * ---------------------------------------------------------------------------------------------- */


function CiWall() {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const height = 320;
  const m = { l: 40, r: 16, t: 34, b: 30 };
  const x = linear(0, CI_END, m.l, width - m.r);
  const y = logScale(0.5, 32, height - m.b, m.t);
  const before = useMemo(() => CI_RUNS.filter((r) => r.h < CI_CUT), []);
  const after = useMemo(() => CI_RUNS.filter((r) => r.h >= CI_CUT), []);
  const medB = median(before.map((r) => r.m));
  const medA = median(after.map((r) => r.m));
  const pts = CI_RUNS.map((r) => ({ ...r, px: x(r.h), py: y(r.m) }));

  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - box.left;
    const py = e.clientY - box.top;
    let best = -1;
    let dist = 16 * 16;
    pts.forEach((p, i) => {
      const d = (p.px - px) ** 2 + (p.py - py) ** 2;
      if (d < dist) {
        dist = d;
        best = i;
      }
    });
    setHover(best >= 0 ? best : null);
  }

  const hv = hover !== null ? pts[hover] : undefined;
  return (
    <div>
      <Legend>
        <Key color={MARK.wait} label="Before Nov 4: full cloud CI on every push" />
        <Key color={MARK.work} label="From Nov 4: local/cloud split + caching + orchestration" />
        <Key color={INK} shape="line" label="Median" />
      </Legend>
      <div ref={ref} className="relative px-1 md:px-2">
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={`Dot plot of 983 CI runs. Median wall time ${fmt(medB)} minutes before November 4 and ${fmt(medA)} minutes after.`}
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
          className="block touch-none"
        >
          {[1, 2, 5, 10, 20].map((v) => (
            <g key={v}>
              <line x1={m.l} x2={width - m.r} y1={y(v)} y2={y(v)} stroke={GRID} strokeWidth="1" />
              <AxisText x={m.l - 6} y={y(v) + 3.5} anchor="end">
                {v}
              </AxisText>
            </g>
          ))}
          <AxisText x={m.l - 6} y={m.t - 14} anchor="start">
            minutes, log scale
          </AxisText>
          {DATE_TICKS.map((t) => (
            <AxisText key={t.h} x={x(t.h)} y={height - m.b + 18}>
              {t.label}
            </AxisText>
          ))}
          <line x1={m.l} x2={width - m.r} y1={height - m.b} y2={height - m.b} stroke={GRID} />
          {pts.map((p, i) => (
            <circle key={i} cx={p.px} cy={p.py} r={2.6} fill={p.h < CI_CUT ? MARK.wait : MARK.work} fillOpacity={0.55} />
          ))}
          <line x1={x(CI_CUT)} x2={x(CI_CUT)} y1={m.t - 6} y2={height - m.b} stroke={MARK.limit} strokeWidth="1.5" strokeDasharray="6 4" />
          <Label x={x(CI_CUT) + 6} y={m.t - 2} weight={600} fill={INK}>
            Nov 4: local/cloud check split
          </Label>
          <line x1={x(0)} x2={x(CI_CUT)} y1={y(medB)} y2={y(medB)} stroke={INK} strokeWidth="2" strokeLinecap="round" />
          <line x1={x(CI_CUT)} x2={x(CI_END)} y1={y(medA)} y2={y(medA)} stroke={INK} strokeWidth="2" strokeLinecap="round" />
          <Label x={x(CI_CUT) - 8} y={y(medB) - 30} anchor="end" weight={600} fill={INK}>
            {`median ${fmt(medB)} min, ${before.length} runs`}
          </Label>
          <Label x={x(CI_END) - 8} y={y(medA) + 26} anchor="end" weight={600} fill={INK}>
            {`median ${fmt(medA)} min, ${after.length} runs`}
          </Label>
          {hv ? <circle cx={hv.px} cy={hv.py} r={5} fill={hv.h < CI_CUT ? MARK.wait : MARK.work} stroke={SURFACE} strokeWidth="2" /> : null}
        </svg>
        {hv ? (
          <Tip x={hv.px} y={hv.py} width={width}>
            <div>{hoursToDate(hv.h, true)} UTC</div>
            <div>{fmt(hv.m)} min wall time</div>
            <div className="text-mute">{hv.h < CI_CUT ? "before Nov 4" : "from Nov 4"}</div>
          </Tip>
        ) : null}
      </div>
    </div>
  );
}

function CiWallTable() {
  return (
    <DataTable
      caption="CI wall time by period"
      head={["Period", "Successful runs", "Median minutes", "90th percentile"]}
      rows={[
        ["Oct 1 to Nov 4", CI_BEFORE.length, fmt(CI_SUMMARY.wallBefore), "12.3"],
        ["Nov 4 to Dec 8", CI_AFTER.length, fmt(CI_SUMMARY.wallAfter), "5.1"],
      ]}
    />
  );
}

/* Part 1, second panel. Runner minutes per run for the 35 runs with job details. */

function dodge(xs: number[], r: number) {
  const placed: { x: number; dy: number }[] = [];
  return xs.map((x) => {
    for (const dy of [0, -1, 1, -2, 2, -3, 3]) {
      if (!placed.some((p) => p.dy === dy && Math.abs(p.x - x) < 2 * r + 1)) {
        placed.push({ x, dy });
        return dy;
      }
    }
    return 0;
  });
}

function CiRunner() {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<{ g: number; i: number } | null>(null);
  const m = { l: 120, r: 20, t: 22, b: 44 };
  const rowH = 92;
  const height = m.t + rowH * 2 + m.b;
  const x = logScale(2, 120, m.l, width - m.r);
  const r = 5;
  const groups = [
    { name: "Before Nov 4", runs: RUNNER.filter((d) => d.h < CI_CUT), color: MARK.wait },
    { name: "From Nov 4", runs: RUNNER.filter((d) => d.h >= CI_CUT), color: MARK.work },
  ].map((g, gi) => {
    const sorted = [...g.runs].sort((a, b) => a.m - b.m);
    const dys = dodge(
      sorted.map((d) => x(d.m)),
      r,
    );
    const cy = m.t + rowH * gi + rowH / 2 + 8;
    const top = cy + Math.min(...dys) * (2 * r + 1) - r;
    return { ...g, cy, top, med: median(g.runs.map((d) => d.m)), dots: sorted.map((d, i) => ({ ...d, px: x(d.m), py: cy + dys[i]! * (2 * r + 1) })) };
  });
  const hv = hover ? groups[hover.g]!.dots[hover.i] : undefined;
  return (
    <div>
      <div ref={ref} className="relative px-1 pt-2 md:px-2">
        <svg width={width} height={height} role="img" aria-label={`Runner minutes per run. Median ${fmt(groups[0]!.med)} before, ${fmt(groups[1]!.med)} after.`} className="block">
          {[2, 5, 10, 20, 50, 100].map((v) => (
            <g key={v}>
              <line x1={x(v)} x2={x(v)} y1={m.t} y2={height - m.b} stroke={GRID} />
              <AxisText x={x(v)} y={height - m.b + 16}>
                {v}
              </AxisText>
            </g>
          ))}
          <AxisText x={width - m.r} y={height - 6} anchor="end">
            runner minutes per run, log scale
          </AxisText>
          {groups.map((g, gi) => (
            <g key={g.name}>
              <Label x={8} y={g.cy - 3} weight={600} fill={INK}>
                {g.name}
              </Label>
              <AxisText x={8} y={g.cy + 12} anchor="start">
                {`${g.runs.length} sampled runs`}
              </AxisText>
              {g.dots.map((d, i) => (
                <circle
                  key={i}
                  cx={d.px}
                  cy={d.py}
                  r={hover && hover.g === gi && hover.i === i ? r + 1.5 : r}
                  fill={g.color}
                  stroke={SURFACE}
                  strokeWidth="2"
                  onPointerEnter={() => setHover({ g: gi, i })}
                  onPointerLeave={() => setHover(null)}
                />
              ))}
              <line x1={x(g.med)} x2={x(g.med)} y1={g.top - 4} y2={2 * g.cy - g.top + 4} stroke={INK} strokeWidth="2" />
              <Label x={x(g.med)} y={g.top - 9} anchor="middle" weight={600} fill={INK}>
                {`median ${fmt(g.med)}`}
              </Label>
            </g>
          ))}
        </svg>
        {hv ? (
          <Tip x={hv.px} y={hv.py} width={width}>
            <div>{hoursToDate(hv.h)}</div>
            <div>{fmt(hv.m)} runner minutes</div>
          </Tip>
        ) : null}
      </div>
    </div>
  );
}

function CiRunnerTable() {
  const rows = [
    { name: "Before Nov 4", runs: RUNNER_BEFORE },
    { name: "From Nov 4", runs: RUNNER_AFTER },
  ].map((g) => [g.name, g.runs.length, fmt(median(g.runs.map((d) => d.m))), fmt(Math.min(...g.runs.map((d) => d.m))), fmt(Math.max(...g.runs.map((d) => d.m)))]);
  return <DataTable caption="Runner minutes per run, sampled runs" head={["Period", "Sampled runs", "Median", "Lowest", "Highest"]} rows={rows} />;
}

/* ------------------------------------------------------------------------------------------------
 * The blog index's hero strip for a featured post: the headline numbers over a sparkline of every run.
 * ---------------------------------------------------------------------------------------------- */

function Stat({ label, from, to, unit, sub }: { label: string; from?: string; to: string; unit?: string; sub: string }) {
  return (
    <div className="min-w-0 bg-panel px-4 py-3.5 md:px-5">
      <div className="plate text-panel-dim">{label}</div>
      <div className="mt-1.5 flex items-baseline gap-2 whitespace-nowrap">
        {from ? (
          <>
            <span className="wide text-[1.15rem] font-bold text-panel-dim line-through decoration-panel-dim/60 md:text-[1.3rem]">{from}</span>
            <span className="text-panel-dim" aria-hidden>
              →
            </span>
          </>
        ) : null}
        <span className={`wide text-[1.7rem] font-extrabold leading-none tracking-[-0.01em] md:text-[2rem] ${from ? "text-go" : "text-panel-ink"}`}>{to}</span>
        {unit ? <span className="font-mono text-[11px] text-panel-dim">{unit}</span> : null}
      </div>
      <div className="mt-1 font-mono text-[10.5px] text-panel-dim">{sub}</div>
    </div>
  );
}

function CiHero({ className }: { className: string }) {
  const [ref, width] = useWidth(860);
  const [hover, setHover] = useState<number | null>(null);
  const height = 92;
  const m = { l: 10, r: 10, t: 12, b: 10 };
  const x = linear(0, CI_END, m.l, width - m.r);
  const y = logScale(2, 30, height - m.b, m.t);
  const pts = CI_RUNS.map((r) => ({ ...r, px: x(r.h), py: y(Math.min(30, r.m)) }));
  const hv = hover !== null ? pts[hover] : undefined;

  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - box.left;
    const py = e.clientY - box.top;
    let best = -1;
    let dist = 14 * 14;
    pts.forEach((p, i) => {
      const d = (p.px - px) ** 2 + ((p.py - py) * 0.35) ** 2;
      if (d < dist) {
        dist = d;
        best = i;
      }
    });
    setHover(best >= 0 ? best : null);
  }

  return (
    <figure className={`overflow-hidden border border-ink bg-panel text-panel-ink ${className}`}>
      <div className="grid grid-cols-1 gap-px bg-panel-line sm:grid-cols-3">
        <Stat label="Median wall time" from={fmt(CI_SUMMARY.wallBefore)} to={fmt(CI_SUMMARY.wallAfter)} unit="min" sub={`${CI_SUMMARY.before} runs before · ${CI_SUMMARY.after} after`} />
        <Stat label="Runner minutes per push" from={fmt(CI_SUMMARY.runnerBefore)} to={fmt(CI_SUMMARY.runnerAfter)} unit="min" sub={`median of ${CI_SUMMARY.sampled} sampled runs`} />
        <Stat label="CI runs measured" to={String(CI_SUMMARY.runs)} sub="Oct 1 to Dec 8 · deploy workflow" />
      </div>
      <div ref={ref} className="relative border-t border-panel-line">
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={`Sparkline of ${CI_SUMMARY.runs} CI runs. Median wall time fell from ${fmt(CI_SUMMARY.wallBefore)} to ${fmt(CI_SUMMARY.wallAfter)} minutes on November 4.`}
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
          className="block touch-pan-y"
        >
          <rect x={x(CI_CUT)} y={0} width={width - x(CI_CUT)} height={height} fill="#34c27a" fillOpacity={0.05} />
          {pts.map((p, i) => (
            <circle key={i} cx={p.px} cy={p.py} r={1.35} fill={p.h < CI_CUT ? "#a3acb5" : "#34c27a"} fillOpacity={0.62} />
          ))}
          <line x1={x(0)} x2={x(CI_CUT)} y1={y(CI_SUMMARY.wallBefore)} y2={y(CI_SUMMARY.wallBefore)} stroke="#dde2db" strokeWidth="1.5" />
          <line x1={x(CI_CUT)} x2={x(CI_END)} y1={y(CI_SUMMARY.wallAfter)} y2={y(CI_SUMMARY.wallAfter)} stroke="#34c27a" strokeWidth="1.5" />
          <line x1={x(CI_CUT)} x2={x(CI_CUT)} y1={0} y2={height} stroke="#dde2db" strokeDasharray="3 3" strokeOpacity={0.7} />
          {hv ? <circle cx={hv.px} cy={hv.py} r={3.5} fill={hv.h < CI_CUT ? "#dde2db" : "#34c27a"} stroke="#15181b" strokeWidth="1.5" /> : null}
        </svg>
      </div>
      <figcaption className="flex flex-wrap justify-between gap-x-4 gap-y-1 px-4 pb-2.5 pt-1 font-mono text-[10.5px] text-panel-dim md:px-5" aria-live="polite">
        <span>Oct 1</span>
        <span className={hv ? "text-panel-ink" : ""}>
          {hv ? `${hoursToDate(hv.h, true)} UTC · ${fmt(hv.m, 2)} min · ${hv.h < CI_CUT ? "before" : "after"} the proof` : "Each dot is one CI run. Nov 4: CI reads the proof."}
        </span>
        <span>Dec 8</span>
      </figcaption>
    </figure>
  );
}

/** A hero strip for the blog index, for posts that have one. */
export function PostHero({ slug, className = "" }: { slug: string; className?: string }) {
  return slug === "our-ci-ran-every-check-twice" ? <CiHero className={className} /> : null;
}

/* ------------------------------------------------------------------------------------------------
 * Figures 1 and 2 open in 3D. 2D Precision keeps the original chart; the Data table is under both.
 * ---------------------------------------------------------------------------------------------- */

type ViewMode = "3d" | "2d";

function Switchable({ three, flat, table }: { three: (onUnsupported: () => void) => React.ReactNode; flat: React.ReactNode; table: React.ReactNode }) {
  const [view, setView] = useState<ViewMode>("3d");
  const [can3d, setCan3d] = useState(true);
  useEffect(() => {
    if (!webglAvailable()) {
      setCan3d(false);
      setView("2d");
    }
  }, []);
  const unsupported = () => {
    setCan3d(false);
    setView("2d");
  };
  const btn = (on: boolean) => `plate px-3 py-1.5 transition-colors ${on ? "bg-ink text-paper" : "text-mute hover:text-ink"}`;
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule px-4 py-2 md:px-5">
        <span className="plate text-mute">{view === "3d" ? "Drag to orbit · hover for each run" : "Hover for each run"}</span>
        <div role="group" aria-label="Chart view" className="flex border border-rule">
          <button type="button" aria-pressed={view === "3d"} disabled={!can3d} onClick={() => setView("3d")} className={`${btn(view === "3d")} disabled:cursor-not-allowed disabled:opacity-40`}>
            3D Interactive
          </button>
          <button type="button" aria-pressed={view === "2d"} onClick={() => setView("2d")} className={`${btn(view === "2d")} border-l border-rule`}>
            2D Precision
          </button>
        </div>
      </div>
      {view === "3d" && can3d ? three(unsupported) : flat}
      {table}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Part 2. Admission simulator: the reviewer's replay case from the November 12 fix.
 * ---------------------------------------------------------------------------------------------- */

const SIM = { cores: 24, base: 6, cost: 5, arrivals: 12, gateDelay: 40, starting: 3, dt: 1 / 12 } as const;
type Rule = "load" | "reserve";

/** The x axis runs to 90 minutes, or further when slow arrivals push the last gate past it. */
const simMinutes = (interval: number) => Math.max(90, Math.ceil(((SIM.arrivals - 1) * interval + SIM.gateDelay + 6) / 15) * 15);

type SimResult = {
  series: { t: number; load: number; committed: number }[];
  arrivals: { t: number; admitted: boolean; after: number }[];
  crossCommitted: number | null;
  peak: number;
};

/**
 * One-minute load average (load1) of the machine's demand, in 5-second steps. Demand is the base load plus
 * 5 cores for each admitted task whose gate has started. A lease counts as starting for its first 3 minutes.
 */
function simulate(rule: Rule, interval: number): SimResult {
  const { cores, base, cost, arrivals, gateDelay, starting, dt } = SIM;
  const decay = Math.exp(-dt);
  const leases: number[] = [];
  const times = Array.from({ length: arrivals }, (_, k) => +(k * interval).toFixed(4));
  const out: SimResult = { series: [], arrivals: [], crossCommitted: null, peak: 0 };
  let load1 = base;
  let next = 0;
  const steps = Math.round(simMinutes(interval) / dt);
  for (let s = 0; s <= steps; s++) {
    const t = s * dt;
    while (next < times.length && times[next]! <= t + 1e-9) {
      const startingCost = leases.filter((a) => t - a < starting).length * cost;
      const reserved = leases.length * cost;
      const after = (rule === "load" ? load1 + startingCost + cost : Math.max(load1 + startingCost, reserved) + cost) / cores;
      const admitted = after <= 1 + 1e-9;
      if (admitted) leases.push(times[next]!);
      out.arrivals.push({ t: times[next]!, admitted, after });
      next++;
    }
    const demand = base + leases.filter((a) => t >= a + gateDelay).length * cost;
    const committed = leases.length * cost;
    if (out.crossCommitted === null && committed / cores > 1) out.crossCommitted = t;
    out.peak = Math.max(out.peak, load1 / cores);
    if (s % 3 === 0) out.series.push({ t, load: load1 / cores, committed: committed / cores });
    load1 = load1 * decay + demand * (1 - decay);
  }
  return out;
}

function pathOf(points: { x: number; y: number }[], step = false) {
  return points
    .map((p, i) => {
      if (i === 0) return `M${p.x.toFixed(1)},${p.y.toFixed(1)}`;
      if (!step) return `L${p.x.toFixed(1)},${p.y.toFixed(1)}`;
      const prev = points[i - 1]!;
      return `L${p.x.toFixed(1)},${prev.y.toFixed(1)}L${p.x.toFixed(1)},${p.y.toFixed(1)}`;
    })
    .join("");
}

function AdmissionSim() {
  const [ref, width] = useWidth();
  const [rule, setRule] = useState<Rule>("load");
  const [interval, setArrivalInterval] = useState(4);
  const [hover, setHover] = useState<number | null>(null);
  const sims = useMemo(() => ({ load: simulate("load", interval), reserve: simulate("reserve", interval) }), [interval]);
  const sim = sims[rule];
  const count = (r: SimResult) => r.arrivals.filter((a) => a.admitted).length;
  const minutes = simMinutes(interval);
  const height = 310;
  const m = { l: 40, r: 64, t: 30, b: 46 };
  const x = linear(0, minutes, m.l, width - m.r);
  const y = linear(0, 3, height - m.b, m.t);
  const at = (k: "load" | "committed") => sim.series.map((p) => ({ x: x(p.t), y: y(p[k]) }));
  const loadPts = at("load");
  const area = `${pathOf(loadPts)}L${x(minutes).toFixed(1)},${y(0).toFixed(1)}L${x(0).toFixed(1)},${y(0).toFixed(1)}Z`;
  const admitted = count(sim);
  const hv = hover !== null ? sim.series[hover] : undefined;
  const last = sim.series[sim.series.length - 1]!;
  const ticks = Array.from({ length: minutes / 15 + 1 }, (_, i) => i * 15);

  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const t = ((e.clientX - box.left - m.l) / (width - m.l - m.r)) * minutes;
    if (t < 0 || t > minutes) return setHover(null);
    setHover(Math.min(sim.series.length - 1, Math.max(0, Math.round(t / (SIM.dt * 3)))));
  }

  const btn = (on: boolean) => `border px-3 py-1.5 text-[13px] transition-colors ${on ? "border-ink bg-ink text-paper" : "border-rule text-graphite hover:border-graphite hover:text-ink"}`;
  return (
    <div>
      <div className="flex flex-wrap items-end gap-x-6 gap-y-3 border-b border-rule px-4 py-3 md:px-5">
        <div>
          <div className="plate mb-1.5 text-mute" id="sim-rule">
            Admission rule
          </div>
          <div role="group" aria-labelledby="sim-rule" className="flex flex-wrap gap-2">
            <button type="button" aria-pressed={rule === "load"} onClick={() => setRule("load")} className={btn(rule === "load")}>
              Load only · {count(sims.load)} admitted
            </button>
            <button type="button" aria-pressed={rule === "reserve"} onClick={() => setRule("reserve")} className={btn(rule === "reserve")}>
              Load + reservation · {count(sims.reserve)} admitted
            </button>
          </div>
        </div>
        <label className="grid min-w-[220px] flex-1 gap-1.5">
          <span className="plate text-mute">
            Arrival interval <span className="font-mono normal-case tracking-normal text-ink">{interval} min</span>
          </span>
          <input type="range" min={1} max={8} step={0.5} value={interval} onChange={(e) => setArrivalInterval(Number(e.target.value))} className="w-full accent-[#111316]" />
        </label>
      </div>
      <Legend>
        <Key color={MACHINES.desktop.color} shape="line" label="Measured load (load1)" />
        <Key color={INK} shape="line" label="Committed cost of live leases" />
        <Key color={MARK.work} shape="tick" label="Admitted" />
        <Key color={MARK.refused} shape="tick" hollow label="Refused, exit 75" />
      </Legend>
      <div ref={ref} className="relative px-1 md:px-2">
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={`Simulation: ${admitted} of ${SIM.arrivals} tasks admitted with the ${rule === "load" ? "load-only" : "reservation"} rule. Measured load peaks at ${fmt(sim.peak, 2)} per core.`}
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
          className="block touch-none"
        >
          {[0, 0.5, 1.5, 2, 2.5, 3].map((v) => (
            <g key={v}>
              <line x1={m.l} x2={width - m.r} y1={y(v)} y2={y(v)} stroke={GRID} />
              <AxisText x={m.l - 6} y={y(v) + 3.5} anchor="end">
                {v.toFixed(1)}
              </AxisText>
            </g>
          ))}
          <AxisText x={m.l - 6} y={m.t - 14} anchor="start">
            load per core
          </AxisText>
          {ticks.map((t) => (
            <AxisText key={t} x={x(t)} y={height - 8}>
              {t}
            </AxisText>
          ))}
          <AxisText x={width - m.r} y={height - 22} anchor="end">
            minutes
          </AxisText>
          <path d={area} fill={MACHINES.desktop.color} fillOpacity={0.1} />
          <line x1={m.l} x2={width - m.r} y1={y(1)} y2={y(1)} stroke={MARK.limit} strokeWidth="1.5" strokeDasharray="6 4" />
          <AxisText x={width - m.r + 4} y={y(1) + 3.5} anchor="start">
            limit 1.0
          </AxisText>
          <path d={pathOf(at("committed"), true)} fill="none" stroke={INK} strokeWidth="2" strokeLinejoin="round" />
          <path d={pathOf(loadPts)} fill="none" stroke={MACHINES.desktop.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
          <AxisText x={width - m.r + 4} y={y(last.load) + (Math.abs(last.load - 1) < 0.12 ? -8 : 3.5)} anchor="start">
            {fmt(last.load, 2)}
          </AxisText>
          <line x1={m.l} x2={width - m.r} y1={height - m.b + 6} y2={height - m.b + 6} stroke={GRID} />
          {sim.arrivals.map((a, i) => (
            <rect
              key={i}
              x={x(a.t) - 2}
              y={height - m.b + 1}
              width={4}
              height={11}
              fill={a.admitted ? MARK.work : SURFACE}
              stroke={a.admitted ? MARK.work : MARK.refused}
              strokeWidth={a.admitted ? 0 : 1.25}
            />
          ))}
          {hv ? (
            <g>
              <line x1={x(hv.t)} x2={x(hv.t)} y1={m.t} y2={height - m.b} stroke={MARK.limit} strokeWidth="1" />
              <circle cx={x(hv.t)} cy={y(hv.committed)} r={4} fill={INK} stroke={SURFACE} strokeWidth="2" />
              <circle cx={x(hv.t)} cy={y(hv.load)} r={4} fill={MACHINES.desktop.color} stroke={SURFACE} strokeWidth="2" />
            </g>
          ) : null}
        </svg>
        {hv ? (
          <Tip x={x(hv.t)} y={m.t + 10} width={width}>
            <div>minute {Math.round(hv.t)}</div>
            <div>measured load {fmt(hv.load, 2)}</div>
            <div>committed cost {fmt(hv.committed, 2)}</div>
          </Tip>
        ) : null}
      </div>
      <p className="px-4 pb-3 text-[13px] leading-relaxed text-graphite md:px-5">
        {admitted} of {SIM.arrivals} tasks admitted, {SIM.arrivals - admitted} refused.{" "}
        {sim.crossCommitted !== null
          ? `Committed cost passes the limit at minute ${Math.round(sim.crossCommitted)}, while measured load stays at ${fmt(SIM.base / SIM.cores, 2)}. `
          : "Committed cost stays under the limit. "}
        Measured load peaks at {fmt(sim.peak, 2)} per core
        {rule === "reserve" && sim.peak > 1 ? `: the ${admitted} gates hold ${admitted * SIM.cost} cores, and the machine's own load adds ${SIM.base}` : ""}.
      </p>
      <DataTable
        caption="Admission decisions at each arrival"
        head={["Arrival minute", "Load only", "Load + reservation"]}
        rows={sims.load.arrivals.map((a, i) => {
          const b = sims.reserve.arrivals[i]!;
          const cell = (d: { admitted: boolean; after: number }) => `${d.admitted ? "admitted" : "refused"} at ${d.after.toFixed(4)}`;
          return [a.t, cell(a), cell(b)];
        })}
      />
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Part 3. The desktop's swap refusals, 2026-11-21 19:50 to 21:50 local (03:50Z to 05:50Z on the 22nd).
 * Each entry: minutes since 19:50, desktop swap GB (2^30 bytes), desktop load per core,
 * laptop load per core (-1 when the refusal has no laptop entry), desktop GB available, swap was the only cause (1).
 * Source: the laptop's placement_refusals table.
 * ---------------------------------------------------------------------------------------------- */

const SWAP_RAW =
  "8.71,33.10,0.71,-1.00,46.7,1 21.34,33.36,2.41,2.41,37.1,0 21.35,33.36,2.41,2.41,37.1,0 21.43,33.36,2.36,2.85,38.4,0 21.49,33.36,2.27,3.53,38.4,0 22.12,33.36,2.01,5.60,40.3,0 22.13,33.36,1.94,5.60,40.3,0 22.31,33.36,1.81,6.28,40.3,0 22.98,33.34,1.41,6.18,41.0,0 23.08,33.34,1.39,6.22,41.0,0 23.21,33.34,1.37,6.08,41.0,0 23.47,33.33,1.35,6.18,41.0,0 26.05,32.94,0.71,9.95,42.9,1 29.35,32.94,0.27,2.37,44.2,1 30.22,32.94,0.27,1.15,44.2,1 30.31,32.94,0.26,1.08,44.2,1 30.73,32.94,0.23,0.85,44.2,1 30.80,32.94,0.25,0.79,44.2,1 31.34,32.93,0.85,0.78,43.5,0 32.54,32.93,2.05,1.86,41.6,0 32.61,32.93,2.25,1.75,41.6,0 33.62,32.93,2.58,3.94,41.0,0 34.52,32.93,2.33,5.05,41.6,0 34.52,32.93,2.33,5.05,41.6,0 34.52,32.93,2.33,5.05,41.6,0 40.09,32.91,0.93,1.56,39.0,0 41.61,32.90,1.26,1.75,39.7,0 41.82,32.90,1.10,1.50,39.7,0 48.21,32.90,1.39,1.13,41.0,0 49.56,32.90,0.98,0.62,41.6,0 49.93,32.90,0.95,1.10,42.2,0 55.34,32.90,0.58,0.73,45.4,1 55.57,32.90,0.58,0.75,45.4,1 60.13,32.89,0.14,0.55,45.4,1 61.78,32.87,0.15,0.57,52.5,1 62.73,32.87,0.17,0.75,52.5,1 62.93,32.87,0.17,1.01,52.5,1 65.60,32.87,0.19,1.13,53.1,1 66.27,32.87,1.13,1.03,52.5,0 70.52,32.87,1.40,0.73,52.5,0 71.00,32.87,2.02,0.83,52.5,0 71.38,32.87,2.28,0.85,52.5,0 71.57,32.87,2.11,0.74,52.5,0 72.10,32.87,1.83,1.35,52.5,0 76.74,32.86,0.85,1.37,53.1,0 76.85,32.86,0.81,1.30,53.1,0 77.46,32.86,0.61,2.29,53.1,1 81.48,32.86,0.16,0.83,52.5,1 83.29,32.86,0.19,1.29,53.8,1 83.41,32.86,0.19,1.19,53.8,1 88.44,32.86,0.18,2.00,53.8,1 90.68,32.86,0.15,5.57,53.8,1 91.29,32.86,0.15,5.78,53.8,1 96.75,32.86,0.22,0.61,52.5,1 96.91,32.86,0.22,0.56,52.5,1 98.58,32.84,0.21,1.57,52.5,1 101.06,32.84,0.93,2.79,53.8,0 101.35,32.84,1.13,2.30,53.8,0 107.91,32.84,0.33,2.32,53.8,1 108.13,32.84,0.29,2.40,53.8,1";
const SWAP = SWAP_RAW.split(" ").map((p) => {
  const [t, swap, desk, lap, avail, only] = p.split(",").map(Number) as [number, number, number, number, number, number];
  return { t, swap, desk, lap, avail, only: only === 1 };
});

const clock = (t: number) => {
  const total = 19 * 60 + 50 + t;
  const h = Math.floor(total / 60);
  const mm = Math.floor(total % 60);
  return `${h > 12 ? h - 12 : h}:${String(mm).padStart(2, "0")} p.m.`;
};

function SwapTimeline() {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const m = { l: 44, r: 86 };
  const top = { y0: 30, h: 96 };
  const band = { y0: top.y0 + top.h + 16, h: 22 };
  const bottom = { y0: band.y0 + band.h + 22, h: 150 };
  const height = bottom.y0 + bottom.h + 30;
  const x = linear(0, 120, m.l, width - m.r);
  // Swap sat between 32.8 and 33.4 GB all evening, so the axis spans 30 to 34 GB to show it against the limit.
  const ys = linear(30, 34, top.y0 + top.h, top.y0);
  const yl = logScale(0.1, 12, bottom.y0 + bottom.h, bottom.y0);
  const desk = SWAP.map((d) => ({ x: x(d.t), y: yl(d.desk) }));
  const lap = SWAP.filter((d) => d.lap >= 0).map((d) => ({ x: x(d.t), y: yl(d.lap) }));
  const swap = SWAP.map((d) => ({ x: x(d.t), y: ys(d.swap) }));
  const only = SWAP.filter((d) => d.only).length;

  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - box.left;
    let best = -1;
    let dist = 14;
    SWAP.forEach((d, i) => {
      const dd = Math.abs(x(d.t) - px);
      if (dd < dist) {
        dist = dd;
        best = i;
      }
    });
    setHover(best >= 0 ? best : null);
  }

  const hv = hover !== null ? SWAP[hover] : undefined;
  const lastDesk = desk[desk.length - 1]!;
  const lastLap = lap[lap.length - 1]!;
  return (
    <div>
      <Legend>
        <Key color={MACHINES.desktop.color} label="Desktop" />
        <Key color={MACHINES.laptop.color} label="Laptop" />
        <Key color={MARK.refused} shape="tick" label={`Refused, swap the desktop's only cause (${only})`} />
        <Key color={MARK.refused} shape="tick" hollow label={`Refused, desktop also over its load limit (${SWAP.length - only})`} />
      </Legend>
      <div ref={ref} className="relative px-1 md:px-2">
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={`Timeline of ${SWAP.length} refusals. The desktop's swap stayed between 32.8 and 33.4 GB, over its 32 GB limit, while its load per core fell as low as 0.14.`}
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
          className="block touch-none"
        >
          <Label x={m.l} y={top.y0 - 12} weight={600} fill={INK}>
            Desktop swap used, GB (axis from 30)
          </Label>
          {[30, 32, 34].map((v) => (
            <g key={v}>
              <line x1={m.l} x2={width - m.r} y1={ys(v)} y2={ys(v)} stroke={GRID} />
              <AxisText x={m.l - 6} y={ys(v) + 3.5} anchor="end">
                {v}
              </AxisText>
            </g>
          ))}
          <line x1={m.l} x2={width - m.r} y1={ys(32)} y2={ys(32)} stroke={MARK.limit} strokeWidth="1.5" strokeDasharray="6 4" />
          <AxisText x={width - m.r + 4} y={ys(32) + 3.5} anchor="start">
            limit 32
          </AxisText>
          <path d={pathOf(swap)} fill="none" stroke={MACHINES.desktop.color} strokeWidth="2" strokeLinejoin="round" />
          {swap.map((p, i) => (
            <circle key={i} cx={p.x} cy={p.y} r={3} fill={MACHINES.desktop.color} stroke={SURFACE} strokeWidth="1.5" />
          ))}
          <AxisText x={width - m.r + 4} y={ys(33.1) + 3.5} anchor="start">
            32.8–33.4
          </AxisText>

          {SWAP.map((d, i) => (
            <rect
              key={i}
              x={x(d.t) - 1.75}
              y={band.y0}
              width={3.5}
              height={band.h}
              fill={d.only ? MARK.refused : SURFACE}
              stroke={MARK.refused}
              strokeWidth={d.only ? 0 : 1}
              opacity={hover === null || hover === i ? 1 : 0.55}
            />
          ))}
          <AxisText x={width - m.r + 4} y={band.y0 + 15} anchor="start">
            {`${SWAP.length} refusals`}
          </AxisText>

          <Label x={m.l} y={bottom.y0 - 8} weight={600} fill={INK}>
            Measured load per core, log scale
          </Label>
          {[0.1, 0.3, 1, 3, 10].map((v) => (
            <g key={v}>
              <line x1={m.l} x2={width - m.r} y1={yl(v)} y2={yl(v)} stroke={GRID} />
              <AxisText x={m.l - 6} y={yl(v) + 3.5} anchor="end">
                {v}
              </AxisText>
            </g>
          ))}
          <line x1={m.l} x2={width - m.r} y1={yl(1)} y2={yl(1)} stroke={MARK.limit} strokeWidth="1.5" strokeDasharray="6 4" />
          <AxisText x={width - m.r + 4} y={yl(1) - 4} anchor="start">
            limit 1.0
          </AxisText>
          <path d={pathOf(lap)} fill="none" stroke={MACHINES.laptop.color} strokeWidth="1.5" strokeOpacity={0.6} strokeLinejoin="round" />
          <path d={pathOf(desk)} fill="none" stroke={MACHINES.desktop.color} strokeWidth="1.5" strokeOpacity={0.6} strokeLinejoin="round" />
          {lap.map((p, i) => (
            <circle key={`l${i}`} cx={p.x} cy={p.y} r={3.5} fill={MACHINES.laptop.color} stroke={SURFACE} strokeWidth="1.5" />
          ))}
          {desk.map((p, i) => (
            <circle key={`d${i}`} cx={p.x} cy={p.y} r={3.5} fill={MACHINES.desktop.color} stroke={SURFACE} strokeWidth="1.5" />
          ))}
          <Label x={Math.min(lastLap.x + 8, width - m.r + 4)} y={lastLap.y - 6}>
            Laptop
          </Label>
          <Label x={Math.min(lastDesk.x + 8, width - m.r + 4)} y={lastDesk.y + 14}>
            Desktop
          </Label>
          {[10, 40, 70, 100].map((t) => (
            <AxisText key={t} x={x(t)} y={height - 8}>
              {clock(t)}
            </AxisText>
          ))}
          {hv ? <line x1={x(hv.t)} x2={x(hv.t)} y1={top.y0} y2={bottom.y0 + bottom.h} stroke={MARK.limit} strokeWidth="1" /> : null}
        </svg>
        {hv ? (
          <Tip x={x(hv.t)} y={band.y0} width={width}>
            <div>{clock(hv.t)}</div>
            <div>desktop swap {fmt(hv.swap, 2)} GB</div>
            <div>desktop load {fmt(hv.desk, 2)}/core</div>
            <div>laptop load {hv.lap >= 0 ? `${fmt(hv.lap, 2)}/core` : "not recorded"}</div>
            <div>desktop free {fmt(hv.avail)} GB</div>
            <div className="text-mute">{hv.only ? "swap was the desktop's only cause" : "desktop also over its load limit"}</div>
          </Tip>
        ) : null}
      </div>
      <DataTable
        caption="Refusals that named the desktop's swap"
        head={["Group", "Refusals", "Desktop swap, GB", "Desktop load per core", "Desktop free, GB"]}
        rows={[
          ["Swap the only cause", only, "32.84 to 33.10", "0.14 to 0.71", "42.9 to 53.8"],
          ["Also over the load limit", SWAP.length - only, "32.84 to 33.36", "0.81 to 2.58", "37.1 to 53.8"],
          ["All", SWAP.length, "32.84 to 33.36", "0.14 to 2.58", "37.1 to 53.8"],
        ]}
      />
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Part 4. Merge train: sizes started and landed, and expected landings per run.
 * Started: 155 train runs by changes at start (results.log). Landed: 87 runs by changes landed (train logs).
 * ---------------------------------------------------------------------------------------------- */

const STARTED = [121, 22, 9, 1, 1, 1, 0, 0];
const LANDED = [73, 8, 5, 1, 0, 0, 0, 0];

const expected = (n: number, f: number) => n * (1 - f) ** n;

function niceMax(v: number) {
  for (const s of [0.5, 1, 1.5, 2, 3, 4, 5, 6]) if (v <= s) return s;
  return Math.ceil(v);
}

function TrainBars({ width }: { width: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const height = 260;
  const m = { l: 36, r: 8, t: 22, b: 40 };
  const band = (width - m.l - m.r) / 8;
  const bar = Math.min(22, (band - 10) / 2);
  const y = linear(0, 130, height - m.b, m.t);
  const roundedTop = (bx: number, v: number) => {
    if (v === 0) return "";
    const top = y(v);
    const base = y(0);
    const rr = Math.min(4, (base - top) / 2, bar / 2);
    return `M${bx},${base}V${top + rr}Q${bx},${top} ${bx + rr},${top}H${bx + bar - rr}Q${bx + bar},${top} ${bx + bar},${top + rr}V${base}Z`;
  };
  return (
    <div className="relative">
      <svg width={width} height={height} role="img" aria-label="Train runs by size. 121 of 155 started with one change. Of 87 that landed, 73 landed one change." className="block">
        {[0, 40, 80, 120].map((v) => (
          <g key={v}>
            <line x1={m.l} x2={width - m.r} y1={y(v)} y2={y(v)} stroke={GRID} />
            <AxisText x={m.l - 6} y={y(v) + 3.5} anchor="end">
              {v}
            </AxisText>
          </g>
        ))}
        <AxisText x={m.l - 6} y={m.t - 10} anchor="start">
          runs
        </AxisText>
        {STARTED.map((s, i) => {
          const cx = m.l + band * i + band / 2;
          const a = cx - bar - 1;
          const b = cx + 1;
          const l = LANDED[i]!;
          return (
            <g key={i} onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover(null)}>
              <rect x={m.l + band * i} y={m.t} width={band} height={height - m.t - m.b} fill="transparent" />
              <path d={roundedTop(a, s)} fill={MARK.wait} opacity={hover === null || hover === i ? 1 : 0.6} />
              <path d={roundedTop(b, l)} fill={MARK.work} opacity={hover === null || hover === i ? 1 : 0.6} />
              {s > 0 ? (
                <AxisText x={a + bar / 2} y={y(s) - 4}>
                  {s}
                </AxisText>
              ) : null}
              {l > 0 ? (
                <AxisText x={b + bar / 2} y={y(l) - 4}>
                  {l}
                </AxisText>
              ) : null}
              <AxisText x={cx} y={height - m.b + 16}>
                {i + 1}
              </AxisText>
            </g>
          );
        })}
        <AxisText x={(m.l + width - m.r) / 2} y={height - 6}>
          changes in the run
        </AxisText>
      </svg>
      {hover !== null ? (
        <Tip x={m.l + band * hover + band / 2} y={m.t + 20} width={width}>
          <div>{hover + 1} {hover === 0 ? "change" : "changes"}</div>
          <div>{STARTED[hover]} runs started</div>
          <div>{LANDED[hover]} runs landed</div>
        </Tip>
      ) : null}
    </div>
  );
}

function BatchCurve({ width, f }: { width: number; f: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const height = 260;
  const m = { l: 36, r: 16, t: 22, b: 40 };
  const vals = Array.from({ length: 8 }, (_, i) => expected(i + 1, f));
  const best = vals.indexOf(Math.max(...vals));
  const top = niceMax(Math.max(...vals) * 1.12);
  const x = linear(1, 8, m.l + 14, width - m.r - 14);
  const y = linear(0, top, height - m.b, m.t);
  const ticks = [0, top / 2, top];
  const pts = vals.map((v, i) => ({ x: x(i + 1), y: y(v) }));
  const bp = pts[best]!;
  return (
    <div className="relative">
      <svg width={width} height={height} role="img" aria-label={`Expected landings per run at a ${Math.round(f * 100)}% failure rate. Best batch size ${best + 1}, ${fmt(vals[best]!, 2)} per run.`} className="block">
        {ticks.map((v) => (
          <g key={v}>
            <line x1={m.l} x2={width - m.r} y1={y(v)} y2={y(v)} stroke={GRID} />
            <AxisText x={m.l - 6} y={y(v) + 3.5} anchor="end">
              {v % 1 === 0 ? v : v.toFixed(2)}
            </AxisText>
          </g>
        ))}
        <AxisText x={m.l - 6} y={m.t - 10} anchor="start">
          landings per run
        </AxisText>
        <path d={pathOf(pts)} fill="none" stroke={MARK.limit} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        {pts.map((p, i) => (
          <g key={i} onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover(null)}>
            <circle cx={p.x} cy={p.y} r={12} fill="transparent" />
            <circle cx={p.x} cy={p.y} r={i === best ? 6 : 4} fill={i === best ? MARK.work : MARK.wait} stroke={SURFACE} strokeWidth="2" />
            <AxisText x={p.x} y={height - m.b + 16}>
              {i + 1}
            </AxisText>
          </g>
        ))}
        <Label x={Math.min(bp.x, width - m.r - 70)} y={bp.y - 14} anchor="middle" weight={600} fill={INK}>
          {`best: ${best + 1}, ${fmt(vals[best]!, 2)} per run`}
        </Label>
        <AxisText x={(m.l + width - m.r) / 2} y={height - 6}>
          batch size n
        </AxisText>
      </svg>
      {hover !== null ? (
        <Tip x={pts[hover]!.x} y={pts[hover]!.y} width={width}>
          <div>batch of {hover + 1}</div>
          <div>{fmt(vals[hover]!, 3)} landings per run</div>
        </Tip>
      ) : null}
    </div>
  );
}

function MergeTrain() {
  const [ref, width] = useWidth();
  const [pct, setPct] = useState(29);
  const f = pct / 100;
  const wide = width >= 640;
  const panel = wide ? Math.floor((width - 24) / 2) : width;
  const vals = Array.from({ length: 8 }, (_, i) => expected(i + 1, f));
  const best = vals.indexOf(Math.max(...vals));
  const preset = (on: boolean) => `border px-2.5 py-1 text-[12.5px] ${on ? "border-ink bg-ink text-paper" : "border-rule text-graphite hover:border-graphite hover:text-ink"}`;
  return (
    <div>
      <div className="flex flex-wrap items-end gap-x-6 gap-y-3 border-b border-rule px-4 py-3 md:px-5">
        <label className="grid min-w-[220px] flex-1 gap-1.5">
          <span className="plate text-mute">
            Failure rate f <span className="font-mono normal-case tracking-normal text-ink">{pct}%</span>
          </span>
          <input type="range" min={5} max={50} step={1} value={pct} onChange={(e) => setPct(Number(e.target.value))} className="w-full accent-[#111316]" />
        </label>
        <div role="group" aria-label="Measured failure rates" className="flex flex-wrap gap-2">
          <button type="button" aria-pressed={pct === 29} onClick={() => setPct(29)} className={preset(pct === 29)}>
            29%, all failures
          </button>
          <button type="button" aria-pressed={pct === 20} onClick={() => setPct(20)} className={preset(pct === 20)}>
            20%, hook failures
          </button>
        </div>
      </div>
      <Legend>
        <Key color={MARK.wait} shape="bar" label="Runs started, by size" />
        <Key color={MARK.work} shape="bar" label="Runs landed, by changes landed" />
        <Key color={MARK.work} label="Best batch size" />
      </Legend>
      <div ref={ref} className={`grid gap-6 px-1 pt-1 md:px-2 ${wide ? "grid-cols-2" : "grid-cols-1"}`}>
        <TrainBars width={panel} />
        <BatchCurve width={panel} f={f} />
      </div>
      <p className="px-4 pb-3 text-[13px] leading-relaxed text-graphite md:px-5">
        At f = {pct}%, the best batch is {best + 1}, with {fmt(vals[best]!, 2)} landings per run. A batch of 8 lands {fmt(vals[7]!, 2)}.
      </p>
      <DataTable
        caption="Train runs by size, and expected landings per run"
        head={["Changes", "Runs started", "Runs landed", `Expected per run at ${pct}%`]}
        rows={STARTED.map((s, i) => [i + 1, s, LANDED[i]!, fmt(vals[i]!, 3)])}
      />
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * The registry the post page uses: the Markdown names a chart by id.
 * ---------------------------------------------------------------------------------------------- */

export const CHART_IDS = ["ci-wall", "ci-runner", "admission-sim", "swap-timeline", "merge-train"] as const;

export function BlogChart({ id }: { id: string }) {
  switch (id) {
    case "ci-wall":
      return <Switchable three={(off) => <CiWall3D onUnsupported={off} />} flat={<CiWall />} table={<CiWallTable />} />;
    case "ci-runner":
      return <Switchable three={(off) => <CiRunner3D onUnsupported={off} />} flat={<CiRunner />} table={<CiRunnerTable />} />;
    case "admission-sim":
      return <AdmissionSim />;
    case "swap-timeline":
      return <SwapTimeline />;
    case "merge-train":
      return <MergeTrain />;
    default:
      return null;
  }
}
