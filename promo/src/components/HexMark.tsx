// The heijunka mark from site/src/components/hex-mark.tsx: a hexagon holding three leveled rows.
// Each row mixes different work; every row has the same total. `assembleAt` builds it piece by piece.
import { useCurrentFrame } from "remotion";
import { easeOut, mix, progress, settle, usePace } from "../anim";

const HEX = "M16 1 28.99 8.5v15L16 31 3.01 23.5v-15Z";
/** [x, y, width, enters from]: the six blocks, in rows. */
const BLOCKS: [number, number, number, -1 | 1][] = [
  [8, 9.5, 10.5, -1],
  [20, 9.5, 4, 1],
  [8, 14.5, 4, -1],
  [13.5, 14.5, 10.5, 1],
  [8, 19.5, 7.25, -1],
  [16.75, 19.5, 7.25, 1],
];

type Props = { size: number; color: string; cut: string; assembleAt?: number; id?: string };

export const HexMark: React.FC<Props> = ({ size, color, cut, assembleAt, id = "hex" }) => {
  const frame = useCurrentFrame();
  const t = usePace();
  const animated = assembleAt !== undefined;
  const at = assembleAt ?? 0;
  const draw = animated ? progress(frame, at, t(22)) : 1;
  const fill = animated ? progress(frame, at + t(12), t(14)) : 1;
  const turn = animated ? mix(progress(frame, at, t(30)), -30, 0) : 0;

  return (
    <svg width={size} height={size} viewBox="0 0 32 32" style={{ overflow: "visible", display: "block" }}>
      <defs>
        <clipPath id={`${id}-clip`}>
          <path d={HEX} />
        </clipPath>
      </defs>
      <g style={{ rotate: `${turn}deg`, transformOrigin: "16px 16px" }}>
        <path d={HEX} fill={color} fillOpacity={fill} stroke={color} strokeWidth={1.1} strokeOpacity={1 - fill} strokeDasharray={92} strokeDashoffset={92 * (1 - draw)} strokeLinejoin="miter" />
        <g clipPath={`url(#${id}-clip)`}>
          {BLOCKS.map(([x, y, w, side], i) => {
            const p = animated ? progress(frame, at + t(22 + Math.floor(i / 2) * 5 + (i % 2) * 2), t(16), settle) : 1;
            const shift = (1 - p) * side * 22;
            return <rect key={i} x={x + shift} y={y} width={w} height={3} fill={cut} opacity={animated ? progress(frame, at + t(20 + i * 2), t(6), easeOut) : 1} />;
          })}
        </g>
      </g>
    </svg>
  );
};
