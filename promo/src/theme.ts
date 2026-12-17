// The heijunka.ai palette and type, from site/src/app/globals.css. Color means admission state and nothing else.
import type { CSSProperties } from "react";

export const C = {
  paper: "#eceee9",
  sheet: "#f6f7f4",
  ink: "#111316",
  graphite: "#474c54",
  mute: "#5f656d",
  rule: "#c6cbc3",

  panel: "#15181b",
  panel2: "#1b1f23",
  panelLine: "#2c3237",
  panelInk: "#dde2db",
  panelDim: "#8a929a",

  // Andon lamps, for dark panels.
  go: "#34c27a",
  hold: "#f2b51d",
  stop: "#f0503f",
  // The same states, dark enough for paper.
  goInk: "#127443",
  stopInk: "#b3261e",
} as const;

export const SANS = "Archivo";
export const MONO = "Martian Mono";

/** Archivo width axis: 125 is the site's `wide` utility, 112 is `semiwide`, 88 fits a long name in a narrow box. */
export const wide = (wdth: 88 | 100 | 112 | 125 = 125): CSSProperties => ({ fontVariationSettings: `"wdth" ${wdth}` });

/** Martian Mono as the site sets code: wdth 87.5. */
export const mono = (size: number, weight = 400): CSSProperties => ({
  fontFamily: MONO,
  fontSize: size,
  fontWeight: weight,
  fontVariationSettings: `"wdth" 87.5`,
  letterSpacing: 0,
});

/** Machine-plate label: expanded caps. */
export const plate = (size: number): CSSProperties => ({
  fontFamily: SANS,
  fontSize: size,
  fontWeight: 600,
  letterSpacing: "0.09em",
  textTransform: "uppercase",
  fontVariationSettings: `"wdth" 112`,
});

/** Measured load: a hatched block, because it is read from the kernel, not reserved. */
export const hatch = (color: string, gap = 9): CSSProperties => ({
  backgroundImage: `repeating-linear-gradient(135deg, ${color} 0 2px, transparent 2px ${gap}px)`,
});

export const EASE_OUT = [0.16, 1, 0.3, 1] as const;
export const EASE_IN_OUT = [0.45, 0, 0.55, 1] as const;
