// Scene 3: the admission floor. Six jobs arrive. heijunka scores every host against live load and memory,
// the best score takes the lease, and the sixth job exits 75 because no host keeps its headroom.
import { useCurrentFrame, useVideoConfig } from "remotion";
import { easeOut, mix, progress, settle, usePace } from "../anim";
import { Lamp, PanelFloor, Plate } from "../components/Atoms";
import { Rise, Typed } from "../components/Text";
import { DEFAULT_COSTS, describeCause, type Cause, type Evaluation, type FloorHost, type Lease } from "../lib/floor";
import { HOST_NAMES, REFUSAL, STEPS } from "../lib/scenario";
import { C, hatch, mono, SANS, wide } from "../theme";

type Verdict = "runs" | "admits" | "refuses";
const LAMP: Record<Verdict, string> = { runs: C.go, admits: C.hold, refuses: C.stop };
const WORD: Record<Verdict, string> = { runs: "Runs here", admits: "Admits", refuses: "Refuses" };

/** The first cause, as a large figure and a small qualifier. */
function causeFigure(c: Cause): [string, string] {
  switch (c.cause) {
    case "memory":
      return [`${Math.max(0, c.after).toFixed(1)} GB free`, `reserve ${c.reserve.toFixed(1)} GB`];
    case "load":
      return [`load ${c.after.toFixed(2)}`, `per core · limit ${c.limit.toFixed(2)}`];
    case "needs":
      return [`no ${c.missing.join(", ")}`, "capability check failed"];
    case "cap":
      return [`${c.after} ${c.kind} leases`, `cap ${c.cap}`];
    default:
      return [c.cause, describeCause(c)];
  }
}

/** Local frames for each dispatch: arrive, score, commit. */
function stepTimes(t: (f: number) => number) {
  const starts = [30, 90, 114, 138, 160, 182];
  return starts.map((start, i) => ({ start: t(start), score: t(start + 8), verdict: t(start + 16), commit: t(start + (i === 0 ? 34 : 15)) }));
}

const fmt = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
const pct = (v: number, scale: number) => `${Math.max(0, Math.min(100, (v / scale) * 100))}%`;

type LaneProps = {
  label: string;
  scale: number;
  limit: number;
  measured: number;
  /** Leases still starting, laid after the measured load. */
  blocks: { size: number; p: number }[];
  reserved: number;
  ghost: { at: number; size: number; color: string; o: number } | null;
  height: number;
  labelSize: number;
};

const Lane: React.FC<LaneProps> = ({ label, scale, limit, measured, blocks, reserved, ghost, height, labelSize }) => {
  let at = measured;
  return (
    <div style={{ display: "grid", gridTemplateColumns: `${labelSize * 2.9}px 1fr`, alignItems: "center", gap: 12 }}>
      <span style={{ ...mono(labelSize, 500), color: C.panelDim }}>{label}</span>
      <div style={{ position: "relative", height, background: C.panel, boxShadow: `inset 0 0 0 2px ${C.panelLine}`, overflow: "hidden" }}>
        <div style={{ position: "absolute", top: 0, bottom: 0, left: pct(limit, scale), right: 0, ...hatch(`${C.stop}40`, 10) }} />
        <div style={{ position: "absolute", top: 0, bottom: 0, left: 0, width: pct(measured, scale), ...hatch(`${C.panelDim}aa`, 8) }} />
        {blocks.map((b, i) => {
          const left = at;
          at += b.size * b.p;
          return (
            <div
              key={i}
              style={{
                position: "absolute",
                top: 4,
                bottom: 4,
                left: pct(left, scale),
                width: pct(b.size * b.p, scale),
                background: `${C.panelInk}d9`,
                boxShadow: `inset -2px 0 0 ${C.panel}`,
              }}
            />
          );
        })}
        {reserved > 0 ? <div style={{ position: "absolute", top: 0, bottom: 0, left: pct(reserved, scale), borderLeft: `2px dashed ${C.panelInk}99` }} /> : null}
        {ghost ? (
          <div
            style={{
              position: "absolute",
              top: 2,
              bottom: 2,
              left: pct(ghost.at, scale),
              width: pct(ghost.size, scale),
              boxShadow: `inset 0 0 0 3px ${ghost.color}`,
              opacity: ghost.o,
            }}
          />
        ) : null}
        <div style={{ position: "absolute", top: 0, bottom: 0, left: pct(limit, scale), width: 2, background: C.panelInk }} />
      </div>
    </div>
  );
};

export const Placement: React.FC = () => {
  const frame = useCurrentFrame();
  const t = usePace();
  const { width, height } = useVideoConfig();
  const portrait = height > width;
  const s = portrait
    ? { padX: 72, padTop: 110, head: 76, argv: 30, chip: 24, name: 42, meta: 22, score: 88, scoreLabel: 20, verdict: 24, lane: 30, laneLabel: 20, lease: 20, causeSmall: 22, math: 18 }
    : { padX: 120, padTop: 72, head: 72, argv: 32, chip: 24, name: 40, meta: 22, score: 112, scoreLabel: 20, verdict: 24, lane: 40, laneLabel: 22, lease: 20, causeSmall: 22, math: 19 };

  const times = stepTimes(t);
  const current = Math.max(0, times.reduce((acc, x, i) => (frame >= x.start ? i : acc), -1));
  const started = frame >= times[0].start;
  const step = STEPS[current];
  const tm = times[current];
  const refusedAt = times[STEPS.length - 1].verdict + t(6);
  const refusal = progress(frame, refusedAt, t(14));
  const scoreP = progress(frame, tm.score, t(10));
  const verdictP = progress(frame, tm.verdict, t(6));
  const commitP = progress(frame, tm.commit, t(10), settle);
  const ghostO = started ? progress(frame, tm.score, t(6)) * (1 - progress(frame, tm.commit, t(6))) : 0;
  const prevStep = current > 0 ? STEPS[current - 1] : null;

  const verdictIn = (e: Evaluation, winner: string | null): Verdict => (!e.ok ? "refuses" : winner === e.host.name ? "runs" : "admits");

  const hostView = (name: string, i: number) => {
    const before = step.before.find((h) => h.name === name)!;
    const e = step.evaluations.find((x) => x.host.name === name)!;
    const prevE = prevStep?.evaluations.find((x) => x.host.name === name);
    const verdict = verdictIn(e, step.winner);
    // Until the new dispatch is scored, the card keeps the last result, so nothing blinks between jobs.
    const holding = started && frame < tm.score && prevE !== undefined && prevStep !== null;
    const shown = holding ? prevE! : e;
    const shownVerdict = holding ? verdictIn(prevE!, prevStep!.winner) : verdict;
    const committedHere = step.winner === name && step.lease && frame >= tm.commit;
    const leases: (Lease & { p: number })[] = before.leases.map((l) => ({ ...l, p: 1 }));
    if (committedHere && step.lease) leases.push({ ...step.lease, p: commitP });
    const host: FloorHost = before;
    const r = host.reading;
    const t2 = e.terms;
    const starting = leases.filter((l) => l.starting);
    const cpuScale = host.cores * 1.25;
    const ghostColor = LAMP[verdict];
    const showVerdict = started && (holding || verdictP > 0);
    const plateO = holding ? 1 : verdictP;
    const enter = progress(frame, t(14 + i * 4), t(16));
    const litUntil = (holding ? times[current - 1].commit : tm.commit) + t(30);
    const lit = showVerdict && shownVerdict === "runs" && frame < litUntil;
    const [big, small] = shown.ok ? ["", ""] : causeFigure(shown.causes[0]);
    const fromScore = prevE && prevE.ok ? prevE.score : 0;
    const scoreValue = holding ? fromScore : mix(scoreP, fromScore, e.ok ? e.score : 0);
    const valueO = !started ? 0.25 : holding || (prevE?.ok && e.ok) ? 1 : scoreP;
    const m = shown.terms;

    return (
      <div
        key={name}
        style={{
          flex: 1,
          minWidth: 0,
          background: C.panel2,
          boxShadow: `inset 0 0 0 ${lit ? 3 : 2}px ${lit ? C.go : C.panelLine}`,
          padding: portrait ? "22px 28px" : "26px 28px",
          display: "flex",
          flexDirection: "column",
          justifyContent: portrait ? "center" : "flex-start",
          gap: portrait ? 14 : 18,
          opacity: enter * mix(refusal, 1, portrait ? 0.28 : 0.5),
          translate: `0px ${mix(enter, 26, 0)}px`,
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
              <Lamp color={showVerdict ? LAMP[shownVerdict] : C.panelDim} size={s.name * 0.42} glow={lit} />
              <span style={{ fontFamily: SANS, fontWeight: 700, fontSize: s.name, color: C.panelInk, whiteSpace: "nowrap", ...wide(112) }}>{name}</span>
            </div>
            <div style={{ ...mono(s.meta), color: C.panelDim, marginTop: 6, whiteSpace: "nowrap" }}>
              {host.role} · {host.cores} cores · {host.memTotal} GB
            </div>
          </div>
          <Plate size={s.verdict} color={LAMP[shownVerdict]} style={{ opacity: showVerdict ? plateO : 0, marginTop: 8 }}>
            {WORD[shownVerdict]}
          </Plate>
        </div>

        <div style={{ display: "flex", flexDirection: portrait ? "row" : "column", alignItems: portrait ? "center" : "stretch", gap: portrait ? 26 : 18 }}>
        <div style={{ height: s.score * 1.32, width: portrait ? 330 : undefined, flexShrink: 0, display: "flex", flexDirection: "column", justifyContent: "flex-end" }}>
          {!started || shown.ok ? (
            <>
              <div style={{ ...mono(s.scoreLabel, 500), color: C.panelDim, textTransform: "uppercase", letterSpacing: "0.08em" }}>score</div>
              <div
                style={{
                  ...mono(s.score, 700),
                  lineHeight: 1.05,
                  color: showVerdict ? LAMP[shownVerdict] : C.panelInk,
                  fontVariantNumeric: "tabular-nums",
                  opacity: valueO,
                }}
              >
                {started ? scoreValue.toFixed(3) : "0.000"}
              </div>
            </>
          ) : (
            <div style={{ opacity: holding ? 1 : scoreP }}>
              <div style={{ ...mono(s.causeSmall, 500), color: C.panelDim }}>{small}</div>
              <div style={{ ...mono(s.score * (portrait ? 0.52 : 0.62), 700), lineHeight: 1.15, color: C.stop, whiteSpace: "nowrap" }}>{big}</div>
            </div>
          )}
        </div>

        <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: portrait ? 14 : 18 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <Lane
            label="cpu"
            scale={cpuScale}
            limit={host.cores}
            measured={r.load1}
            blocks={starting.map((l) => ({ size: DEFAULT_COSTS[l.kind].cores, p: l.p }))}
            reserved={t2.reservedCores}
            ghost={started ? { at: Math.max(t2.load1 + t2.startingCores, t2.reservedCores), size: t2.costCores, color: ghostColor, o: ghostO } : null}
            height={s.lane}
            labelSize={s.laneLabel}
          />
          <Lane
            label="mem"
            scale={host.memTotal}
            limit={host.memTotal - t2.memReserve}
            measured={t2.memUsed}
            blocks={starting.map((l) => ({ size: DEFAULT_COSTS[l.kind].mem, p: l.p }))}
            reserved={t2.reservedMem}
            ghost={started ? { at: Math.max(t2.memUsed + t2.startingMem, t2.reservedMem), size: t2.costMem, color: ghostColor, o: ghostO } : null}
            height={s.lane}
            labelSize={s.laneLabel}
          />
        </div>

        <div style={{ ...mono(s.math, 500), lineHeight: 1.6, color: C.panelDim, whiteSpace: "nowrap", opacity: started ? 1 : 0.4 }}>
          <div>
            load (max({fmt(m.load1)} + {fmt(m.startingCores)}, {fmt(m.reservedCores)}) + {fmt(m.costCores)}) / {m.cores} ={" "}
            <span style={{ color: m.loadAfter > m.loadLimit ? C.stop : C.panelInk }}>{m.loadAfter.toFixed(2)}</span>
          </div>
          <div>
            mem {fmt(m.memTotal)} − max({fmt(m.memUsed)} + {fmt(m.startingMem)}, {fmt(m.reservedMem)}) − {fmt(m.costMem)} ={" "}
            <span style={{ color: m.memAfter < m.memReserve ? C.stop : C.panelInk }}>{fmt(m.memAfter)}</span> ≥ {fmt(m.memReserve)}
          </div>
        </div>
        </div>
        </div>

        {portrait ? null : (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: "auto" }}>
            {leases.map((l) => (
              <span
                key={l.id}
                style={{
                  ...mono(s.lease, 500),
                  padding: "5px 10px",
                  boxShadow: `inset 0 0 0 2px ${l.starting ? `${C.panelInk}99` : C.panelLine}`,
                  color: l.starting ? C.panelInk : C.panelDim,
                  opacity: l.p,
                  whiteSpace: "nowrap",
                }}
              >
                {l.kind} · {l.label}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  };

  const resultText = step.winner ? `lease on ${step.winner}` : "exit 75";
  const resultP = progress(frame, step.winner ? tm.commit : refusedAt, t(8));
  const refusalLines = [
    REFUSAL.stderr[0],
    ...REFUSAL.evaluations.map((e) => `${e.host.name}: ${describeCause(e.causes[0])}`),
    REFUSAL.stderr[REFUSAL.stderr.length - 1],
  ];
  const headA = 1 - progress(frame, refusedAt - t(4), t(8));

  return (
    <PanelFloor>
      <div style={{ position: "absolute", inset: 0, padding: `${s.padTop}px ${s.padX}px ${portrait ? 300 : 72}px`, display: "flex", flexDirection: "column", gap: portrait ? 30 : 24 }}>
        <div style={{ flexShrink: 0, display: "flex", justifyContent: "space-between", alignItems: "center", opacity: progress(frame, t(8), t(10)) }}>
          <Plate size={24} color={C.panelDim}>
            heijunka run --host auto
          </Plate>
          {portrait ? null : <div style={{ ...mono(22), color: C.panelDim }}>score = min(cpu room, memory room) + role bias</div>}
        </div>

        <div style={{ position: "relative", flexShrink: 0, height: portrait ? s.head * 2.05 : s.head * 1.1, fontFamily: SANS, fontWeight: 800, fontSize: s.head, lineHeight: 1, letterSpacing: "-0.02em", color: C.panelInk, ...wide(100) }}>
          <div style={{ position: "absolute", inset: 0, opacity: headA, translate: `0px ${mix(1 - headA, 0, -20)}px` }}>
            <Rise text="The host with the most headroom gets the job." at={t(10)} stagger={t(2.5)} duration={t(16)} />
          </div>
          <div style={{ position: "absolute", inset: 0 }}>
            <Rise text="When no host has room, heijunka refuses." at={refusedAt} stagger={t(2.5)} duration={t(16)} accent={{ words: [6], color: C.stop }} />
          </div>
        </div>

        <div
          style={{
            display: "flex",
            flexDirection: portrait ? "column" : "row",
            alignItems: portrait ? "flex-start" : "center",
            justifyContent: "space-between",
            gap: portrait ? 14 : 24,
            padding: portrait ? "18px 24px" : "14px 24px",
            background: C.panel2,
            boxShadow: `inset 0 0 0 2px ${C.panelLine}`,
            opacity: progress(frame, t(24), t(10)),
            minHeight: portrait ? 132 : 72,
            flexShrink: 0,
          }}
        >
          <div style={{ ...mono(s.argv, 500), color: C.panelInk, whiteSpace: "nowrap" }}>
            <span style={{ color: C.panelDim }}>$ </span>
            <Typed key={current} text={step.dispatch.argv} at={tm.start} speed={2.6 / (t(1) || 1)} cursorColor={C.panelInk} />
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
            <span style={{ ...mono(s.chip, 600), color: C.panel, background: C.panelInk, padding: "6px 12px", whiteSpace: "nowrap", opacity: started ? 1 : 0 }}>
              {step.dispatch.kind} · {step.dispatch.spec}
            </span>
            <span
              style={{
                ...mono(s.chip + 2, 700),
                color: step.winner ? C.go : C.stop,
                whiteSpace: "nowrap",
                opacity: resultP,
                minWidth: portrait ? 0 : 330,
                textAlign: portrait ? "left" : "right",
              }}
            >
              {resultText}
            </span>
          </div>
        </div>

        <div style={{ position: "relative", flex: 1, display: "flex", flexDirection: portrait ? "column" : "row", gap: portrait ? 20 : 28 }}>
          {HOST_NAMES.map(hostView)}

          <div
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: portrait ? "50%" : undefined,
              bottom: portrait ? undefined : 0,
              translate: portrait ? `0px calc(-50% + ${mix(refusal, 40, 0)}px)` : `0px ${mix(refusal, 40, 0)}px`,
              opacity: refusal,
              background: C.panel2,
              boxShadow: `inset 0 0 0 3px ${C.stop}, 0 40px 120px ${C.panel}`,
              padding: portrait ? "36px 36px" : "40px 48px",
              display: "flex",
              flexDirection: portrait ? "column" : "row",
              gap: portrait ? 22 : 44,
              alignItems: portrait ? "flex-start" : "center",
            }}
          >
            <div style={{ flexShrink: 0 }}>
              <div style={{ ...mono(portrait ? 120 : 112, 800), color: C.stop, lineHeight: 0.95, whiteSpace: "nowrap" }}>exit 75</div>
              <div style={{ fontFamily: SANS, fontWeight: 800, fontSize: portrait ? 50 : 46, color: C.panelInk, marginTop: 14, whiteSpace: "nowrap", ...wide(112) }}>
                no host has room
              </div>
            </div>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 8,
                ...mono(portrait ? 21 : 22, 500),
                fontVariationSettings: portrait ? `"wdth" 75` : `"wdth" 87.5`,
                whiteSpace: "nowrap",
                lineHeight: 1.45,
                color: C.panelDim,
                borderLeft: portrait ? undefined : `2px solid ${C.panelLine}`,
                borderTop: portrait ? `2px solid ${C.panelLine}` : undefined,
                paddingLeft: portrait ? 0 : 36,
                paddingTop: portrait ? 20 : 0,
              }}
            >
              {refusalLines.map((line, i) => {
                const p = progress(frame, refusedAt + t(8 + i * 4), t(10), easeOut);
                return (
                  <div key={i} style={{ opacity: p, color: i === 0 ? C.stop : i === refusalLines.length - 1 ? C.panelInk : C.panelDim }}>
                    {line}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </PanelFloor>
  );
};
