"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { MACHINES, MARK, STAGES, type Stage } from "@/lib/blog";

/* ------------------------------------------------------------------------------------------------
 * Shared pieces
 * ---------------------------------------------------------------------------------------------- */

const GRID = "#dde1da";
const AXIS = "var(--color-mute)";
const TEXT = "var(--color-graphite)";
const INK = "var(--color-ink)";
const SURFACE = "#f6f7f4";

/** The width of the chart's box, so text stays its real size on a phone. */
function useWidth(initial = 720) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.max(300, Math.round(entry.contentRect.width)));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

const linear = (d0: number, d1: number, r0: number, r1: number) => (v: number) => r0 + ((v - d0) / (d1 - d0)) * (r1 - r0);
const logScale = (d0: number, d1: number, r0: number, r1: number) => {
  const a = Math.log(d0);
  const b = Math.log(d1);
  return (v: number) => r0 + ((Math.log(Math.max(v, d0)) - a) / (b - a)) * (r1 - r0);
};
const fmt = (v: number, digits = 1) => v.toFixed(digits);

function Tip({ x, y, width, children }: { x: number; y: number; width: number; children: React.ReactNode }) {
  const w = 190;
  const left = Math.min(Math.max(8, x + 12), width - w - 8);
  return (
    <div
      role="status"
      className="pointer-events-none absolute z-10 border border-rule bg-paper px-3 py-2 font-mono text-[11px] leading-[1.6] text-ink shadow-[0_1px_0_rgba(0,0,0,0.04)]"
      style={{ left, top: Math.max(4, y - 12), width: w }}
    >
      {children}
    </div>
  );
}

function Key({ color, label, shape = "dot", hollow = false }: { color: string; label: string; shape?: "dot" | "line" | "dash" | "tick" | "bar"; hollow?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[12px] text-graphite">
      <svg width="18" height="12" aria-hidden className="shrink-0">
        {shape === "dot" ? <circle cx="9" cy="6" r="4" fill={hollow ? "none" : color} stroke={color} strokeWidth={hollow ? 1.5 : 0} /> : null}
        {shape === "line" ? <line x1="1" y1="6" x2="17" y2="6" stroke={color} strokeWidth="2" strokeLinecap="round" /> : null}
        {shape === "dash" ? <line x1="1" y1="6" x2="17" y2="6" stroke={color} strokeWidth="1.5" strokeDasharray="4 3" /> : null}
        {shape === "tick" ? <rect x="7" y="0.75" width="4" height="10.5" fill={hollow ? "none" : color} stroke={color} strokeWidth={hollow ? 1.25 : 0} /> : null}
        {shape === "bar" ? <rect x="3" y="1" width="12" height="10" rx="2" fill={color} /> : null}
      </svg>
      {label}
    </span>
  );
}

function Legend({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-wrap gap-x-4 gap-y-1 px-4 pt-3 md:px-5">{children}</div>;
}

function DataTable({ caption, head, rows }: { caption: string; head: string[]; rows: (string | number)[][] }) {
  return (
    <details className="border-t border-rule px-4 py-2 md:px-5">
      <summary className="plate cursor-pointer select-none py-1 text-mute hover:text-ink">Data</summary>
      <div className="overflow-x-auto pb-2">
        <table className="mt-2 w-full text-left text-[12.5px] tabular-nums">
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr className="border-b border-rule">
              {head.map((h) => (
                <th key={h} scope="col" className="plate whitespace-nowrap py-1.5 pr-4 text-mute">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className="border-b border-rule last:border-0">
                {r.map((c, j) => (
                  <td key={j} className={`whitespace-nowrap py-1.5 pr-4 ${j === 0 ? "text-ink" : "text-graphite"}`}>
                    {c}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function AxisText({ x, y, children, anchor = "middle" }: { x: number; y: number; children: React.ReactNode; anchor?: "start" | "middle" | "end" }) {
  return (
    <text x={x} y={y} textAnchor={anchor} fill={AXIS} fontSize="10.5" style={{ fontFamily: "var(--font-mono)", fontVariationSettings: '"wdth" 87.5' }}>
      {children}
    </text>
  );
}

/** A direct label. The surface-colored halo keeps it legible where it crosses marks. */
function Label({ x, y, children, anchor = "start", weight = 500, fill = TEXT }: { x: number; y: number; children: React.ReactNode; anchor?: "start" | "middle" | "end"; weight?: number; fill?: string }) {
  return (
    <text
      x={x}
      y={y}
      textAnchor={anchor}
      fill={fill}
      fontSize="12"
      fontWeight={weight}
      stroke={SURFACE}
      strokeWidth="4"
      strokeLinejoin="round"
      paintOrder="stroke"
      style={{ fontFamily: "var(--font-sans)" }}
    >
      {children}
    </text>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Constraint strip: edit · place · check · land · deploy, with the post's stage filled in.
 * ---------------------------------------------------------------------------------------------- */

export function ConstraintStrip({ active, waited, compact = false }: { active: Stage; waited?: string; compact?: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <ol aria-label={`Where work waited: ${active}`} className="flex items-center">
        {STAGES.map((s, i) => {
          const on = s === active;
          return (
            <li key={s} className="flex items-center">
              {i > 0 ? (
                <span aria-hidden className={`text-rule ${compact ? "px-1" : "px-1.5"}`}>
                  ·
                </span>
              ) : null}
              <span
                aria-current={on ? "step" : undefined}
                className={`plate border ${compact ? "px-1.5 py-px text-[10px]" : "px-2 py-0.5"} ${on ? "border-ink bg-ink text-paper" : "border-rule text-mute"}`}
              >
                {s}
              </span>
            </li>
          );
        })}
      </ol>
      {waited ? <span className="text-[13px] text-graphite">{waited}</span> : null}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Part 1. CI wall time, 983 runs. Hours since 2026-10-01T00:00Z, wall minutes.
 * Source: GitHub Actions runs of the deploy workflow on the development branch, conclusion success.
 * ---------------------------------------------------------------------------------------------- */

const CI_T0 = Date.UTC(2026, 9, 1);
const CI_CUT = 835.13; // 2026-11-04T19:08Z, the commit that made CI read the proof
const CI_END = 1656; // 2026-12-09T00:00Z
const CI_RAW = "22.8,15.90 23.4,6.93 49.1,8.98 51.9,5.97 67.4,6.32 93.5,9.00 93.9,5.87 94.4,9.32 95.2,6.32 95.4,5.90 95.8,10.00 96.5,6.22 96.8,6.05 97.0,6.18 97.7,5.98 97.9,6.27 99.7,6.08 99.9,8.92 100.0,6.77 100.7,6.95 101.0,6.63 104.6,6.15 110.7,7.32 111.0,7.32 118.2,8.45 119.0,7.80 119.5,8.10 119.9,7.13 120.3,6.87 121.4,6.65 122.1,7.20 123.5,6.50 133.3,7.18 133.7,8.12 135.5,11.95 136.0,8.88 136.2,8.37 137.1,7.52 143.1,7.25 146.0,7.05 146.4,7.25 147.1,6.58 149.0,9.20 164.3,9.40 168.7,8.13 180.3,6.97 181.4,7.38 185.3,9.42 192.6,6.98 216.0,10.50 216.2,6.53 235.0,7.18 236.9,6.88 237.0,6.08 237.8,6.18 238.8,6.68 239.5,6.88 239.9,6.15 240.4,6.28 241.9,6.17 243.8,6.15 260.9,8.75 267.4,6.47 267.5,6.23 268.5,6.05 268.7,6.03 268.9,6.23 269.1,5.95 270.0,6.38 270.2,7.05 289.1,9.02 289.5,9.43 292.4,6.57 293.3,7.10 293.6,6.35 309.6,12.90 309.8,8.67 310.5,10.65 310.9,8.60 311.2,8.85 313.2,7.38 313.4,7.35 314.7,7.03 315.9,10.00 316.6,7.53 316.9,10.23 317.6,6.32 318.0,6.68 318.7,6.92 319.0,6.38 319.2,7.27 320.5,6.82 320.9,6.72 321.0,10.75 321.3,10.90 321.5,9.85 322.0,10.77 322.7,7.00 336.0,11.30 338.4,9.32 339.3,9.27 342.7,9.57 350.1,9.50 352.3,10.30 354.8,10.05 358.4,10.58 364.7,10.53 364.9,6.63 365.2,7.38 365.8,5.72 366.5,5.92 366.9,6.93 367.2,6.72 379.1,7.68 383.3,7.17 384.0,6.98 385.1,6.42 385.6,6.47 390.5,6.17 411.3,6.27 427.4,6.60 428.7,6.35 430.6,6.12 432.4,6.02 434.4,8.57 438.1,9.93 448.6,11.25 449.5,12.15 449.9,7.33 451.1,9.62 451.8,9.57 452.9,15.22 453.4,11.98 454.5,8.03 456.2,12.50 456.8,7.75 456.9,7.12 457.0,9.72 458.2,7.15 458.8,6.80 459.0,10.35 459.2,9.78 459.6,9.98 460.1,12.72 462.3,10.75 462.8,6.43 463.5,10.13 464.0,12.32 464.4,7.00 467.9,12.13 469.3,7.57 470.6,9.20 491.2,13.58 491.4,8.08 491.6,7.75 524.7,12.10 525.1,15.53 525.4,10.02 525.7,13.50 548.6,9.10 549.8,9.12 550.4,11.50 553.7,15.43 555.1,9.43 568.4,6.00 568.7,6.25 568.8,6.17 569.0,6.55 569.1,6.38 569.5,9.52 569.7,8.87 570.1,6.37 570.3,8.17 570.7,6.63 570.9,7.35 571.3,7.02 571.6,8.30 572.0,6.87 572.5,6.15 572.7,10.37 573.1,6.13 573.4,7.37 573.7,9.20 574.3,13.70 577.0,7.52 577.9,9.53 578.8,11.72 579.3,8.48 579.6,6.55 580.5,6.35 581.2,8.18 581.6,8.25 582.0,7.15 596.3,7.90 598.0,10.27 600.2,8.52 600.7,7.62 601.4,6.63 604.2,8.28 616.0,11.33 618.5,14.52 619.7,8.78 621.6,13.18 621.8,9.68 622.4,9.12 623.2,15.52 623.8,14.78 624.3,15.27 624.9,14.02 625.5,6.83 629.9,12.87 630.4,11.68 632.6,7.92 642.7,9.23 643.1,13.53 643.6,15.55 643.9,11.15 645.7,9.17 646.5,12.10 646.7,15.55 667.4,12.02 667.7,9.37 668.0,8.83 668.4,13.65 669.1,10.78 669.9,10.17 670.5,13.82 671.0,9.10 671.4,15.22 671.7,14.20 672.8,9.82 673.2,7.72 690.3,12.80 691.3,10.17 691.8,11.08 692.1,13.88 693.2,8.95 694.1,12.83 694.5,12.32 699.9,7.25 701.4,6.98 701.8,6.52 702.2,7.08 702.6,6.83 714.5,17.53 714.7,13.98 714.9,16.03 715.2,12.07 715.7,28.13 716.8,12.25 717.3,8.03 717.5,11.97 724.6,8.23 727.3,8.12 727.5,5.92 727.9,5.35 728.1,8.13 728.4,9.02 728.6,10.38 728.8,5.98 729.1,8.47 729.2,5.87 729.4,7.87 729.7,9.72 729.8,5.28 729.9,6.05 730.2,8.07 730.4,9.80 730.6,7.67 730.7,5.95 730.9,6.22 731.0,6.62 735.1,10.15 735.3,8.18 735.4,7.25 735.9,11.25 736.4,6.28 736.9,6.00 737.3,11.12 737.5,6.23 738.8,8.27 739.1,7.18 739.7,6.10 739.9,6.27 741.5,7.98 743.7,8.50 743.9,8.03 744.1,10.05 744.4,10.52 744.9,7.52 745.1,7.33 745.3,9.80 745.4,5.70 745.6,10.72 746.0,6.48 746.8,5.57 747.0,7.45 748.1,3.58 748.4,9.52 749.0,9.45 749.1,10.95 749.6,9.17 749.9,10.43 750.1,6.08 750.5,10.97 750.7,10.45 751.2,7.00 751.6,8.55 751.8,9.55 753.2,6.88 753.5,7.93 753.7,7.92 753.7,5.85 754.2,6.12 754.4,6.12 754.6,6.98 755.0,5.95 755.3,6.87 755.4,6.75 755.9,6.00 756.2,5.77 756.9,6.10 757.1,6.00 757.4,6.20 757.7,6.02 757.9,5.98 758.5,6.05 759.3,6.77 759.8,6.95 760.1,8.63 760.6,6.98 760.9,7.20 761.5,6.35 762.4,6.05 762.8,7.45 763.1,6.32 763.3,6.15 763.6,8.32 764.4,6.28 764.6,6.32 764.8,9.70 765.2,6.20 765.5,6.53 765.8,6.18 766.5,6.12 767.4,9.75 767.6,6.97 767.8,6.37 768.0,8.07 768.2,6.32 768.3,5.90 769.1,8.32 769.7,6.42 770.5,6.72 786.8,13.28 787.6,17.53 789.0,9.60 789.7,12.35 790.0,19.07 790.2,11.32 791.1,11.02 791.6,8.90 791.9,9.98 792.1,8.37 792.5,8.78 792.8,10.55 793.0,14.13 793.6,7.15 793.7,7.37 794.8,6.05 795.2,7.23 795.4,11.17 795.9,11.62 796.4,7.40 796.9,7.03 797.8,7.17 798.3,10.13 798.9,9.88 799.4,10.32 799.8,8.62 800.2,7.92 807.0,11.30 809.5,16.67 811.5,10.87 816.6,7.08 817.1,10.32 819.4,7.10 821.9,6.68 822.9,6.68 835.7,18.17 836.0,10.57 837.3,13.48 838.0,18.30 838.3,4.50 849.4,3.82 861.5,4.35 863.3,6.55 865.3,6.95 866.2,4.37 867.0,4.22 867.2,3.77 869.0,3.73 871.7,3.92 872.3,3.75 874.0,3.72 875.3,3.63 880.9,4.80 884.6,4.95 885.4,4.33 885.9,4.93 886.4,4.52 887.3,3.88 887.5,4.22 894.4,9.53 910.2,3.47 910.3,3.33 910.5,3.63 910.9,3.32 911.4,3.35 911.8,3.42 912.1,3.60 912.9,3.37 913.4,3.35 914.3,3.60 916.5,3.47 933.6,3.40 935.2,3.38 936.3,3.45 936.3,3.50 937.0,3.38 938.1,3.88 938.3,3.38 938.5,3.83 938.6,3.43 938.7,3.42 938.8,3.53 938.8,3.43 939.0,3.45 939.6,3.42 940.2,3.53 940.3,3.68 940.3,3.42 940.9,3.62 941.1,3.58 943.1,3.67 945.0,3.87 945.5,3.78 954.7,4.97 956.0,4.83 956.2,4.58 956.7,4.68 956.8,4.62 956.8,4.58 957.0,4.77 957.1,4.43 957.4,5.00 957.9,4.70 958.3,4.70 958.3,4.70 958.5,5.13 958.6,4.70 958.8,5.03 958.9,4.65 959.5,4.33 959.7,5.08 960.1,4.02 960.4,4.60 960.5,4.83 961.0,4.68 961.1,4.28 961.2,4.73 962.1,4.87 962.4,3.93 962.5,4.40 963.1,3.73 963.3,4.75 963.7,4.20 963.8,4.05 964.2,3.67 964.6,3.88 964.9,3.82 965.1,3.70 965.5,3.67 965.8,3.70 966.2,3.63 966.4,3.67 978.5,5.47 978.9,4.58 979.2,4.63 979.3,4.85 979.5,4.85 980.2,5.00 980.3,5.43 980.4,4.87 980.7,5.50 980.8,5.08 980.9,5.13 981.1,5.03 981.2,5.27 981.5,4.83 982.1,4.22 982.3,5.18 983.3,4.18 984.6,4.58 984.7,5.27 984.8,4.53 985.0,4.22 985.2,3.98 987.3,4.03 988.2,3.93 988.6,3.75 989.2,3.72 989.6,3.75 989.9,4.02 990.0,3.78 990.2,3.73 990.5,4.32 991.0,4.25 991.6,3.63 991.9,4.03 992.7,4.13 992.9,3.97 993.5,3.83 994.9,5.12 996.3,3.78 996.4,4.35 997.0,3.88 997.6,4.60 998.0,5.17 998.1,4.47 998.5,3.90 998.9,5.23 1000.5,4.47 1001.8,4.72 1003.9,4.77 1004.1,5.00 1007.5,4.55 1007.8,4.38 1008.0,5.48 1009.7,4.20 1009.9,4.43 1012.0,3.77 1012.8,4.13 1030.0,5.18 1031.9,4.17 1032.2,4.55 1032.7,4.57 1033.4,4.28 1033.7,3.95 1034.2,3.85 1034.6,3.82 1035.0,4.58 1035.4,3.82 1035.8,3.85 1036.1,4.03 1036.8,3.75 1037.2,3.75 1037.6,3.77 1038.1,4.00 1039.8,3.73 1040.2,3.83 1040.4,3.95 1040.8,3.83 1040.9,3.78 1041.3,3.83 1041.5,3.83 1051.4,5.12 1052.3,5.42 1052.8,4.75 1052.9,4.83 1053.6,4.88 1054.3,5.08 1054.8,4.52 1055.1,4.47 1057.0,4.30 1057.4,3.90 1062.6,3.80 1064.7,3.58 1065.8,4.12 1066.3,3.70 1067.0,4.03 1067.8,3.63 1069.9,3.75 1070.6,3.65 1071.5,3.83 1072.3,3.77 1072.6,3.87 1078.2,3.58 1078.6,3.97 1079.0,3.65 1079.4,3.63 1081.8,3.53 1082.8,3.72 1083.6,3.70 1084.1,3.68 1084.4,3.55 1086.0,3.67 1087.2,3.82 1087.8,3.62 1088.2,3.72 1088.7,3.93 1089.2,3.70 1089.7,3.85 1090.2,3.77 1090.8,3.63 1091.3,3.70 1091.8,3.55 1093.2,3.63 1093.5,3.72 1094.0,3.70 1094.2,3.90 1095.0,3.63 1095.5,3.77 1096.5,4.03 1096.9,3.63 1097.5,3.95 1098.0,3.82 1124.2,5.28 1126.5,6.10 1127.3,14.93 1128.3,12.85 1128.7,15.57 1129.2,4.68 1129.4,8.97 1130.1,4.90 1130.5,15.02 1134.1,10.35 1146.8,4.98 1147.0,5.98 1147.1,4.90 1148.0,5.48 1148.3,5.33 1148.8,5.10 1148.9,5.42 1149.2,5.05 1149.3,18.93 1149.6,4.85 1149.8,19.20 1150.7,5.10 1151.0,5.17 1151.4,14.63 1152.7,5.27 1154.0,15.00 1154.4,13.72 1154.5,5.97 1155.0,5.53 1155.1,4.85 1155.2,4.02 1155.7,4.58 1157.0,4.13 1157.1,4.37 1157.3,4.35 1157.9,4.02 1158.4,4.37 1158.5,4.47 1159.1,5.18 1169.8,6.40 1180.2,3.83 1180.9,3.68 1181.2,3.63 1182.1,3.53 1182.4,3.48 1182.6,7.00 1182.8,3.52 1183.7,3.75 1184.1,3.72 1184.2,3.55 1184.3,3.77 1184.6,3.82 1185.1,3.95 1186.0,3.80 1186.7,3.73 1187.7,3.60 1187.8,4.12 1194.6,4.22 1194.9,4.05 1195.8,5.05 1196.0,4.45 1196.3,4.52 1196.4,4.07 1196.7,4.20 1197.0,15.37 1197.6,4.30 1198.1,4.18 1198.6,5.00 1198.8,4.63 1200.1,4.37 1201.1,4.13 1203.3,3.77 1204.1,3.50 1204.8,3.55 1205.4,3.47 1206.3,3.92 1206.4,3.57 1206.5,3.48 1206.7,3.60 1207.3,4.08 1207.3,3.87 1207.4,3.53 1207.5,3.77 1208.1,3.75 1208.3,3.63 1208.4,3.63 1209.3,3.35 1209.7,3.58 1210.7,3.60 1211.2,3.60 1211.8,3.67 1212.1,3.78 1212.3,4.22 1213.2,3.63 1215.2,3.83 1215.3,4.12 1217.7,3.95 1218.1,4.27 1218.6,4.02 1219.7,3.77 1220.0,4.40 1220.1,3.95 1220.2,3.90 1220.3,4.40 1220.4,4.22 1221.2,4.28 1222.0,4.23 1222.1,4.40 1222.4,4.15 1222.4,4.08 1223.2,3.92 1223.6,4.02 1233.9,3.45 1235.5,3.38 1236.1,3.50 1237.1,3.52 1245.4,3.60 1246.0,3.48 1246.3,3.48 1247.1,3.60 1247.2,3.48 1247.6,3.37 1250.0,3.35 1250.4,3.40 1251.3,3.48 1252.5,3.47 1252.6,3.18 1253.0,3.32 1253.1,3.42 1253.6,3.27 1254.1,3.35 1254.9,3.38 1255.5,3.30 1255.7,3.32 1255.9,3.52 1256.1,3.35 1256.4,3.22 1257.4,3.50 1258.3,3.37 1259.2,3.45 1259.9,3.40 1261.3,3.40 1275.3,3.40 1275.3,3.30 1276.3,3.50 1278.5,3.53 1279.4,3.45 1281.0,3.60 1292.8,4.30 1294.2,4.45 1295.1,4.32 1295.2,3.98 1296.9,4.12 1297.3,3.72 1297.9,3.82 1298.6,3.73 1298.8,3.60 1299.6,3.45 1300.3,3.53 1303.4,3.58 1304.4,3.52 1305.7,3.68 1305.8,4.03 1314.3,4.13 1314.3,4.23 1314.4,4.45 1314.7,4.25 1315.4,5.03 1315.7,4.43 1317.1,4.47 1317.5,4.28 1317.8,4.25 1318.1,4.18 1318.4,4.10 1318.5,3.92 1318.6,4.02 1318.8,4.12 1319.1,3.95 1319.4,3.67 1319.5,4.00 1320.0,3.87 1320.6,3.78 1320.9,3.77 1321.3,3.52 1321.5,3.48 1321.6,3.67 1321.7,3.50 1322.0,3.57 1322.3,3.43 1322.4,3.82 1322.8,3.73 1322.9,3.42 1323.0,3.45 1324.3,3.85 1324.4,3.52 1324.9,9.97 1325.0,3.75 1325.3,3.67 1325.4,3.77 1325.7,3.37 1325.8,3.43 1326.0,3.47 1326.2,3.88 1326.7,3.50 1326.8,3.47 1326.9,3.37 1327.0,3.38 1327.4,3.77 1327.5,3.55 1327.7,3.67 1327.8,3.43 1327.8,9.55 1328.0,3.40 1328.2,3.22 1328.2,3.35 1328.4,3.38 1328.9,3.90 1328.9,3.42 1329.1,3.45 1329.4,3.42 1329.6,3.45 1329.7,4.02 1330.0,3.55 1330.2,3.43 1330.4,3.53 1330.6,3.38 1340.0,4.05 1340.1,4.05 1341.2,4.15 1341.3,3.62 1341.5,4.05 1342.3,3.50 1342.4,3.45 1342.6,3.37 1342.8,3.30 1342.8,3.33 1343.9,3.27 1344.1,3.40 1344.2,3.18 1344.3,3.28 1344.7,3.32 1348.6,3.28 1348.7,3.17 1348.8,3.08 1348.9,3.18 1351.6,3.42 1351.7,3.22 1351.8,3.33 1351.9,3.10 1352.5,3.23 1352.7,3.37 1352.8,3.35 1363.0,3.70 1363.3,3.32 1363.5,3.27 1363.8,3.27 1364.9,3.28 1365.6,3.18 1365.8,3.25 1365.9,3.27 1366.1,3.17 1366.4,3.07 1367.1,3.27 1367.6,3.27 1368.3,3.32 1368.5,3.23 1368.6,3.27 1369.3,3.32 1369.4,3.15 1369.5,3.30 1369.7,3.17 1370.2,3.32 1370.5,3.17 1371.3,3.32 1371.3,3.17 1373.8,3.20 1374.1,3.37 1374.2,3.05 1385.7,3.23 1385.8,3.42 1386.0,3.23 1386.1,9.73 1386.8,3.40 1387.9,3.33 1388.4,3.35 1389.2,3.27 1389.4,3.20 1389.9,3.20 1390.8,3.15 1391.2,3.25 1391.4,3.20 1391.7,3.30 1392.9,3.27 1393.5,3.30 1394.0,3.27 1394.4,3.25 1394.6,3.18 1395.2,3.13 1395.5,3.47 1397.7,3.22 1397.9,3.20 1398.2,3.55 1398.3,0.53 1398.6,3.17 1399.4,3.02 1400.9,3.15 1401.0,3.33 1403.3,3.27 1404.2,3.45 1404.4,3.25 1413.1,3.30 1413.5,3.20 1413.6,3.18 1414.4,7.08 1414.6,7.12 1414.9,3.22 1415.7,3.13 1416.1,3.13 1419.5,3.15 1425.5,3.23 1434.7,3.13 1435.4,3.10 1438.1,3.28 1439.0,3.22 1444.7,3.22 1446.0,3.28 1446.8,3.15 1447.2,3.20 1456.9,19.87 1458.5,4.40 1459.9,8.92 1460.7,4.00 1460.8,4.05 1461.1,4.37 1462.7,3.87 1463.8,3.62 1464.9,3.68 1465.0,3.65 1467.9,3.43 1472.4,3.57 1473.7,4.07 1474.0,3.48 1476.3,3.98 1479.5,4.08 1482.7,4.33 1485.5,4.45 1485.7,4.37 1501.4,3.57 1507.0,0.98 1560.8,3.42 1583.0,3.37 1583.0,3.13 1583.3,3.12 1584.2,3.15 1585.8,3.12 1588.1,3.15 1589.3,3.27 1595.1,3.17 1626.5,3.73 1627.8,3.87 1628.1,4.22 1628.3,4.25 1628.5,3.82 1628.7,4.10 1632.7,6.48 1633.2,3.43";
const CI_RUNS: { h: number; m: number }[] = CI_RAW.split(" ").map((p) => {
  const [h, m] = p.split(",");
  return { h: Number(h), m: Number(m) };
});

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

const hoursToDate = (h: number, withTime = false) =>
  new Date(CI_T0 + h * 3_600_000).toLocaleString("en-US", { month: "short", day: "numeric", ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}), timeZone: "UTC" });

const DATE_TICKS = [
  { h: 0, label: "Oct 1" },
  { h: 336, label: "Oct 15" },
  { h: 744, label: "Nov 1" },
  { h: 1080, label: "Nov 15" },
  { h: 1464, label: "Dec 1" },
];

function CiWall() {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const height = 320;
  const m = { l: 40, r: 16, t: 34, b: 30 };
  const x = linear(0, CI_END, m.l, width - m.r);
  const y = logScale(0.5, 32, height - m.b, m.t);
  const before = useMemo(() => CI_RUNS.filter((r) => r.h < CI_CUT), []);
  const after = useMemo(() => CI_RUNS.filter((r) => r.h >= CI_CUT), []);
  const medB = median(before.map((r) => r.m));
  const medA = median(after.map((r) => r.m));
  const pts = CI_RUNS.map((r) => ({ ...r, px: x(r.h), py: y(r.m) }));

  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - box.left;
    const py = e.clientY - box.top;
    let best = -1;
    let dist = 16 * 16;
    pts.forEach((p, i) => {
      const d = (p.px - px) ** 2 + (p.py - py) ** 2;
      if (d < dist) {
        dist = d;
        best = i;
      }
    });
    setHover(best >= 0 ? best : null);
  }

  const hv = hover !== null ? pts[hover] : undefined;
  return (
    <div>
      <Legend>
        <Key color={MARK.wait} label="Before Nov 4: CI ran every check" />
        <Key color={MARK.work} label="From Nov 4: CI skipped what the proof covered" />
        <Key color={INK} shape="line" label="Median" />
      </Legend>
      <div ref={ref} className="relative px-1 md:px-2">
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={`Dot plot of 983 CI runs. Median wall time ${fmt(medB)} minutes before November 4 and ${fmt(medA)} minutes after.`}
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
          className="block touch-none"
        >
          {[1, 2, 5, 10, 20].map((v) => (
            <g key={v}>
              <line x1={m.l} x2={width - m.r} y1={y(v)} y2={y(v)} stroke={GRID} strokeWidth="1" />
              <AxisText x={m.l - 6} y={y(v) + 3.5} anchor="end">
                {v}
              </AxisText>
            </g>
          ))}
          <AxisText x={m.l - 6} y={m.t - 14} anchor="start">
            minutes, log scale
          </AxisText>
          {DATE_TICKS.map((t) => (
            <AxisText key={t.h} x={x(t.h)} y={height - m.b + 18}>
              {t.label}
            </AxisText>
          ))}
          <line x1={m.l} x2={width - m.r} y1={height - m.b} y2={height - m.b} stroke={GRID} />
          {pts.map((p, i) => (
            <circle key={i} cx={p.px} cy={p.py} r={2.6} fill={p.h < CI_CUT ? MARK.wait : MARK.work} fillOpacity={0.55} />
          ))}
          <line x1={x(CI_CUT)} x2={x(CI_CUT)} y1={m.t - 6} y2={height - m.b} stroke={MARK.limit} strokeWidth="1.5" strokeDasharray="6 4" />
          <Label x={x(CI_CUT) + 6} y={m.t - 2} weight={600} fill={INK}>
            Nov 4: CI reads the proof
          </Label>
          <line x1={x(0)} x2={x(CI_CUT)} y1={y(medB)} y2={y(medB)} stroke={INK} strokeWidth="2" strokeLinecap="round" />
          <line x1={x(CI_CUT)} x2={x(CI_END)} y1={y(medA)} y2={y(medA)} stroke={INK} strokeWidth="2" strokeLinecap="round" />
          <Label x={x(CI_CUT) - 8} y={y(medB) - 30} anchor="end" weight={600} fill={INK}>
            {`median ${fmt(medB)} min, ${before.length} runs`}
          </Label>
          <Label x={x(CI_END) - 8} y={y(medA) + 26} anchor="end" weight={600} fill={INK}>
            {`median ${fmt(medA)} min, ${after.length} runs`}
          </Label>
          {hv ? <circle cx={hv.px} cy={hv.py} r={5} fill={hv.h < CI_CUT ? MARK.wait : MARK.work} stroke={SURFACE} strokeWidth="2" /> : null}
        </svg>
        {hv ? (
          <Tip x={hv.px} y={hv.py} width={width}>
            <div>{hoursToDate(hv.h, true)} UTC</div>
            <div>{fmt(hv.m)} min wall time</div>
            <div className="text-mute">{hv.h < CI_CUT ? "before the proof" : "after the proof"}</div>
          </Tip>
        ) : null}
      </div>
      <DataTable
        caption="CI wall time by period"
        head={["Period", "Successful runs", "Median minutes", "90th percentile"]}
        rows={[
          ["Oct 1 to Nov 4", before.length, fmt(medB), "12.3"],
          ["Nov 4 to Dec 8", after.length, fmt(medA), "5.1"],
        ]}
      />
    </div>
  );
}

/* Part 1, second panel. Runner minutes per run for the 35 runs with job details. */
const RUNNER_RAW =
  "185.3,17.52 630.4,95.67 667.4,30.43 671.7,53.58 699.9,19.45 727.9,9.88 731.0,18.12 744.1,27.87 750.1,16.73 755.9,17.28 763.1,18.33 769.1,32.05 793.6,24.67 811.5,22.95 867.0,5.45 910.3,3.28 938.3,3.50 954.7,5.05 959.5,4.20 964.6,3.77 980.8,4.92 989.2,3.70 997.6,4.47 1030.0,5.27 1039.8,3.72 1057.4,6.17 1304.4,3.47 1317.1,6.02 1319.4,4.95 1322.0,3.58 1325.0,5.15 1326.9,3.28 1328.2,3.30 1330.2,3.37 1342.4,4.53";
const RUNNER: { h: number; m: number }[] = RUNNER_RAW.split(" ").map((p) => {
  const [h, m] = p.split(",");
  return { h: Number(h), m: Number(m) };
});

function dodge(xs: number[], r: number) {
  const placed: { x: number; dy: number }[] = [];
  return xs.map((x) => {
    for (const dy of [0, -1, 1, -2, 2, -3, 3]) {
      if (!placed.some((p) => p.dy === dy && Math.abs(p.x - x) < 2 * r + 1)) {
        placed.push({ x, dy });
        return dy;
      }
    }
    return 0;
  });
}

function CiRunner() {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<{ g: number; i: number } | null>(null);
  const m = { l: 120, r: 20, t: 22, b: 44 };
  const rowH = 92;
  const height = m.t + rowH * 2 + m.b;
  const x = logScale(2, 120, m.l, width - m.r);
  const r = 5;
  const groups = [
    { name: "Before Nov 4", runs: RUNNER.filter((d) => d.h < CI_CUT), color: MARK.wait },
    { name: "From Nov 4", runs: RUNNER.filter((d) => d.h >= CI_CUT), color: MARK.work },
  ].map((g, gi) => {
    const sorted = [...g.runs].sort((a, b) => a.m - b.m);
    const dys = dodge(
      sorted.map((d) => x(d.m)),
      r,
    );
    const cy = m.t + rowH * gi + rowH / 2 + 8;
    const top = cy + Math.min(...dys) * (2 * r + 1) - r;
    return { ...g, cy, top, med: median(g.runs.map((d) => d.m)), dots: sorted.map((d, i) => ({ ...d, px: x(d.m), py: cy + dys[i]! * (2 * r + 1) })) };
  });
  const hv = hover ? groups[hover.g]!.dots[hover.i] : undefined;
  return (
    <div>
      <div ref={ref} className="relative px-1 pt-2 md:px-2">
        <svg width={width} height={height} role="img" aria-label={`Runner minutes per run. Median ${fmt(groups[0]!.med)} before, ${fmt(groups[1]!.med)} after.`} className="block">
          {[2, 5, 10, 20, 50, 100].map((v) => (
            <g key={v}>
              <line x1={x(v)} x2={x(v)} y1={m.t} y2={height - m.b} stroke={GRID} />
              <AxisText x={x(v)} y={height - m.b + 16}>
                {v}
              </AxisText>
            </g>
          ))}
          <AxisText x={width - m.r} y={height - 6} anchor="end">
            runner minutes per run, log scale
          </AxisText>
          {groups.map((g, gi) => (
            <g key={g.name}>
              <Label x={8} y={g.cy - 3} weight={600} fill={INK}>
                {g.name}
              </Label>
              <AxisText x={8} y={g.cy + 12} anchor="start">
                {`${g.runs.length} sampled runs`}
              </AxisText>
              {g.dots.map((d, i) => (
                <circle
                  key={i}
                  cx={d.px}
                  cy={d.py}
                  r={hover && hover.g === gi && hover.i === i ? r + 1.5 : r}
                  fill={g.color}
                  stroke={SURFACE}
                  strokeWidth="2"
                  onPointerEnter={() => setHover({ g: gi, i })}
                  onPointerLeave={() => setHover(null)}
                />
              ))}
              <line x1={x(g.med)} x2={x(g.med)} y1={g.top - 4} y2={2 * g.cy - g.top + 4} stroke={INK} strokeWidth="2" />
              <Label x={x(g.med)} y={g.top - 9} anchor="middle" weight={600} fill={INK}>
                {`median ${fmt(g.med)}`}
              </Label>
            </g>
          ))}
        </svg>
        {hv ? (
          <Tip x={hv.px} y={hv.py} width={width}>
            <div>{hoursToDate(hv.h)}</div>
            <div>{fmt(hv.m)} runner minutes</div>
          </Tip>
        ) : null}
      </div>
      <DataTable
        caption="Runner minutes per run, sampled runs"
        head={["Period", "Sampled runs", "Median", "Lowest", "Highest"]}
        rows={groups.map((g) => [g.name, g.runs.length, fmt(g.med), fmt(Math.min(...g.runs.map((d) => d.m))), fmt(Math.max(...g.runs.map((d) => d.m)))])}
      />
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Part 2. Admission simulator: the reviewer's replay case from the November 12 fix.
 * ---------------------------------------------------------------------------------------------- */

const SIM = { cores: 24, base: 6, cost: 5, arrivals: 12, gateDelay: 40, starting: 3, dt: 1 / 12 } as const;
type Rule = "load" | "reserve";

/** The x axis runs to 90 minutes, or further when slow arrivals push the last gate past it. */
const simMinutes = (interval: number) => Math.max(90, Math.ceil(((SIM.arrivals - 1) * interval + SIM.gateDelay + 6) / 15) * 15);

type SimResult = {
  series: { t: number; load: number; committed: number }[];
  arrivals: { t: number; admitted: boolean; after: number }[];
  crossCommitted: number | null;
  peak: number;
};

/**
 * One-minute load average (load1) of the machine's demand, in 5-second steps. Demand is the base load plus
 * 5 cores for each admitted task whose gate has started. A lease counts as starting for its first 3 minutes.
 */
function simulate(rule: Rule, interval: number): SimResult {
  const { cores, base, cost, arrivals, gateDelay, starting, dt } = SIM;
  const decay = Math.exp(-dt);
  const leases: number[] = [];
  const times = Array.from({ length: arrivals }, (_, k) => +(k * interval).toFixed(4));
  const out: SimResult = { series: [], arrivals: [], crossCommitted: null, peak: 0 };
  let load1 = base;
  let next = 0;
  const steps = Math.round(simMinutes(interval) / dt);
  for (let s = 0; s <= steps; s++) {
    const t = s * dt;
    while (next < times.length && times[next]! <= t + 1e-9) {
      const startingCost = leases.filter((a) => t - a < starting).length * cost;
      const reserved = leases.length * cost;
      const after = (rule === "load" ? load1 + startingCost + cost : Math.max(load1 + startingCost, reserved) + cost) / cores;
      const admitted = after <= 1 + 1e-9;
      if (admitted) leases.push(times[next]!);
      out.arrivals.push({ t: times[next]!, admitted, after });
      next++;
    }
    const demand = base + leases.filter((a) => t >= a + gateDelay).length * cost;
    const committed = leases.length * cost;
    if (out.crossCommitted === null && committed / cores > 1) out.crossCommitted = t;
    out.peak = Math.max(out.peak, load1 / cores);
    if (s % 3 === 0) out.series.push({ t, load: load1 / cores, committed: committed / cores });
    load1 = load1 * decay + demand * (1 - decay);
  }
  return out;
}

function pathOf(points: { x: number; y: number }[], step = false) {
  return points
    .map((p, i) => {
      if (i === 0) return `M${p.x.toFixed(1)},${p.y.toFixed(1)}`;
      if (!step) return `L${p.x.toFixed(1)},${p.y.toFixed(1)}`;
      const prev = points[i - 1]!;
      return `L${p.x.toFixed(1)},${prev.y.toFixed(1)}L${p.x.toFixed(1)},${p.y.toFixed(1)}`;
    })
    .join("");
}

function AdmissionSim() {
  const [ref, width] = useWidth();
  const [rule, setRule] = useState<Rule>("load");
  const [interval, setArrivalInterval] = useState(4);
  const [hover, setHover] = useState<number | null>(null);
  const sims = useMemo(() => ({ load: simulate("load", interval), reserve: simulate("reserve", interval) }), [interval]);
  const sim = sims[rule];
  const count = (r: SimResult) => r.arrivals.filter((a) => a.admitted).length;
  const minutes = simMinutes(interval);
  const height = 310;
  const m = { l: 40, r: 64, t: 30, b: 46 };
  const x = linear(0, minutes, m.l, width - m.r);
  const y = linear(0, 3, height - m.b, m.t);
  const at = (k: "load" | "committed") => sim.series.map((p) => ({ x: x(p.t), y: y(p[k]) }));
  const loadPts = at("load");
  const area = `${pathOf(loadPts)}L${x(minutes).toFixed(1)},${y(0).toFixed(1)}L${x(0).toFixed(1)},${y(0).toFixed(1)}Z`;
  const admitted = count(sim);
  const hv = hover !== null ? sim.series[hover] : undefined;
  const last = sim.series[sim.series.length - 1]!;
  const ticks = Array.from({ length: minutes / 15 + 1 }, (_, i) => i * 15);

  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const t = ((e.clientX - box.left - m.l) / (width - m.l - m.r)) * minutes;
    if (t < 0 || t > minutes) return setHover(null);
    setHover(Math.min(sim.series.length - 1, Math.max(0, Math.round(t / (SIM.dt * 3)))));
  }

  const btn = (on: boolean) => `border px-3 py-1.5 text-[13px] transition-colors ${on ? "border-ink bg-ink text-paper" : "border-rule text-graphite hover:border-graphite hover:text-ink"}`;
  return (
    <div>
      <div className="flex flex-wrap items-end gap-x-6 gap-y-3 border-b border-rule px-4 py-3 md:px-5">
        <div>
          <div className="plate mb-1.5 text-mute" id="sim-rule">
            Admission rule
          </div>
          <div role="group" aria-labelledby="sim-rule" className="flex flex-wrap gap-2">
            <button type="button" aria-pressed={rule === "load"} onClick={() => setRule("load")} className={btn(rule === "load")}>
              Load only · {count(sims.load)} admitted
            </button>
            <button type="button" aria-pressed={rule === "reserve"} onClick={() => setRule("reserve")} className={btn(rule === "reserve")}>
              Load + reservation · {count(sims.reserve)} admitted
            </button>
          </div>
        </div>
        <label className="grid min-w-[220px] flex-1 gap-1.5">
          <span className="plate text-mute">
            Arrival interval <span className="font-mono normal-case tracking-normal text-ink">{interval} min</span>
          </span>
          <input type="range" min={1} max={8} step={0.5} value={interval} onChange={(e) => setArrivalInterval(Number(e.target.value))} className="w-full accent-[#111316]" />
        </label>
      </div>
      <Legend>
        <Key color={MACHINES.desktop.color} shape="line" label="Measured load (load1)" />
        <Key color={INK} shape="line" label="Committed cost of live leases" />
        <Key color={MARK.work} shape="tick" label="Admitted" />
        <Key color={MARK.refused} shape="tick" hollow label="Refused, exit 75" />
      </Legend>
      <div ref={ref} className="relative px-1 md:px-2">
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={`Simulation: ${admitted} of ${SIM.arrivals} tasks admitted with the ${rule === "load" ? "load-only" : "reservation"} rule. Measured load peaks at ${fmt(sim.peak, 2)} per core.`}
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
          className="block touch-none"
        >
          {[0, 0.5, 1.5, 2, 2.5, 3].map((v) => (
            <g key={v}>
              <line x1={m.l} x2={width - m.r} y1={y(v)} y2={y(v)} stroke={GRID} />
              <AxisText x={m.l - 6} y={y(v) + 3.5} anchor="end">
                {v.toFixed(1)}
              </AxisText>
            </g>
          ))}
          <AxisText x={m.l - 6} y={m.t - 14} anchor="start">
            load per core
          </AxisText>
          {ticks.map((t) => (
            <AxisText key={t} x={x(t)} y={height - 8}>
              {t}
            </AxisText>
          ))}
          <AxisText x={width - m.r} y={height - 22} anchor="end">
            minutes
          </AxisText>
          <path d={area} fill={MACHINES.desktop.color} fillOpacity={0.1} />
          <line x1={m.l} x2={width - m.r} y1={y(1)} y2={y(1)} stroke={MARK.limit} strokeWidth="1.5" strokeDasharray="6 4" />
          <AxisText x={width - m.r + 4} y={y(1) + 3.5} anchor="start">
            limit 1.0
          </AxisText>
          <path d={pathOf(at("committed"), true)} fill="none" stroke={INK} strokeWidth="2" strokeLinejoin="round" />
          <path d={pathOf(loadPts)} fill="none" stroke={MACHINES.desktop.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
          <AxisText x={width - m.r + 4} y={y(last.load) + (Math.abs(last.load - 1) < 0.12 ? -8 : 3.5)} anchor="start">
            {fmt(last.load, 2)}
          </AxisText>
          <line x1={m.l} x2={width - m.r} y1={height - m.b + 6} y2={height - m.b + 6} stroke={GRID} />
          {sim.arrivals.map((a, i) => (
            <rect
              key={i}
              x={x(a.t) - 2}
              y={height - m.b + 1}
              width={4}
              height={11}
              fill={a.admitted ? MARK.work : SURFACE}
              stroke={a.admitted ? MARK.work : MARK.refused}
              strokeWidth={a.admitted ? 0 : 1.25}
            />
          ))}
          {hv ? (
            <g>
              <line x1={x(hv.t)} x2={x(hv.t)} y1={m.t} y2={height - m.b} stroke={MARK.limit} strokeWidth="1" />
              <circle cx={x(hv.t)} cy={y(hv.committed)} r={4} fill={INK} stroke={SURFACE} strokeWidth="2" />
              <circle cx={x(hv.t)} cy={y(hv.load)} r={4} fill={MACHINES.desktop.color} stroke={SURFACE} strokeWidth="2" />
            </g>
          ) : null}
        </svg>
        {hv ? (
          <Tip x={x(hv.t)} y={m.t + 10} width={width}>
            <div>minute {Math.round(hv.t)}</div>
            <div>measured load {fmt(hv.load, 2)}</div>
            <div>committed cost {fmt(hv.committed, 2)}</div>
          </Tip>
        ) : null}
      </div>
      <p className="px-4 pb-3 text-[13px] leading-relaxed text-graphite md:px-5">
        {admitted} of {SIM.arrivals} tasks admitted, {SIM.arrivals - admitted} refused.{" "}
        {sim.crossCommitted !== null
          ? `Committed cost passes the limit at minute ${Math.round(sim.crossCommitted)}, while measured load stays at ${fmt(SIM.base / SIM.cores, 2)}. `
          : "Committed cost stays under the limit. "}
        Measured load peaks at {fmt(sim.peak, 2)} per core
        {rule === "reserve" && sim.peak > 1 ? `: the ${admitted} gates hold ${admitted * SIM.cost} cores, and the machine's own load adds ${SIM.base}` : ""}.
      </p>
      <DataTable
        caption="Admission decisions at each arrival"
        head={["Arrival minute", "Load only", "Load + reservation"]}
        rows={sims.load.arrivals.map((a, i) => {
          const b = sims.reserve.arrivals[i]!;
          const cell = (d: { admitted: boolean; after: number }) => `${d.admitted ? "admitted" : "refused"} at ${d.after.toFixed(4)}`;
          return [a.t, cell(a), cell(b)];
        })}
      />
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Part 3. The desktop's swap refusals, 2026-11-21 19:50 to 21:50 local (03:50Z to 05:50Z on the 22nd).
 * Each entry: minutes since 19:50, desktop swap GB (2^30 bytes), desktop load per core,
 * laptop load per core (-1 when the refusal has no laptop entry), desktop GB available, swap was the only cause (1).
 * Source: the laptop's placement_refusals table.
 * ---------------------------------------------------------------------------------------------- */

const SWAP_RAW =
  "8.71,33.10,0.71,-1.00,46.7,1 21.34,33.36,2.41,2.41,37.1,0 21.35,33.36,2.41,2.41,37.1,0 21.43,33.36,2.36,2.85,38.4,0 21.49,33.36,2.27,3.53,38.4,0 22.12,33.36,2.01,5.60,40.3,0 22.13,33.36,1.94,5.60,40.3,0 22.31,33.36,1.81,6.28,40.3,0 22.98,33.34,1.41,6.18,41.0,0 23.08,33.34,1.39,6.22,41.0,0 23.21,33.34,1.37,6.08,41.0,0 23.47,33.33,1.35,6.18,41.0,0 26.05,32.94,0.71,9.95,42.9,1 29.35,32.94,0.27,2.37,44.2,1 30.22,32.94,0.27,1.15,44.2,1 30.31,32.94,0.26,1.08,44.2,1 30.73,32.94,0.23,0.85,44.2,1 30.80,32.94,0.25,0.79,44.2,1 31.34,32.93,0.85,0.78,43.5,0 32.54,32.93,2.05,1.86,41.6,0 32.61,32.93,2.25,1.75,41.6,0 33.62,32.93,2.58,3.94,41.0,0 34.52,32.93,2.33,5.05,41.6,0 34.52,32.93,2.33,5.05,41.6,0 34.52,32.93,2.33,5.05,41.6,0 40.09,32.91,0.93,1.56,39.0,0 41.61,32.90,1.26,1.75,39.7,0 41.82,32.90,1.10,1.50,39.7,0 48.21,32.90,1.39,1.13,41.0,0 49.56,32.90,0.98,0.62,41.6,0 49.93,32.90,0.95,1.10,42.2,0 55.34,32.90,0.58,0.73,45.4,1 55.57,32.90,0.58,0.75,45.4,1 60.13,32.89,0.14,0.55,45.4,1 61.78,32.87,0.15,0.57,52.5,1 62.73,32.87,0.17,0.75,52.5,1 62.93,32.87,0.17,1.01,52.5,1 65.60,32.87,0.19,1.13,53.1,1 66.27,32.87,1.13,1.03,52.5,0 70.52,32.87,1.40,0.73,52.5,0 71.00,32.87,2.02,0.83,52.5,0 71.38,32.87,2.28,0.85,52.5,0 71.57,32.87,2.11,0.74,52.5,0 72.10,32.87,1.83,1.35,52.5,0 76.74,32.86,0.85,1.37,53.1,0 76.85,32.86,0.81,1.30,53.1,0 77.46,32.86,0.61,2.29,53.1,1 81.48,32.86,0.16,0.83,52.5,1 83.29,32.86,0.19,1.29,53.8,1 83.41,32.86,0.19,1.19,53.8,1 88.44,32.86,0.18,2.00,53.8,1 90.68,32.86,0.15,5.57,53.8,1 91.29,32.86,0.15,5.78,53.8,1 96.75,32.86,0.22,0.61,52.5,1 96.91,32.86,0.22,0.56,52.5,1 98.58,32.84,0.21,1.57,52.5,1 101.06,32.84,0.93,2.79,53.8,0 101.35,32.84,1.13,2.30,53.8,0 107.91,32.84,0.33,2.32,53.8,1 108.13,32.84,0.29,2.40,53.8,1";
const SWAP = SWAP_RAW.split(" ").map((p) => {
  const [t, swap, desk, lap, avail, only] = p.split(",").map(Number) as [number, number, number, number, number, number];
  return { t, swap, desk, lap, avail, only: only === 1 };
});

const clock = (t: number) => {
  const total = 19 * 60 + 50 + t;
  const h = Math.floor(total / 60);
  const mm = Math.floor(total % 60);
  return `${h > 12 ? h - 12 : h}:${String(mm).padStart(2, "0")} p.m.`;
};

function SwapTimeline() {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const m = { l: 44, r: 86 };
  const top = { y0: 30, h: 96 };
  const band = { y0: top.y0 + top.h + 16, h: 22 };
  const bottom = { y0: band.y0 + band.h + 22, h: 150 };
  const height = bottom.y0 + bottom.h + 30;
  const x = linear(0, 120, m.l, width - m.r);
  // Swap sat between 32.8 and 33.4 GB all evening, so the axis spans 30 to 34 GB to show it against the limit.
  const ys = linear(30, 34, top.y0 + top.h, top.y0);
  const yl = logScale(0.1, 12, bottom.y0 + bottom.h, bottom.y0);
  const desk = SWAP.map((d) => ({ x: x(d.t), y: yl(d.desk) }));
  const lap = SWAP.filter((d) => d.lap >= 0).map((d) => ({ x: x(d.t), y: yl(d.lap) }));
  const swap = SWAP.map((d) => ({ x: x(d.t), y: ys(d.swap) }));
  const only = SWAP.filter((d) => d.only).length;

  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - box.left;
    let best = -1;
    let dist = 14;
    SWAP.forEach((d, i) => {
      const dd = Math.abs(x(d.t) - px);
      if (dd < dist) {
        dist = dd;
        best = i;
      }
    });
    setHover(best >= 0 ? best : null);
  }

  const hv = hover !== null ? SWAP[hover] : undefined;
  const lastDesk = desk[desk.length - 1]!;
  const lastLap = lap[lap.length - 1]!;
  return (
    <div>
      <Legend>
        <Key color={MACHINES.desktop.color} label="Desktop" />
        <Key color={MACHINES.laptop.color} label="Laptop" />
        <Key color={MARK.refused} shape="tick" label={`Refused, swap the desktop's only cause (${only})`} />
        <Key color={MARK.refused} shape="tick" hollow label={`Refused, desktop also over its load limit (${SWAP.length - only})`} />
      </Legend>
      <div ref={ref} className="relative px-1 md:px-2">
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={`Timeline of ${SWAP.length} refusals. The desktop's swap stayed between 32.8 and 33.4 GB, over its 32 GB limit, while its load per core fell as low as 0.14.`}
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
          className="block touch-none"
        >
          <Label x={m.l} y={top.y0 - 12} weight={600} fill={INK}>
            Desktop swap used, GB (axis from 30)
          </Label>
          {[30, 32, 34].map((v) => (
            <g key={v}>
              <line x1={m.l} x2={width - m.r} y1={ys(v)} y2={ys(v)} stroke={GRID} />
              <AxisText x={m.l - 6} y={ys(v) + 3.5} anchor="end">
                {v}
              </AxisText>
            </g>
          ))}
          <line x1={m.l} x2={width - m.r} y1={ys(32)} y2={ys(32)} stroke={MARK.limit} strokeWidth="1.5" strokeDasharray="6 4" />
          <AxisText x={width - m.r + 4} y={ys(32) + 3.5} anchor="start">
            limit 32
          </AxisText>
          <path d={pathOf(swap)} fill="none" stroke={MACHINES.desktop.color} strokeWidth="2" strokeLinejoin="round" />
          {swap.map((p, i) => (
            <circle key={i} cx={p.x} cy={p.y} r={3} fill={MACHINES.desktop.color} stroke={SURFACE} strokeWidth="1.5" />
          ))}
          <AxisText x={width - m.r + 4} y={ys(33.1) + 3.5} anchor="start">
            32.8–33.4
          </AxisText>

          {SWAP.map((d, i) => (
            <rect
              key={i}
              x={x(d.t) - 1.75}
              y={band.y0}
              width={3.5}
              height={band.h}
              fill={d.only ? MARK.refused : SURFACE}
              stroke={MARK.refused}
              strokeWidth={d.only ? 0 : 1}
              opacity={hover === null || hover === i ? 1 : 0.55}
            />
          ))}
          <AxisText x={width - m.r + 4} y={band.y0 + 15} anchor="start">
            {`${SWAP.length} refusals`}
          </AxisText>

          <Label x={m.l} y={bottom.y0 - 8} weight={600} fill={INK}>
            Measured load per core, log scale
          </Label>
          {[0.1, 0.3, 1, 3, 10].map((v) => (
            <g key={v}>
              <line x1={m.l} x2={width - m.r} y1={yl(v)} y2={yl(v)} stroke={GRID} />
              <AxisText x={m.l - 6} y={yl(v) + 3.5} anchor="end">
                {v}
              </AxisText>
            </g>
          ))}
          <line x1={m.l} x2={width - m.r} y1={yl(1)} y2={yl(1)} stroke={MARK.limit} strokeWidth="1.5" strokeDasharray="6 4" />
          <AxisText x={width - m.r + 4} y={yl(1) - 4} anchor="start">
            limit 1.0
          </AxisText>
          <path d={pathOf(lap)} fill="none" stroke={MACHINES.laptop.color} strokeWidth="1.5" strokeOpacity={0.6} strokeLinejoin="round" />
          <path d={pathOf(desk)} fill="none" stroke={MACHINES.desktop.color} strokeWidth="1.5" strokeOpacity={0.6} strokeLinejoin="round" />
          {lap.map((p, i) => (
            <circle key={`l${i}`} cx={p.x} cy={p.y} r={3.5} fill={MACHINES.laptop.color} stroke={SURFACE} strokeWidth="1.5" />
          ))}
          {desk.map((p, i) => (
            <circle key={`d${i}`} cx={p.x} cy={p.y} r={3.5} fill={MACHINES.desktop.color} stroke={SURFACE} strokeWidth="1.5" />
          ))}
          <Label x={Math.min(lastLap.x + 8, width - m.r + 4)} y={lastLap.y - 6}>
            Laptop
          </Label>
          <Label x={Math.min(lastDesk.x + 8, width - m.r + 4)} y={lastDesk.y + 14}>
            Desktop
          </Label>
          {[10, 40, 70, 100].map((t) => (
            <AxisText key={t} x={x(t)} y={height - 8}>
              {clock(t)}
            </AxisText>
          ))}
          {hv ? <line x1={x(hv.t)} x2={x(hv.t)} y1={top.y0} y2={bottom.y0 + bottom.h} stroke={MARK.limit} strokeWidth="1" /> : null}
        </svg>
        {hv ? (
          <Tip x={x(hv.t)} y={band.y0} width={width}>
            <div>{clock(hv.t)}</div>
            <div>desktop swap {fmt(hv.swap, 2)} GB</div>
            <div>desktop load {fmt(hv.desk, 2)}/core</div>
            <div>laptop load {hv.lap >= 0 ? `${fmt(hv.lap, 2)}/core` : "not recorded"}</div>
            <div>desktop free {fmt(hv.avail)} GB</div>
            <div className="text-mute">{hv.only ? "swap was the desktop's only cause" : "desktop also over its load limit"}</div>
          </Tip>
        ) : null}
      </div>
      <DataTable
        caption="Refusals that named the desktop's swap"
        head={["Group", "Refusals", "Desktop swap, GB", "Desktop load per core", "Desktop free, GB"]}
        rows={[
          ["Swap the only cause", only, "32.84 to 33.10", "0.14 to 0.71", "42.9 to 53.8"],
          ["Also over the load limit", SWAP.length - only, "32.84 to 33.36", "0.81 to 2.58", "37.1 to 53.8"],
          ["All", SWAP.length, "32.84 to 33.36", "0.14 to 2.58", "37.1 to 53.8"],
        ]}
      />
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Part 4. Merge train: sizes started and landed, and expected landings per run.
 * Started: 155 train runs by changes at start (results.log). Landed: 87 runs by changes landed (train logs).
 * ---------------------------------------------------------------------------------------------- */

const STARTED = [121, 22, 9, 1, 1, 1, 0, 0];
const LANDED = [73, 8, 5, 1, 0, 0, 0, 0];

const expected = (n: number, f: number) => n * (1 - f) ** n;

function niceMax(v: number) {
  for (const s of [0.5, 1, 1.5, 2, 3, 4, 5, 6]) if (v <= s) return s;
  return Math.ceil(v);
}

function TrainBars({ width }: { width: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const height = 260;
  const m = { l: 36, r: 8, t: 22, b: 40 };
  const band = (width - m.l - m.r) / 8;
  const bar = Math.min(22, (band - 10) / 2);
  const y = linear(0, 130, height - m.b, m.t);
  const roundedTop = (bx: number, v: number) => {
    if (v === 0) return "";
    const top = y(v);
    const base = y(0);
    const rr = Math.min(4, (base - top) / 2, bar / 2);
    return `M${bx},${base}V${top + rr}Q${bx},${top} ${bx + rr},${top}H${bx + bar - rr}Q${bx + bar},${top} ${bx + bar},${top + rr}V${base}Z`;
  };
  return (
    <div className="relative">
      <svg width={width} height={height} role="img" aria-label="Train runs by size. 121 of 155 started with one change. Of 87 that landed, 73 landed one change." className="block">
        {[0, 40, 80, 120].map((v) => (
          <g key={v}>
            <line x1={m.l} x2={width - m.r} y1={y(v)} y2={y(v)} stroke={GRID} />
            <AxisText x={m.l - 6} y={y(v) + 3.5} anchor="end">
              {v}
            </AxisText>
          </g>
        ))}
        <AxisText x={m.l - 6} y={m.t - 10} anchor="start">
          runs
        </AxisText>
        {STARTED.map((s, i) => {
          const cx = m.l + band * i + band / 2;
          const a = cx - bar - 1;
          const b = cx + 1;
          const l = LANDED[i]!;
          return (
            <g key={i} onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover(null)}>
              <rect x={m.l + band * i} y={m.t} width={band} height={height - m.t - m.b} fill="transparent" />
              <path d={roundedTop(a, s)} fill={MARK.wait} opacity={hover === null || hover === i ? 1 : 0.6} />
              <path d={roundedTop(b, l)} fill={MARK.work} opacity={hover === null || hover === i ? 1 : 0.6} />
              {s > 0 ? (
                <AxisText x={a + bar / 2} y={y(s) - 4}>
                  {s}
                </AxisText>
              ) : null}
              {l > 0 ? (
                <AxisText x={b + bar / 2} y={y(l) - 4}>
                  {l}
                </AxisText>
              ) : null}
              <AxisText x={cx} y={height - m.b + 16}>
                {i + 1}
              </AxisText>
            </g>
          );
        })}
        <AxisText x={(m.l + width - m.r) / 2} y={height - 6}>
          changes in the run
        </AxisText>
      </svg>
      {hover !== null ? (
        <Tip x={m.l + band * hover + band / 2} y={m.t + 20} width={width}>
          <div>{hover + 1} {hover === 0 ? "change" : "changes"}</div>
          <div>{STARTED[hover]} runs started</div>
          <div>{LANDED[hover]} runs landed</div>
        </Tip>
      ) : null}
    </div>
  );
}

function BatchCurve({ width, f }: { width: number; f: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const height = 260;
  const m = { l: 36, r: 16, t: 22, b: 40 };
  const vals = Array.from({ length: 8 }, (_, i) => expected(i + 1, f));
  const best = vals.indexOf(Math.max(...vals));
  const top = niceMax(Math.max(...vals) * 1.12);
  const x = linear(1, 8, m.l + 14, width - m.r - 14);
  const y = linear(0, top, height - m.b, m.t);
  const ticks = [0, top / 2, top];
  const pts = vals.map((v, i) => ({ x: x(i + 1), y: y(v) }));
  const bp = pts[best]!;
  return (
    <div className="relative">
      <svg width={width} height={height} role="img" aria-label={`Expected landings per run at a ${Math.round(f * 100)}% failure rate. Best batch size ${best + 1}, ${fmt(vals[best]!, 2)} per run.`} className="block">
        {ticks.map((v) => (
          <g key={v}>
            <line x1={m.l} x2={width - m.r} y1={y(v)} y2={y(v)} stroke={GRID} />
            <AxisText x={m.l - 6} y={y(v) + 3.5} anchor="end">
              {v % 1 === 0 ? v : v.toFixed(2)}
            </AxisText>
          </g>
        ))}
        <AxisText x={m.l - 6} y={m.t - 10} anchor="start">
          landings per run
        </AxisText>
        <path d={pathOf(pts)} fill="none" stroke={MARK.limit} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        {pts.map((p, i) => (
          <g key={i} onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover(null)}>
            <circle cx={p.x} cy={p.y} r={12} fill="transparent" />
            <circle cx={p.x} cy={p.y} r={i === best ? 6 : 4} fill={i === best ? MARK.work : MARK.wait} stroke={SURFACE} strokeWidth="2" />
            <AxisText x={p.x} y={height - m.b + 16}>
              {i + 1}
            </AxisText>
          </g>
        ))}
        <Label x={Math.min(bp.x, width - m.r - 70)} y={bp.y - 14} anchor="middle" weight={600} fill={INK}>
          {`best: ${best + 1}, ${fmt(vals[best]!, 2)} per run`}
        </Label>
        <AxisText x={(m.l + width - m.r) / 2} y={height - 6}>
          batch size n
        </AxisText>
      </svg>
      {hover !== null ? (
        <Tip x={pts[hover]!.x} y={pts[hover]!.y} width={width}>
          <div>batch of {hover + 1}</div>
          <div>{fmt(vals[hover]!, 3)} landings per run</div>
        </Tip>
      ) : null}
    </div>
  );
}

function MergeTrain() {
  const [ref, width] = useWidth();
  const [pct, setPct] = useState(29);
  const f = pct / 100;
  const wide = width >= 640;
  const panel = wide ? Math.floor((width - 24) / 2) : width;
  const vals = Array.from({ length: 8 }, (_, i) => expected(i + 1, f));
  const best = vals.indexOf(Math.max(...vals));
  const preset = (on: boolean) => `border px-2.5 py-1 text-[12.5px] ${on ? "border-ink bg-ink text-paper" : "border-rule text-graphite hover:border-graphite hover:text-ink"}`;
  return (
    <div>
      <div className="flex flex-wrap items-end gap-x-6 gap-y-3 border-b border-rule px-4 py-3 md:px-5">
        <label className="grid min-w-[220px] flex-1 gap-1.5">
          <span className="plate text-mute">
            Failure rate f <span className="font-mono normal-case tracking-normal text-ink">{pct}%</span>
          </span>
          <input type="range" min={5} max={50} step={1} value={pct} onChange={(e) => setPct(Number(e.target.value))} className="w-full accent-[#111316]" />
        </label>
        <div role="group" aria-label="Measured failure rates" className="flex flex-wrap gap-2">
          <button type="button" aria-pressed={pct === 29} onClick={() => setPct(29)} className={preset(pct === 29)}>
            29%, all failures
          </button>
          <button type="button" aria-pressed={pct === 20} onClick={() => setPct(20)} className={preset(pct === 20)}>
            20%, hook failures
          </button>
        </div>
      </div>
      <Legend>
        <Key color={MARK.wait} shape="bar" label="Runs started, by size" />
        <Key color={MARK.work} shape="bar" label="Runs landed, by changes landed" />
        <Key color={MARK.work} label="Best batch size" />
      </Legend>
      <div ref={ref} className={`grid gap-6 px-1 pt-1 md:px-2 ${wide ? "grid-cols-2" : "grid-cols-1"}`}>
        <TrainBars width={panel} />
        <BatchCurve width={panel} f={f} />
      </div>
      <p className="px-4 pb-3 text-[13px] leading-relaxed text-graphite md:px-5">
        At f = {pct}%, the best batch is {best + 1}, with {fmt(vals[best]!, 2)} landings per run. A batch of 8 lands {fmt(vals[7]!, 2)}.
      </p>
      <DataTable
        caption="Train runs by size, and expected landings per run"
        head={["Changes", "Runs started", "Runs landed", `Expected per run at ${pct}%`]}
        rows={STARTED.map((s, i) => [i + 1, s, LANDED[i]!, fmt(vals[i]!, 3)])}
      />
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * The registry the post page uses: the Markdown names a chart by id.
 * ---------------------------------------------------------------------------------------------- */

export const CHART_IDS = ["ci-wall", "ci-runner", "admission-sim", "swap-timeline", "merge-train"] as const;

export function BlogChart({ id }: { id: string }) {
  switch (id) {
    case "ci-wall":
      return <CiWall />;
    case "ci-runner":
      return <CiRunner />;
    case "admission-sim":
      return <AdmissionSim />;
    case "swap-timeline":
      return <SwapTimeline />;
    case "merge-train":
      return <MergeTrain />;
    default:
      return null;
  }
}
