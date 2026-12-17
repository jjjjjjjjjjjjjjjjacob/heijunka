// A hard-edged shutter: the next scene's frame slides over the last one. Driven by the frame, not CSS.
import { AbsoluteFill, useCurrentFrame } from "remotion";
import { easeInOut, progress } from "../anim";

export const Wipe: React.FC<{ direction: "up" | "left"; duration: number; children: React.ReactNode }> = ({ direction, duration, children }) => {
  const frame = useCurrentFrame();
  const p = duration === 0 ? 1 : progress(frame, 0, duration, easeInOut);
  const hidden = `${(1 - p) * 100}%`;
  const clipPath = direction === "up" ? `inset(${hidden} 0 0 0)` : `inset(0 0 0 ${hidden})`;
  return <AbsoluteFill style={{ clipPath }}>{children}</AbsoluteFill>;
};
