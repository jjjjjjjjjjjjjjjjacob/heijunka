// Frame-driven timing helpers. Every motion in the videos runs through interpolate() and Easing.bezier().
import { createContext, useContext } from "react";
import { Easing, interpolate } from "remotion";

export const easeOut = Easing.bezier(0.16, 1, 0.3, 1);
export const easeInOut = Easing.bezier(0.45, 0, 0.55, 1);
export const easeIn = Easing.bezier(0.7, 0, 0.84, 0);
/** A small overshoot for parts that lock into place. */
export const settle = Easing.bezier(0.34, 1.4, 0.64, 1);

/** 0 to 1 over [start, start + duration], clamped. */
export const progress = (frame: number, start: number, duration: number, easing: (t: number) => number = easeOut): number =>
  interpolate(frame, [start, start + duration], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing });

/** Map a 0..1 progress value to a range. */
export const mix = (p: number, from: number, to: number): number => from + (to - from) * p;

/** A value that rises with `enter` and falls with `exit`: the product of two clamped progress values. */
export const life = (frame: number, enterAt: number, enterFor: number, exitAt: number, exitFor: number): number =>
  progress(frame, enterAt, enterFor) * (1 - progress(frame, exitAt, exitFor, easeIn));

/** Scene pace. The 9:16 cut plays some scenes faster: every timing in a scene goes through `t()`. */
export const PaceContext = createContext(1);
export const usePace = () => {
  const k = useContext(PaceContext);
  return (frames: number) => frames * k;
};
