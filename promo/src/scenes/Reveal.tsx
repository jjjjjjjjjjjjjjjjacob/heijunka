// Scene 2: paper cut. The mark assembles its three leveled rows, then the wordmark and the tagline.
import { useCurrentFrame, useVideoConfig } from "remotion";
import { easeInOut, easeOut, mix, progress, usePace } from "../anim";
import { PaperFloor, Plate } from "../components/Atoms";
import { HexMark } from "../components/HexMark";
import { Rise } from "../components/Text";
import { C, mono, SANS, wide } from "../theme";

const SPECS = ["headless CLI", "SQLite", "SSH", "no daemon"];

export const Reveal: React.FC = () => {
  const frame = useCurrentFrame();
  const t = usePace();
  const { width, height } = useVideoConfig();
  const portrait = height > width;
  const s = portrait
    ? { mark: 250, word: 170, tag: 66, spec: 30, gapMark: 56, pad: 80, padTop: 120, ruleW: 900 }
    : { mark: 196, word: 214, tag: 60, spec: 32, gapMark: 48, pad: 120, padTop: 84, ruleW: 1180 };

  const letters = "heijunka".split("");
  const ruleP = progress(frame, t(96), t(26), easeInOut);
  const drift = mix(progress(frame, 0, t(190), easeInOut), 0, -10);

  return (
    <PaperFloor>
      <div style={{ position: "absolute", inset: 0, padding: `${s.padTop}px ${s.pad}px`, display: "flex", flexDirection: "column" }}>
        <div style={{ display: "flex", justifyContent: "space-between", opacity: progress(frame, t(14), t(12)) }}>
          <Plate size={portrait ? 26 : 24} color={C.mute}>
            heijunka.ai
          </Plate>
          <div style={{ ...mono(portrait ? 24 : 22), color: C.mute }}>v0.1.0 · MIT</div>
        </div>

        <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", translate: `0px ${drift}px` }}>
          <div style={{ display: "flex", flexDirection: portrait ? "column" : "row", alignItems: "center", gap: s.gapMark }}>
            <HexMark size={s.mark} color={C.ink} cut={C.paper} assembleAt={t(10)} id="reveal-mark" />
            <div
              style={{
                fontFamily: SANS,
                fontWeight: 800,
                fontSize: s.word,
                letterSpacing: "-0.025em",
                lineHeight: 1,
                color: C.ink,
                ...wide(125),
                display: "flex",
                marginTop: portrait ? 0 : -s.word * 0.08,
              }}
            >
              {letters.map((ch, i) => {
                const p = progress(frame, t(30 + i * 3), t(18));
                return (
                  <span key={i} style={{ display: "inline-block", overflow: "hidden", paddingBottom: "0.1em", marginBottom: "-0.1em" }}>
                    <span style={{ display: "inline-block", translate: `0px ${(1 - p) * 130}%`, opacity: p > 0 ? 1 : 0 }}>{ch}</span>
                  </span>
                );
              })}
            </div>
          </div>

          <Rise
            text="Production leveling for AI coding agents."
            at={t(66)}
            stagger={t(2.5)}
            duration={t(18)}
            style={{
              marginTop: portrait ? 64 : 46,
              fontFamily: SANS,
              fontWeight: 700,
              fontSize: s.tag,
              lineHeight: 1.06,
              letterSpacing: "-0.01em",
              color: C.graphite,
              textAlign: "center",
              maxWidth: portrait ? 860 : 1600,
              ...wide(112),
            }}
          />

          <div style={{ marginTop: portrait ? 64 : 48, width: s.ruleW, height: 2, background: C.ink, scale: `${ruleP} 1`, transformOrigin: "50% 50%" }} />

          <div style={{ marginTop: portrait ? 36 : 30, display: "flex", alignItems: "center", gap: portrait ? 18 : 24, ...mono(s.spec, 500), color: C.graphite }}>
            {SPECS.map((spec, i) => {
              const p = progress(frame, t(104 + i * 6), t(14), easeOut);
              return (
                <span key={spec} style={{ display: "flex", alignItems: "center", gap: portrait ? 18 : 24, opacity: p, translate: `0px ${mix(p, 14, 0)}px` }}>
                  {i > 0 ? <span style={{ width: 8, height: 8, background: C.ink, display: "inline-block" }} /> : null}
                  {spec}
                </span>
              );
            })}
          </div>
        </div>
      </div>
    </PaperFloor>
  );
};
