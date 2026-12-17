// Text reveals. Words rise out of a mask; terminal lines type by string slicing, never by per-character opacity.
import { useCurrentFrame } from "remotion";
import { progress } from "../anim";

type RiseProps = {
  text: string;
  /** First frame of the reveal, in the parent sequence's frames. */
  at: number;
  /** Frames between words. */
  stagger?: number;
  duration?: number;
  style?: React.CSSProperties;
  /** Words to paint in another color, by index. */
  accent?: { words: number[]; color: string };
};

/** A headline whose words rise one after another. The block keeps its full size from frame 0, so layout never shifts. */
export const Rise: React.FC<RiseProps> = ({ text, at, stagger = 3, duration = 18, style, accent }) => {
  const frame = useCurrentFrame();
  const words = text.split(" ");
  return (
    <div style={{ ...style, textWrap: "balance" } as React.CSSProperties}>
      {words.map((w, i) => {
        const p = progress(frame, at + i * stagger, duration);
        return (
          <span key={i} style={{ display: "inline-block", overflow: "hidden", verticalAlign: "top", paddingBottom: "0.14em", marginBottom: "-0.14em" }}>
            <span
              style={{
                display: "inline-block",
                translate: `0px ${(1 - p) * 140}%`,
                opacity: p > 0 ? 1 : 0,
                color: accent?.words.includes(i) ? accent.color : undefined,
              }}
            >
              {w}
            </span>
            {i < words.length - 1 ? <span style={{ display: "inline-block", width: "0.26em" }} /> : null}
          </span>
        );
      })}
    </div>
  );
};

type TypedProps = {
  text: string;
  at: number;
  /** Characters per frame. */
  speed?: number;
  /** Show a block cursor while typing and after, until `cursorUntil`. */
  cursorUntil?: number;
  cursorColor: string;
  style?: React.CSSProperties;
};

/** A terminal line typed by slicing the string. The full string sits behind it, invisible, so the width never changes. */
export const Typed: React.FC<TypedProps> = ({ text, at, speed = 1.2, cursorUntil, cursorColor, style }) => {
  const frame = useCurrentFrame();
  const shown = Math.max(0, Math.min(text.length, Math.floor((frame - at) * speed)));
  const typing = frame >= at && shown < text.length;
  const blinkOn = Math.floor(frame / 15) % 2 === 0;
  const cursor = frame >= at && (typing || (cursorUntil !== undefined ? frame < cursorUntil && blinkOn : false));
  return (
    <span style={{ position: "relative", display: "inline-block", whiteSpace: "pre", ...style }}>
      <span style={{ visibility: "hidden" }}>{text}</span>
      <span style={{ position: "absolute", left: 0, top: 0 }}>
        {text.slice(0, shown)}
        <span style={{ display: "inline-block", width: "0.62em", height: "1.05em", verticalAlign: "-0.16em", background: cursorColor, opacity: cursor ? 1 : 0 }} />
      </span>
    </span>
  );
};

/** Count a number up to its value: reads as a computed result, not a typed one. */
export const Count: React.FC<{ value: number; at: number; duration?: number; digits?: number; style?: React.CSSProperties; from?: number }> = ({
  value,
  at,
  duration = 14,
  digits = 3,
  style,
  from = 0,
}) => {
  const frame = useCurrentFrame();
  const p = progress(frame, at, duration);
  const v = from + (value - from) * p;
  return <span style={{ fontVariantNumeric: "tabular-nums", ...style }}>{v.toFixed(digits)}</span>;
};
