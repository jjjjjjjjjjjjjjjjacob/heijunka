// Scene 1: November 12, from blog part 2. An orchestrator put every test gate for 8 changes and 5 reviews on the
// desktop, which reached load 75 on 24 cores with 125 test processes. The laptop beside it sat at load 9 on 16 cores.
import { useCurrentFrame, useVideoConfig } from "remotion";
import { mix, progress, settle, usePace } from "../anim";
import { Lamp, PanelFloor, Plate } from "../components/Atoms";
import { Rise } from "../components/Text";
import { C, hatch, mono, SANS, wide } from "../theme";

const DESKTOP = { cores: 24, mem: 64, chip: "M2 Ultra", base: 3.0 };
const LAPTOP = { cores: 16, mem: 128, chip: "M4 Max", load: 9.0 };
/** One block per test gate, in load units: 8 changes, then 5 reviews. 3.0 + 72.0 = 75.0. */
const GATES = [6.2, 5.1, 5.8, 4.9, 6.4, 5.5, 5.0, 6.1, 5.7, 5.2, 6.0, 4.8, 5.3].map((load, i) => ({ id: `gate-${i}`, load }));
/** The bar's scale, in load per core. The limit is 1.00. */
const SCALE = 4;

/** Deterministic shake from the frame number. */
const jitter = (frame: number, seed: number) => {
  const x = Math.sin(frame * 12.9898 + seed * 78.233) * 43758.5453;
  return x - Math.floor(x) - 0.5;
};

export const Bottleneck: React.FC = () => {
  const frame = useCurrentFrame();
  const t = usePace();
  const { width, height } = useVideoConfig();
  const portrait = height > width;
  const s = portrait
    ? { padX: 80, padTop: 120, head: 94, line2: 94, numBig: 132, numSmall: 64, name: 46, meta: 26, bar: 76, wsBar: 44, chip: 28, plateSize: 26, gap: 44 }
    : { padX: 120, padTop: 84, head: 84, line2: 84, numBig: 100, numSmall: 64, name: 42, meta: 24, bar: 64, wsBar: 40, chip: 26, plateSize: 24, gap: 34 };

  const lands = GATES.map((_, i) => t(26 + i * 5.5));
  const landed = GATES.map((_, i) => progress(frame, lands[i], t(10), settle));
  const load = DESKTOP.base + GATES.reduce((acc, g, i) => acc + g.load * Math.min(1, landed[i]), 0);
  const perCore = load / DESKTOP.cores;
  const numColor = perCore > 2 ? C.stop : perCore > 1 ? C.hold : C.panelInk;
  const procs = progress(frame, t(62), t(10));
  const work = progress(frame, t(84), t(10));
  const shakeAmp = 4 * progress(frame, t(62), t(8)) * (1 - progress(frame, t(140), t(30)));
  const laptopLit = progress(frame, t(104), t(14));

  const pct = (perCoreValue: number) => `${(Math.min(SCALE, perCoreValue) / SCALE) * 100}%`;
  const limitAt = pct(1);

  let at = DESKTOP.base;
  const segments = GATES.map((g, i) => {
    const left = at;
    at += g.load;
    return { ...g, left, p: landed[i] };
  });

  const bar = (
    <div style={{ position: "relative", height: s.bar, background: C.panel, boxShadow: `inset 0 0 0 2px ${C.panelLine}`, overflow: "hidden" }}>
      <div style={{ position: "absolute", top: 0, bottom: 0, left: limitAt, right: 0, ...hatch(`${C.stop}33`, 12) }} />
      <div style={{ position: "absolute", top: 0, bottom: 0, left: 0, width: pct(DESKTOP.base / DESKTOP.cores), ...hatch(`${C.panelDim}aa`) }} />
      {[C.panelInk, C.stop].map((fill, layer) => (
        <div key={layer} style={{ position: "absolute", inset: 0, clipPath: layer === 1 ? `inset(0 0 0 ${(1 / SCALE) * 100}%)` : undefined }}>
          {segments.map((seg) => (
            <div
              key={seg.id}
              style={{
                position: "absolute",
                top: 6,
                bottom: 6,
                left: pct(seg.left / DESKTOP.cores),
                width: `calc(${pct(seg.load / DESKTOP.cores)} - 4px)`,
                background: fill,
                opacity: Math.min(1, seg.p * 1.4),
                translate: `0px ${(1 - Math.min(1, seg.p)) * -s.bar}px`,
              }}
            />
          ))}
        </div>
      ))}
      <div style={{ position: "absolute", top: 0, bottom: 0, left: limitAt, width: 3, marginLeft: -1, background: C.panelInk }} />
    </div>
  );

  const chips = [
    { text: "125 test processes", color: C.hold, p: procs },
    { text: "8 changes and 5 reviews on one machine", color: C.stop, p: work },
  ];

  return (
    <PanelFloor>
      <div style={{ position: "absolute", inset: 0, padding: `${s.padTop}px ${s.padX}px`, display: "flex", flexDirection: "column" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", opacity: 1 }}>
          <Plate size={s.plateSize} color={C.panelDim}>
            Before heijunka
          </Plate>
          <div style={{ ...mono(s.plateSize - 2), color: C.panelDim }}>limit 1.00 load per core</div>
        </div>

        <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "center", gap: s.gap }}>
          <div style={{ fontFamily: SANS, fontWeight: 800, letterSpacing: "-0.02em", lineHeight: 0.98, color: C.panelInk, ...wide(100) }}>
            <Rise text="Every test gate ran on one desktop." at={t(1)} stagger={t(3)} duration={t(18)} style={{ fontSize: s.head, maxWidth: portrait ? 920 : 1360 }} />
            <Rise
              text="The laptop sat nearly idle."
              at={t(108)}
              stagger={t(4)}
              duration={t(18)}
              style={{ fontSize: s.line2, color: C.panelDim, marginTop: portrait ? 24 : 14 }}
              accent={{ words: [4], color: C.go }}
            />
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: portrait ? 26 : 18 }}>
            <div
              style={{
                background: C.panel2,
                boxShadow: `inset 0 0 0 2px ${perCore > 1 ? C.stop : C.panelLine}`,
                padding: portrait ? "30px 34px" : "24px 32px",
                display: "flex",
                flexDirection: "column",
                gap: portrait ? 22 : 16,
                translate: `${jitter(frame, 1) * shakeAmp}px ${jitter(frame, 2) * shakeAmp}px`,
              }}
            >
              <div style={{ display: "flex", flexDirection: portrait ? "column" : "row", justifyContent: "space-between", alignItems: portrait ? "flex-start" : "flex-end", gap: 8 }}>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
                    <Lamp color={perCore > 1 ? C.stop : C.go} size={s.name * 0.42} glow={perCore > 1} pulse />
                    <span style={{ fontFamily: SANS, fontWeight: 700, fontSize: s.name, color: C.panelInk, ...wide(112) }}>desktop</span>
                  </div>
                  <div style={{ ...mono(s.meta), color: C.panelDim, marginTop: 6 }}>
                    {DESKTOP.chip} · {DESKTOP.cores} cores · {DESKTOP.mem} GB
                  </div>
                </div>
                <div style={{ display: "flex", alignItems: "baseline", gap: 14, color: numColor }}>
                  <span style={{ ...mono(s.numBig, 700), fontVariantNumeric: "tabular-nums", lineHeight: 1 }}>{load.toFixed(1)}</span>
                  <span style={{ ...mono(s.numBig * 0.36, 500), color: C.panelDim }}>/ {DESKTOP.cores} cores</span>
                </div>
              </div>
              {bar}
              <div style={{ display: "flex", flexDirection: portrait ? "column" : "row", gap: portrait ? 14 : 20, minHeight: portrait ? s.chip * 2 + 60 : s.chip + 24 }}>
                {chips.map((c) => (
                  <div
                    key={c.text}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 12,
                      padding: "8px 16px",
                      boxShadow: `inset 0 0 0 2px ${c.color}`,
                      color: c.color,
                      ...mono(s.chip, 600),
                      opacity: c.p,
                      translate: `${mix(c.p, -16, 0)}px 0px`,
                      width: "fit-content",
                    }}
                  >
                    <Lamp color={c.color} size={s.chip * 0.5} />
                    {c.text}
                  </div>
                ))}
              </div>
            </div>

            <div
              style={{
                background: C.panel2,
                boxShadow: `inset 0 0 0 2px ${laptopLit > 0.5 ? C.go : C.panelLine}`,
                padding: portrait ? "26px 34px" : "20px 32px",
                display: "flex",
                flexDirection: "column",
                gap: 14,
              }}
            >
              <div style={{ display: "flex", flexDirection: portrait ? "column" : "row", justifyContent: "space-between", alignItems: portrait ? "flex-start" : "flex-end", gap: 8 }}>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
                    <Lamp color={C.go} size={s.name * 0.42} glow={laptopLit > 0.5} pulse />
                    <span style={{ fontFamily: SANS, fontWeight: 700, fontSize: s.name * 0.9, color: C.panelInk, ...wide(112) }}>laptop</span>
                  </div>
                  <div style={{ ...mono(s.meta), color: C.panelDim, marginTop: 6 }}>
                    {LAPTOP.chip} · {LAPTOP.cores} cores · {LAPTOP.mem} GB · agent loops only
                  </div>
                </div>
                <div style={{ display: "flex", alignItems: "baseline", gap: 12, color: C.panelInk, whiteSpace: "nowrap" }}>
                  <span style={{ ...mono(s.numSmall, 700), lineHeight: 1 }}>{LAPTOP.load.toFixed(1)}</span>
                  <span style={{ ...mono(s.numSmall * 0.42, 500), color: C.panelDim }}>/ {LAPTOP.cores} cores</span>
                </div>
              </div>
              <div style={{ position: "relative", height: s.wsBar, background: C.panel, boxShadow: `inset 0 0 0 2px ${C.panelLine}`, overflow: "hidden" }}>
                <div
                  style={{
                    position: "absolute",
                    top: 0,
                    bottom: 0,
                    left: 0,
                    width: pct(LAPTOP.load / LAPTOP.cores),
                    ...hatch(`${C.go}cc`),
                  }}
                />
                <div style={{ position: "absolute", top: 0, bottom: 0, left: limitAt, width: 3, marginLeft: -1, background: C.panelInk }} />
              </div>
            </div>
          </div>
        </div>
      </div>
    </PanelFloor>
  );
};
