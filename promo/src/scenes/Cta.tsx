// Scene 5: two install commands, the address, and the facts a reader checks before trying it.
import { useCurrentFrame, useVideoConfig } from "remotion";
import { easeOut, mix, progress, usePace } from "../anim";
import { PanelFloor, Plate } from "../components/Atoms";
import { HexMark } from "../components/HexMark";
import { Typed } from "../components/Text";
import { C, mono, SANS, wide } from "../theme";

const BADGES = ["MIT open source", "v0.1.0", "macOS and Linux"];

export const Cta: React.FC = () => {
  const frame = useCurrentFrame();
  const t = usePace();
  const { width, height } = useVideoConfig();
  const portrait = height > width;
  const s = portrait
    ? { termW: 920, cmd: 54, url: 104, mark: 92, badge: 30, padX: 80 }
    : { termW: 1240, cmd: 60, url: 150, mark: 124, badge: 32, padX: 120 };

  const termP = progress(frame, t(10), t(14));
  const urlP = progress(frame, t(74), t(18));
  const letters = "heijunka.ai".split("");
  const speed = 0.95 / (t(1) || 1);
  const line2 = t(44);

  return (
    <PanelFloor>
      <div style={{ position: "absolute", inset: 0, padding: `${portrait ? 120 : 84}px ${s.padX}px ${portrait ? 300 : 84}px`, display: "flex", flexDirection: "column" }}>
        <div style={{ display: "flex", justifyContent: "space-between", opacity: progress(frame, t(8), t(10)) }}>
          <Plate size={24} color={C.panelDim}>
            Try it
          </Plate>
          {portrait ? <div style={{ ...mono(22), color: C.panelDim }}>heijunka.ai</div> : <div style={{ ...mono(22), color: C.panelDim }}>Production leveling for AI coding agents.</div>}
        </div>

        <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: portrait ? 72 : 64 }}>
          <div
            style={{
              width: s.termW,
              background: C.panel2,
              boxShadow: `inset 0 0 0 2px ${C.panelLine}`,
              opacity: termP,
              translate: `0px ${mix(termP, 30, 0)}px`,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", padding: "16px 28px", borderBottom: `2px solid ${C.panelLine}` }}>
              <span style={{ ...mono(22, 500), color: C.panelDim }}>terminal</span>
              <span style={{ ...mono(22, 500), color: C.panelDim }}>heijunka.ai/docs</span>
            </div>
            <div style={{ padding: portrait ? "30px 32px" : "34px 40px", display: "flex", flexDirection: "column", gap: portrait ? 20 : 22, ...mono(s.cmd, 600), color: C.panelInk, lineHeight: 1.2 }}>
              <div style={{ whiteSpace: "nowrap" }}>
                <span style={{ color: C.panelDim }}>$ </span>
                <Typed text="npx heijunka init" at={t(18)} speed={speed} cursorColor={C.panelInk} cursorUntil={line2} />
              </div>
              <div style={{ ...mono(s.cmd * 0.46, 500), color: C.panelDim, opacity: progress(frame, line2 - t(6), t(8)) }}># or install it once</div>
              <div style={{ whiteSpace: "nowrap" }}>
                <span style={{ color: C.panelDim, opacity: frame >= line2 ? 1 : 0 }}>$ </span>
                <Typed text="npm i -g heijunka" at={line2} speed={speed} cursorColor={C.panelInk} cursorUntil={t(400)} />
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: portrait ? 26 : 36, opacity: urlP > 0 ? 1 : 0 }}>
            <HexMark size={s.mark} color={C.panelInk} cut={C.panel} assembleAt={t(70)} id="cta-mark" />
            <div style={{ display: "flex", fontFamily: SANS, fontWeight: 800, fontSize: s.url, letterSpacing: "-0.025em", lineHeight: 1, color: C.panelInk, ...wide(125) }}>
              {letters.map((ch, i) => {
                const p = progress(frame, t(78 + i * 2.2), t(16));
                return (
                  <span key={i} style={{ display: "inline-block", overflow: "hidden", paddingBottom: "0.1em", marginBottom: "-0.1em" }}>
                    <span style={{ display: "inline-block", translate: `0px ${(1 - p) * 130}%`, opacity: p > 0 ? 1 : 0 }}>{ch}</span>
                  </span>
                );
              })}
            </div>
          </div>

          {portrait ? (
            <div
              style={{
                marginTop: -30,
                fontFamily: SANS,
                fontWeight: 700,
                fontSize: 54,
                lineHeight: 1.06,
                textAlign: "center",
                color: C.panelDim,
                maxWidth: 860,
                textWrap: "balance",
                ...wide(112),
                opacity: progress(frame, t(96), t(14)),
              }}
            >
              Production leveling for AI coding agents.
            </div>
          ) : null}

          <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: portrait ? 16 : 22, marginTop: portrait ? -24 : -16 }}>
            {BADGES.map((b, i) => {
              const p = progress(frame, t(108 + i * 6), t(14), easeOut);
              return (
                <span
                  key={b}
                  style={{
                    fontFamily: SANS,
                    fontSize: s.badge,
                    fontWeight: 600,
                    letterSpacing: "0.02em",
                    ...wide(112),
                    color: C.panelInk,
                    padding: "14px 24px",
                    boxShadow: `inset 0 0 0 2px ${C.panelLine}`,
                    opacity: p,
                    translate: `0px ${mix(p, 16, 0)}px`,
                  }}
                >
                  {b}
                </span>
              );
            })}
          </div>
        </div>
      </div>
    </PanelFloor>
  );
};
