// Scene 4: five agent CLIs on one SQLite inbox, then one contracted task from brief to an independent PASS,
// with /orchestrate as the single entry point.
import { useCurrentFrame, useVideoConfig } from "remotion";
import { easeInOut, easeOut, mix, progress, settle, usePace } from "../anim";
import { PaperFloor, Plate } from "../components/Atoms";
import { Rise, Typed } from "../components/Text";
import { C, mono, SANS, wide } from "../theme";

const HARNESSES = [
  { name: "Claude Code", id: "claude" },
  { name: "Codex", id: "codex" },
  { name: "Antigravity", id: "agy" },
  { name: "OpenCode", id: "opencode" },
  { name: "Pi", id: "pi" },
];

/** Agent mail, written in STE as heijunka mail is. Indices are into HARNESSES. */
const MAIL = [
  { from: 1, to: 0, text: "The diff is ready. bun test passes.", at: 34 },
  { from: 0, to: 2, text: "Review the diff for task 14.", at: 62 },
  { from: 2, to: 0, text: "PASS. I left two notes on retries.", at: 90 },
];

const STAGES = [
  { title: "brief", note: "with a done-when" },
  { title: "worktree", note: "its own git tree" },
  { title: "test-output", note: "required evidence" },
  { title: "independent\nreviewer", note: "never the owner" },
  { title: "PASS", note: "heijunka verify" },
];

export const Flow: React.FC = () => {
  const frame = useCurrentFrame();
  const t = usePace();
  const { width, height } = useVideoConfig();
  const portrait = height > width;

  const s = portrait
    ? { padX: 80, padTop: 120, head: 76, name: 42, id: 22, mail: 26, stage: 38, note: 24, cmd: 40, call: 32 }
    : { padX: 120, padTop: 72, head: 76, name: 46, id: 26, mail: 30, stage: 40, note: 26, cmd: 44, call: 36 };

  const beatB = t(118);
  const aOut = progress(frame, beatB - t(8), t(10), easeInOut);
  const bIn = progress(frame, beatB, t(14));

  // Diagram geometry. Landscape: plates in a row over a horizontal bus. Portrait: plates in a column beside a vertical bus.
  const D = portrait
    ? { w: 920, h: 640, plateW: 600, plateH: 100, gap: 35, busAt: 760, busW: 160 }
    : { w: 1680, h: 430, plateW: 300, plateH: 150, gap: 45, busAt: 300, busW: 116 };
  const center = (i: number) => (portrait ? { x: D.plateW, y: i * (D.plateH + D.gap) + D.plateH / 2 } : { x: i * (D.plateW + D.gap) + D.plateW / 2, y: D.plateH });
  const busMid = D.busAt + D.busW / 2;

  /** A point along plate(from), down or across to the bus, along it, then back to plate(to). Returns whether it is on the bus. */
  const along = (from: number, to: number, p: number) => {
    const a = center(from);
    const b = center(to);
    if (portrait) {
      const leg = busMid - a.x;
      const run = Math.abs(b.y - a.y);
      const total = leg * 2 + run;
      const d = p * total;
      if (d < leg) return { x: a.x + d, y: a.y, onBus: a.x + d > D.busAt };
      if (d < leg + run) return { x: busMid, y: a.y + Math.sign(b.y - a.y) * (d - leg), onBus: true };
      const back = d - leg - run;
      return { x: busMid - back, y: b.y, onBus: busMid - back > D.busAt };
    }
    const leg = busMid - a.y;
    const run = Math.abs(b.x - a.x);
    const total = leg * 2 + run;
    const d = p * total;
    if (d < leg) return { x: a.x, y: a.y + d, onBus: a.y + d > D.busAt };
    if (d < leg + run) return { x: a.x + Math.sign(b.x - a.x) * (d - leg), y: busMid, onBus: true };
    const back = d - leg - run;
    return { x: b.x, y: busMid - back, onBus: busMid - back > D.busAt };
  };

  const lastMail = MAIL.reduce((acc, m, i) => (frame >= t(m.at) ? i : acc), -1);
  const stageP = STAGES.map((_, i) => progress(frame, beatB + t(2 + i * 6), t(12), settle));
  const tokenP = progress(frame, beatB + t(14), t(12 * 4 + 8), easeInOut);
  const callP = progress(frame, beatB + t(58), t(14));

  return (
    <PaperFloor>
      <div style={{ position: "absolute", inset: 0, padding: `${s.padTop}px ${s.padX}px ${portrait ? 260 : 72}px`, display: "flex", flexDirection: "column", gap: portrait ? 34 : 26 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", opacity: progress(frame, t(8), t(10)) }}>
          <Plate size={24} color={C.mute}>
            {frame < beatB ? "heijunka mcp · turn-boundary hooks" : "heijunka send --task · heijunka verify"}
          </Plate>
          {portrait ? null : <div style={{ ...mono(22), color: C.mute }}>{frame < beatB ? "~/.local/state/heijunka/hub.db" : "one contract per task"}</div>}
        </div>

        <div style={{ position: "relative", height: portrait ? s.head * 4.1 : s.head * 2.05, fontFamily: SANS, fontWeight: 800, fontSize: s.head, lineHeight: 1, letterSpacing: "-0.02em", color: C.ink, ...wide(100) }}>
          <div style={{ position: "absolute", inset: 0, opacity: 1 - aOut, translate: `0px ${-20 * aOut}px` }}>
            <Rise text="Five agent CLIs share one SQLite inbox." at={t(10)} stagger={t(3)} duration={t(16)} style={{ maxWidth: portrait ? 920 : 1500 }} />
          </div>
          <div style={{ position: "absolute", inset: 0 }}>
            <Rise
              text="Each write task closes only after an independent reviewer passes it."
              at={beatB}
              stagger={t(2.2)}
              duration={t(16)}
              style={{ maxWidth: portrait ? 920 : 1500 }}
            />
          </div>
        </div>

        <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <div style={{ position: "relative", width: D.w, height: portrait ? 700 : D.h }}>
            {/* Beat A: the bus. */}
            <div style={{ position: "absolute", inset: 0, opacity: 1 - aOut, scale: `${mix(aOut, 1, 0.97)}` }}>
              {HARNESSES.map((h, i) => {
                const c = center(i);
                const p = progress(frame, t(12 + i * 4), t(14));
                const lineP = progress(frame, t(22 + i * 3), t(12), easeOut);
                const active = lastMail >= 0 && (MAIL[lastMail].from === i || MAIL[lastMail].to === i);
                return (
                  <div key={h.id}>
                    <div
                      style={{
                        position: "absolute",
                        left: portrait ? 0 : c.x - D.plateW / 2,
                        top: portrait ? c.y - D.plateH / 2 : 0,
                        width: D.plateW,
                        height: D.plateH,
                        background: active ? C.ink : C.sheet,
                        boxShadow: `inset 0 0 0 2px ${C.ink}`,
                        display: "flex",
                        flexDirection: portrait ? "row" : "column",
                        alignItems: portrait ? "center" : "flex-start",
                        justifyContent: portrait ? "space-between" : "center",
                        padding: portrait ? "0 30px" : "0 26px",
                        gap: 6,
                        opacity: p,
                        translate: `0px ${mix(p, 20, 0)}px`,
                      }}
                    >
                      <span style={{ fontFamily: SANS, fontWeight: 700, fontSize: s.name, color: active ? C.paper : C.ink, whiteSpace: "nowrap", letterSpacing: "-0.01em", ...wide(portrait ? 100 : 88) }}>{h.name}</span>
                      <span style={{ ...mono(s.id, 500), color: active ? C.rule : C.mute }}>{h.id}</span>
                    </div>
                    <div
                      style={{
                        position: "absolute",
                        background: C.ink,
                        ...(portrait
                          ? { left: D.plateW, top: c.y - 1, height: 3, width: (D.busAt - D.plateW) * lineP }
                          : { left: c.x - 1, top: D.plateH, width: 3, height: (D.busAt - D.plateH) * lineP }),
                      }}
                    />
                  </div>
                );
              })}

              <div
                style={{
                  position: "absolute",
                  background: C.ink,
                  ...(portrait ? { left: D.busAt, top: 0, width: D.busW, height: D.h } : { left: 0, top: D.busAt, height: D.busW, width: D.w }),
                  clipPath: portrait ? `inset(0 0 ${(1 - progress(frame, t(16), t(20), easeInOut)) * 100}% 0)` : `inset(0 ${(1 - progress(frame, t(16), t(20), easeInOut)) * 100}% 0 0)`,
                  display: "flex",
                  flexDirection: portrait ? "column" : "row",
                  alignItems: portrait ? "center" : "center",
                  justifyContent: portrait ? "flex-start" : "space-between",
                  padding: portrait ? "28px 0" : "0 34px",
                  gap: 16,
                }}
              >
                <span style={{ ...mono(portrait ? 30 : 34, 700), color: C.paper }}>hub.db</span>
                {portrait ? null : <span style={{ ...mono(28, 500), color: C.rule }}>one SQLite file · mail · threads · tasks · leases</span>}
              </div>

              {MAIL.map((m, i) => {
                const p = progress(frame, t(m.at), t(26), easeInOut);
                if (p <= 0 || p >= 1) return null;
                const pt = along(m.from, m.to, p);
                return (
                  <div
                    key={i}
                    style={{
                      position: "absolute",
                      left: pt.x - 13,
                      top: pt.y - 13,
                      width: 26,
                      height: 26,
                      background: pt.onBus ? C.paper : C.ink,
                      boxShadow: `0 0 0 4px ${pt.onBus ? C.ink : C.paper}`,
                    }}
                  />
                );
              })}
            </div>

            {/* Beat B: one contracted task. */}
            <div style={{ position: "absolute", inset: 0, opacity: bIn, display: "flex", flexDirection: portrait ? "column" : "row", alignItems: "stretch", justifyContent: "space-between", gap: portrait ? 34 : 45 }}>
              {STAGES.map((st, i) => {
                const p = stageP[i];
                const reached = tokenP >= i / (STAGES.length - 1) - 0.001;
                const last = i === STAGES.length - 1;
                const fill = reached ? (last ? C.goInk : C.ink) : C.sheet;
                return (
                  <div key={st.title} style={{ position: "relative", flex: 1, display: "flex", flexDirection: portrait ? "row" : "column", alignItems: portrait ? "center" : "stretch", gap: portrait ? 26 : 16 }}>
                    <div
                      style={{
                        height: portrait ? 100 : 220,
                        width: portrait ? 470 : undefined,
                        flexShrink: 0,
                        background: fill,
                        boxShadow: `inset 0 0 0 ${last ? 3 : 2}px ${last ? C.goInk : C.ink}`,
                        display: "flex",
                        alignItems: portrait ? "center" : "flex-end",
                        padding: portrait ? "0 28px" : "22px 24px",
                        opacity: p,
                        translate: portrait ? `${mix(p, -24, 0)}px 0px` : `0px ${mix(p, 24, 0)}px`,
                      }}
                    >
                      <span
                        style={{
                          fontFamily: last ? SANS : undefined,
                          ...(last ? { fontSize: s.stage * 1.5, fontWeight: 800, ...wide(125) } : mono(s.stage * 0.85, 600)),
                          color: reached ? C.paper : C.ink,
                          lineHeight: 1.1,
                          whiteSpace: "pre",
                        }}
                      >
                        {st.title}
                      </span>
                    </div>
                    <div style={{ ...mono(s.note, 500), color: C.graphite, opacity: p, lineHeight: 1.35 }}>{st.note}</div>
                    {!last ? (
                      <div
                        style={{
                          position: "absolute",
                          background: C.ink,
                          opacity: p,
                          ...(portrait ? { left: 40, top: 100, width: 3, height: 34 } : { left: "100%", top: 109, height: 3, width: 45 }),
                        }}
                      />
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        <div style={{ position: "relative", height: portrait ? 190 : 96 }}>
          {/* Beat A: the newest mail line. */}
          <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", opacity: (1 - aOut) * (lastMail >= 0 ? 1 : 0) }}>
            {lastMail >= 0 ? (
              <div
                key={lastMail}
                style={{
                  display: "flex",
                  flexDirection: portrait ? "column" : "row",
                  alignItems: portrait ? "flex-start" : "center",
                  gap: portrait ? 10 : 24,
                  ...mono(s.mail, 500),
                  color: C.ink,
                  translate: `0px ${mix(progress(frame, t(MAIL[lastMail].at), t(10)), 16, 0)}px`,
                  opacity: progress(frame, t(MAIL[lastMail].at), t(10)),
                }}
              >
                <span style={{ background: C.ink, color: C.paper, padding: "6px 14px", whiteSpace: "nowrap" }}>
                  {HARNESSES[MAIL[lastMail].from].id} to {HARNESSES[MAIL[lastMail].to].id}
                </span>
                <span style={{ whiteSpace: "nowrap" }}>{MAIL[lastMail].text}</span>
              </div>
            ) : null}
          </div>

          {/* Beat B: /orchestrate. */}
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              flexDirection: portrait ? "column" : "row",
              alignItems: portrait ? "flex-start" : "center",
              gap: portrait ? 18 : 32,
              opacity: callP,
              translate: `0px ${mix(callP, 18, 0)}px`,
            }}
          >
            <div style={{ background: C.panel, padding: portrait ? "16px 26px" : "14px 28px", ...mono(s.cmd, 600), color: C.panelInk, whiteSpace: "nowrap" }}>
              <span style={{ color: C.panelDim }}>› </span>
              <Typed text="/orchestrate" at={beatB + t(62)} speed={0.9 / (t(1) || 1)} cursorColor={C.panelInk} cursorUntil={beatB + t(200)} />
            </div>
            <div>
              <div style={{ fontFamily: SANS, fontWeight: 700, fontSize: s.call, color: C.ink, ...wide(100), whiteSpace: "nowrap" }}>loads poteto-mode from the official pstack</div>
              <div style={{ ...mono(22, 500), color: C.mute, marginTop: 6, whiteSpace: "nowrap" }}>pstack by Lauren Tan · github.com/cursor/plugins</div>
            </div>
          </div>
        </div>
      </div>
    </PaperFloor>
  );
};
