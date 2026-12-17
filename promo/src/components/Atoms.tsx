// Small parts shared by every scene: backgrounds, lamps and plate labels.
import { AbsoluteFill, useCurrentFrame, useVideoConfig } from "remotion";
import { C, plate } from "../theme";

/** A dark floor panel with a faint 60 px grid, like the site's FloorSim. */
export const PanelFloor: React.FC<{ children?: React.ReactNode }> = ({ children }) => (
  <AbsoluteFill style={{ background: C.panel }}>
    <AbsoluteFill
      style={{
        backgroundImage: `linear-gradient(${C.panelLine}55 1px, transparent 1px), linear-gradient(90deg, ${C.panelLine}55 1px, transparent 1px)`,
        backgroundSize: "60px 60px",
        backgroundPosition: "-1px -1px",
      }}
    />
    <AbsoluteFill style={{ background: `radial-gradient(ellipse at 50% 40%, transparent 40%, ${C.panel} 100%)` }} />
    {children}
  </AbsoluteFill>
);

/** Paper with architectural rule lines. */
export const PaperFloor: React.FC<{ children?: React.ReactNode }> = ({ children }) => (
  <AbsoluteFill style={{ background: C.paper }}>
    <AbsoluteFill
      style={{
        backgroundImage: `linear-gradient(${C.rule}66 1px, transparent 1px), linear-gradient(90deg, ${C.rule}66 1px, transparent 1px)`,
        backgroundSize: "120px 120px",
        backgroundPosition: "-1px -1px",
      }}
    />
    {children}
  </AbsoluteFill>
);

/** An andon lamp. `pulse` makes it breathe, driven by the frame. */
export const Lamp: React.FC<{ color: string; size: number; glow?: boolean; pulse?: boolean }> = ({ color, size, glow = false, pulse = false }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const breathe = pulse ? 0.55 + 0.45 * (0.5 + 0.5 * Math.cos((frame / fps) * Math.PI * 2 * 0.9)) : 1;
  return (
    <span
      style={{
        display: "inline-block",
        flexShrink: 0,
        width: size,
        height: size,
        borderRadius: size,
        background: color,
        boxShadow: glow ? `0 0 ${size * 1.4}px ${color}${Math.round(breathe * 200).toString(16).padStart(2, "0")}` : undefined,
      }}
    />
  );
};

export const Plate: React.FC<{ size: number; color: string; children: React.ReactNode; style?: React.CSSProperties }> = ({ size, color, children, style }) => (
  <div style={{ ...plate(size), color, whiteSpace: "nowrap", ...style }}>{children}</div>
);
