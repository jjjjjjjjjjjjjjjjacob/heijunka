"use client";

// 3D views of Figures 1 and 2 in "Our CI ran every check twice". Every mark is one real run from
// src/lib/ci-data.ts, the same data the 2D charts and their Data tables read.

import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import {
  CI_CUT,
  CI_END,
  CI_RUNS,
  CI_SUMMARY,
  DATE_TICKS,
  hoursToDate,
  PUSH_MINUTES,
  RUNNER_AFTER,
  RUNNER_BEFORE,
  type Run,
} from "@/lib/ci-data";
import { C, createStage, css, glowTexture, NoWebGL, OrbitRig, pin, roundedRect, runLoop, type Stage, StageControls, useReducedMotion, type View } from "./three-kit";

type Tip = { lines: string[]; tone: "before" | "after" };
/** `wide` labels hide below the sm breakpoint, where the stage is too narrow for them. */
type Label = { key: string; text: string; sub?: string; at: [number, number, number]; tone?: "ink" | "dim" | "before" | "after"; align?: "center" | "left" | "right"; wide?: true };

const BEFORE = 0xa3acb5;
const AFTER = C.go;
const fmt = (v: number, d = 1) => v.toFixed(d);

type BuildArgs = {
  el: HTMLElement;
  labels: React.RefObject<Record<string, HTMLDivElement | null>>;
  tip: React.RefObject<HTMLDivElement | null>;
  reduced: React.RefObject<boolean>;
  onTip: (t: Tip | null) => void;
  onLost: () => void;
};
type ChartApi = { preset: (id: string) => void; zoom: (f: number) => void; dispose: () => void };

/* ------------------------------------------------------------------------------------------------
 * The shell: canvas, pinned labels, tooltip, camera controls, legend, and the no-WebGL fallback.
 * ---------------------------------------------------------------------------------------------- */

const TONE: Record<NonNullable<Label["tone"]>, string> = { ink: "text-panel-ink", dim: "text-panel-dim", before: "text-[#c9d0d6]", after: "text-go" };

function ChartStage({
  build,
  presets,
  labels,
  legend,
  label,
  hint,
  onUnsupported,
}: {
  build: (a: BuildArgs) => ChartApi | null;
  presets: readonly { id: string; label: string }[];
  labels: Label[];
  legend: React.ReactNode;
  label: string;
  hint: string;
  onUnsupported?: () => void;
}) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const labelRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const tipRef = useRef<HTMLDivElement>(null);
  const reducedRef = useRef(false);
  const api = useRef<ChartApi | null>(null);
  const reduced = useReducedMotion();
  const [tip, setTip] = useState<Tip | null>(null);
  const [preset, setPreset] = useState<string | null>(presets[0]!.id);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    reducedRef.current = reduced;
  }, [reduced]);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const built = build({ el, labels: labelRefs, tip: tipRef, reduced: reducedRef, onTip: setTip, onLost: () => setFailed(true) });
    if (!built) {
      setFailed(true);
      onUnsupported?.();
      return;
    }
    api.current = built;
    return () => {
      built.dispose();
      api.current = null;
    };
  }, []);

  return (
    <div className="relative h-[360px] overflow-hidden bg-panel text-panel-ink md:h-[440px]">
      <div ref={canvasRef} role="img" aria-label={label} className="absolute inset-0" />
      {failed ? (
        <div className="absolute inset-0">
          <NoWebGL>This view needs WebGL, and this browser could not start it. Switch to 2D Precision for the same data.</NoWebGL>
        </div>
      ) : (
        <>
          <div className="pointer-events-none absolute inset-0" aria-hidden>
            {labels.map((l) => (
              <div
                key={l.key}
                ref={(node) => {
                  labelRefs.current[l.key] = node;
                }}
                className={`invisible absolute left-0 top-0 will-change-transform ${l.wide ? "max-sm:hidden" : ""}`}
              >
                <div
                  className={`whitespace-nowrap font-mono leading-tight ${l.align === "left" ? "" : l.align === "right" ? "-translate-x-full" : "-translate-x-1/2"} -translate-y-full ${TONE[l.tone ?? "dim"]} ${l.tone && l.tone !== "dim" ? "bg-panel/80 px-1.5 py-0.5" : ""}`}
                >
                  <div className={l.tone === "dim" || !l.tone ? "text-[10px]" : "text-[11px] font-medium [text-shadow:0_1px_6px_#15181b]"}>{l.text}</div>
                  {l.sub ? <div className="text-[9.5px] text-panel-dim [text-shadow:0_1px_6px_#15181b] max-sm:hidden">{l.sub}</div> : null}
                </div>
              </div>
            ))}
            <div ref={tipRef} className={`absolute left-0 top-0 z-10 w-[210px] will-change-transform ${tip ? "" : "invisible"}`}>
              {tip ? (
                <div className="border border-panel-line bg-panel/95 px-3 py-2 font-mono text-[11px] leading-[1.6] shadow-[0_8px_30px_rgba(0,0,0,0.45)]">
                  {tip.lines.map((line, i) => (
                    <div key={i} className={i === 0 ? "text-panel-ink" : i === tip.lines.length - 1 ? (tip.tone === "after" ? "text-go" : "text-[#c9d0d6]") : "text-panel-ink"}>
                      {line}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
          <div className="pointer-events-none absolute inset-x-0 top-0 flex justify-end p-2.5">
            <StageControls
              presets={presets}
              active={preset}
              onPreset={(id) => {
                setPreset(id);
                api.current?.preset(id);
              }}
              onZoom={(f) => {
                setPreset(null);
                api.current?.zoom(f);
              }}
            />
          </div>
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-wrap items-end justify-between gap-2 p-2.5 font-mono text-[10px] text-panel-dim" aria-hidden>
            <div className="flex flex-wrap gap-x-3 gap-y-1 border border-panel-line bg-panel/80 px-2.5 py-1.5 backdrop-blur-sm">{legend}</div>
            <span className="hidden border border-panel-line bg-panel/80 px-2.5 py-1.5 backdrop-blur-sm sm:inline">{hint}</span>
          </div>
        </>
      )}
    </div>
  );
}

function Swatch({ color, label, line = false }: { color: string; label: string; line?: boolean }) {
  return (
    <span className="flex items-center gap-1.5">
      {line ? <span className="h-0 w-3 border-t-2" style={{ borderColor: color }} /> : <span className="size-2 rounded-full" style={{ background: color }} />}
      {label}
    </span>
  );
}

/** Pins every label in `labels` to its world point, each frame. */
function pinLabels(labels: Label[], refs: BuildArgs["labels"], stage: Stage, v: THREE.Vector3) {
  for (const l of labels) pin(refs.current?.[l.key], v.set(l.at[0], l.at[1], l.at[2]), stage);
}

function flatLine(points: [number, number, number][], color: number, opacity = 1) {
  return new THREE.Line(
    new THREE.BufferGeometry().setFromPoints(points.map((p) => new THREE.Vector3(...p))),
    new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity, toneMapped: false }),
  );
}

function shelf(w: number, d: number, color: number, opacity: number) {
  const g = new THREE.Group();
  const plane = new THREE.Mesh(
    new THREE.PlaneGeometry(w, d).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity, side: THREE.DoubleSide, depthWrite: false, toneMapped: false }),
  );
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.PlaneGeometry(w, d).rotateX(-Math.PI / 2)), new THREE.LineBasicMaterial({ color, toneMapped: false }));
  g.add(plane, edges);
  return g;
}

function setTipPosition(tip: HTMLDivElement | null, x: number, y: number, w: number, h: number) {
  if (!tip) return;
  const left = x + 14 + 210 > w ? x - 14 - 210 : x + 14;
  const top = Math.min(Math.max(8, y - 20), h - 90);
  tip.style.transform = `translate3d(${left.toFixed(0)}px, ${top.toFixed(0)}px, 0)`;
}

/* ------------------------------------------------------------------------------------------------
 * Figure 1 in 3D. X is the date, Y is wall minutes on a log scale, Z is the hour of day (UTC).
 * ---------------------------------------------------------------------------------------------- */

const W = 16;
const D = 5.4;
const H = 5;
const xOf = (h: number) => -W / 2 + (h / CI_END) * W;
const LOG0 = Math.log(0.5);
const LOG1 = Math.log(32);
const yOf = (m: number) => (H * (Math.log(Math.max(m, 0.5)) - LOG0)) / (LOG1 - LOG0);
const zOf = (h: number) => -D / 2 + ((((h % 24) + 24) % 24) / 24) * D;
const CUT_X = xOf(CI_CUT);
const DROP = 1 - CI_SUMMARY.wallAfter / CI_SUMMARY.wallBefore;

const WALL_PRESETS = [
  { id: "iso", label: "Isometric", short: "Iso" },
  { id: "cliff", label: "Cliff close-up", short: "Cliff" },
  { id: "side", label: "Side profile", short: "Side" },
  { id: "top", label: "Top" },
] as const;
const WALL_VIEWS: Record<string, View> = {
  iso: { yaw: 0.6, pitch: 0.4, dist: 20.5, target: [0, 1.9, 0] },
  cliff: { yaw: 0.92, pitch: 0.2, dist: 9.6, target: [CUT_X + 0.4, 2.7, 0] },
  side: { yaw: 0, pitch: 0.03, dist: 19, target: [0, 2.5, 0] },
  top: { yaw: 0, pitch: 1.5, dist: 19, target: [0, 0, 0] },
};

const WALL_LABELS: Label[] = [
  { key: "cut", text: "Nov 4 · CI reads the proof", at: [CUT_X, H + 0.55, -D / 2], tone: "ink" },
  {
    key: "medB",
    text: `median ${fmt(CI_SUMMARY.wallBefore)} min`,
    sub: `${CI_SUMMARY.before} runs before`,
    at: [xOf(CI_CUT * 0.8), yOf(CI_SUMMARY.wallBefore) + 0.12, D / 2],
    tone: "before",
  },
  {
    key: "medA",
    text: `median ${fmt(CI_SUMMARY.wallAfter)} min`,
    sub: `${CI_SUMMARY.after} runs after`,
    at: [xOf((CI_CUT + CI_END) / 2), yOf(CI_SUMMARY.wallAfter) + 0.12, D / 2],
    tone: "after",
  },
  {
    key: "drop",
    text: `−${Math.round(DROP * 100)}%`,
    sub: "median wall time",
    at: [CUT_X + 0.25, (yOf(CI_SUMMARY.wallBefore) + yOf(CI_SUMMARY.wallAfter)) / 2 + 0.25, D / 2 + 0.05],
    tone: "ink",
    align: "left",
    wide: true,
  },
  ...[1, 2, 5, 10, 20].map((v) => ({ key: `y${v}`, text: `${v} min`, at: [-W / 2 - 0.15, yOf(v) + 0.12, -D / 2] as [number, number, number], align: "right" as const, wide: true as const })),
  ...DATE_TICKS.map((t) => ({ key: `x${t.h}`, text: t.label, at: [xOf(t.h), 0, D / 2 + 0.75] as [number, number, number] })),
  ...[0, 6, 12, 18].map((hr) => ({ key: `z${hr}`, text: `${String(hr).padStart(2, "0")}:00`, at: [W / 2 + 0.35, 0, zOf(hr) + 0.1] as [number, number, number], align: "left" as const, wide: true as const })),
  { key: "zt", text: "hour of day, UTC", at: [W / 2 - 0.1, 0, -D / 2 - 0.4], align: "right", wide: true },
  { key: "yt", text: "wall minutes, log scale", at: [-W / 2, H + 0.3, -D / 2], align: "left", wide: true },
];

function buildWall(a: BuildArgs): ChartApi | null {
  const stage = createStage(a.el, { background: C.panel, fov: 34, fog: [26, 60], onLost: a.onLost });
  if (!stage) return null;
  const { scene, camera, renderer } = stage;
  const rig = new OrbitRig(camera, WALL_VIEWS.iso!, { minDist: 5, maxDist: 40, minPitch: 0.01, maxPitch: 1.52 });
  const detach = rig.attach(renderer.domElement);
  const glow = glowTexture();

  scene.add(new THREE.HemisphereLight(0xdde2db, 0x07080a, 0.8));

  // Floor, frame, grid lines for dates and hours, and the back wall's minute lines.
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(W + 1.4, D + 1.4).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0x111417 }));
  floor.position.y = -0.004;
  scene.add(floor);
  scene.add(
    flatLine(
      [
        [-W / 2, 0, -D / 2],
        [W / 2, 0, -D / 2],
        [W / 2, 0, D / 2],
        [-W / 2, 0, D / 2],
        [-W / 2, 0, -D / 2],
      ],
      0x3a434b,
    ),
  );
  for (const t of DATE_TICKS)
    scene.add(
      flatLine(
        [
          [xOf(t.h), 0.001, -D / 2],
          [xOf(t.h), 0.001, D / 2 + 0.25],
        ],
        0x2c3237,
      ),
    );
  for (const hr of [6, 12, 18])
    scene.add(
      flatLine(
        [
          [-W / 2, 0.001, zOf(hr)],
          [W / 2 + 0.2, 0.001, zOf(hr)],
        ],
        0x22282d,
      ),
    );
  for (const v of [1, 2, 5, 10, 20])
    scene.add(
      flatLine(
        [
          [-W / 2, yOf(v), -D / 2],
          [W / 2, yOf(v), -D / 2],
        ],
        0x2c3237,
      ),
    );
  scene.add(
    flatLine(
      [
        [-W / 2, 0, -D / 2],
        [-W / 2, H, -D / 2],
      ],
      0x3a434b,
    ),
  );

  // 983 runs: one luminous bar each, instanced, with a glowing cap.
  const n = CI_RUNS.length;
  const bars = new THREE.InstancedMesh(
    new THREE.BoxGeometry(0.05, 1, 0.05).translate(0, 0.5, 0),
    new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.5, depthWrite: false, toneMapped: false }),
    n,
  );
  const colBefore = new THREE.Color(BEFORE);
  const colAfter = new THREE.Color(AFTER);
  const capPos = new Float32Array(n * 3);
  const capCol = new Float32Array(n * 3);
  const target = CI_RUNS.map((r) => ({ x: xOf(r.h), y: yOf(r.m), z: zOf(r.h), after: r.h >= CI_CUT }));
  target.forEach((p, i) => {
    bars.setColorAt(i, p.after ? colAfter : colBefore);
    (p.after ? colAfter : colBefore).toArray(capCol, i * 3);
  });
  const capGeo = new THREE.BufferGeometry();
  capGeo.setAttribute("position", new THREE.BufferAttribute(capPos, 3));
  capGeo.setAttribute("color", new THREE.BufferAttribute(capCol, 3));
  const caps = new THREE.Points(
    capGeo,
    new THREE.PointsMaterial({ size: 0.26, map: glow, vertexColors: true, transparent: true, opacity: 0.9, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }),
  );
  caps.frustumCulled = false;
  bars.frustumCulled = false;
  scene.add(bars, caps);

  const m4 = new THREE.Matrix4();
  const t0 = performance.now() / 1000;
  let grown = false;
  function grow(t: number, reduced: boolean) {
    if (grown) return;
    const age = reduced ? 99 : t - t0;
    let done = true;
    target.forEach((p, i) => {
      const xn = (p.x + W / 2) / W;
      const g = Math.min(1, Math.max(0, age * 1.25 - xn * 0.9));
      if (g < 1) done = false;
      const e = 1 - (1 - g) ** 3;
      const y = Math.max(0.001, p.y * e);
      m4.makeScale(1, y, 1).setPosition(p.x, 0, p.z);
      bars.setMatrixAt(i, m4);
      capPos[i * 3] = p.x;
      capPos[i * 3 + 1] = y;
      capPos[i * 3 + 2] = p.z;
    });
    bars.instanceMatrix.needsUpdate = true;
    capGeo.attributes.position!.needsUpdate = true;
    if (done) {
      grown = true;
      bars.computeBoundingSphere();
      capGeo.computeBoundingSphere();
    }
  }

  // The proof: a glass plane across the timeline at Nov 4.
  const glass = new THREE.Mesh(
    new THREE.PlaneGeometry(D + 0.5, H + 0.5),
    new THREE.MeshBasicMaterial({ color: 0xdde2db, transparent: true, opacity: 0.07, side: THREE.DoubleSide, depthWrite: false, toneMapped: false }),
  );
  glass.rotation.y = Math.PI / 2;
  glass.position.set(CUT_X, (H + 0.5) / 2, 0);
  const glassEdge = new THREE.LineSegments(new THREE.EdgesGeometry(glass.geometry), new THREE.LineBasicMaterial({ color: 0xf3f5f1, transparent: true, opacity: 0.85, toneMapped: false }));
  glassEdge.rotation.copy(glass.rotation);
  glassEdge.position.copy(glass.position);
  const glassGlow = new THREE.Mesh(
    new THREE.PlaneGeometry(D + 2.5, 1.6).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ map: glow, color: 0xdde2db, transparent: true, opacity: 0.18, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
  );
  glassGlow.rotation.y = Math.PI / 2;
  glassGlow.position.set(CUT_X, 0.003, 0);
  scene.add(glass, glassEdge, glassGlow);

  // Median shelves for each period, and the drop between them.
  const shelfB = shelf(CUT_X + W / 2, D, BEFORE, 0.12);
  shelfB.position.set((-W / 2 + CUT_X) / 2, yOf(CI_SUMMARY.wallBefore), 0);
  const shelfA = shelf(W / 2 - CUT_X, D, AFTER, 0.13);
  shelfA.position.set((CUT_X + W / 2) / 2, yOf(CI_SUMMARY.wallAfter), 0);
  const yB = yOf(CI_SUMMARY.wallBefore);
  const yA = yOf(CI_SUMMARY.wallAfter);
  const drop = flatLine(
    [
      [CUT_X, yB, D / 2],
      [CUT_X, yA + 0.12, D / 2],
    ],
    0xf3f5f1,
  );
  const head = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.22, 12), new THREE.MeshBasicMaterial({ color: 0xf3f5f1, toneMapped: false }));
  head.rotation.x = Math.PI;
  head.position.set(CUT_X, yA + 0.11, D / 2);
  scene.add(shelfB, shelfA, drop, head);

  // Hover: the nearest run on screen, within 16 px.
  const marker = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow, color: 0xffffff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }));
  marker.scale.setScalar(0.7);
  marker.visible = false;
  const stem = flatLine(
    [
      [0, 0, 0],
      [0, 1, 0],
    ],
    0xffffff,
    0.8,
  );
  stem.visible = false;
  scene.add(marker, stem);
  const v = new THREE.Vector3();
  let hovered = -1;
  const onMove = (e: PointerEvent) => {
    const box = renderer.domElement.getBoundingClientRect();
    const px = e.clientX - box.left;
    const py = e.clientY - box.top;
    if (rig.dragging) return;
    let best = -1;
    let dist = 16 * 16;
    for (let i = 0; i < n; i++) {
      v.set(capPos[i * 3]!, capPos[i * 3 + 1]!, capPos[i * 3 + 2]!).project(camera);
      if (v.z > 1) continue;
      const dx = (v.x * 0.5 + 0.5) * box.width - px;
      const dy = (-v.y * 0.5 + 0.5) * box.height - py;
      const d = dx * dx + dy * dy;
      if (d < dist) {
        dist = d;
        best = i;
      }
    }
    setTipPosition(a.tip.current, px, py, box.width, box.height);
    if (best === hovered) return;
    hovered = best;
    renderer.domElement.style.cursor = best >= 0 ? "crosshair" : "";
    if (best < 0) {
      marker.visible = stem.visible = false;
      a.onTip(null);
      return;
    }
    const r = CI_RUNS[best]!;
    const p = target[best]!;
    marker.position.set(p.x, p.y, p.z);
    stem.position.set(p.x, 0, p.z);
    stem.scale.set(1, p.y, 1);
    marker.visible = stem.visible = true;
    (marker.material as THREE.SpriteMaterial).color.setHex(p.after ? AFTER : 0xffffff);
    a.onTip({ lines: [`${hoursToDate(r.h, true)} UTC`, `${fmt(r.m, 2)} min wall time`, p.after ? "after the proof" : "before the proof"], tone: p.after ? "after" : "before" });
  };
  const onLeave = () => {
    hovered = -1;
    marker.visible = stem.visible = false;
    renderer.domElement.style.cursor = "";
    a.onTip(null);
  };
  renderer.domElement.addEventListener("pointermove", onMove);
  renderer.domElement.addEventListener("pointerleave", onLeave);

  const lv = new THREE.Vector3();
  const stop = runLoop(a.el, (dt, t) => {
    const reduced = a.reduced.current ?? false;
    rig.fitTo(stage.width / stage.height, 2.1);
    rig.update(dt, reduced);
    grow(t, reduced);
    (glass.material as THREE.MeshBasicMaterial).opacity = reduced ? 0.07 : 0.06 + 0.025 * Math.sin(t * 1.6);
    pinLabels(WALL_LABELS, a.labels, stage, lv);
    renderer.render(scene, camera);
  });

  return {
    preset: (id) => rig.set(WALL_VIEWS[id] ?? WALL_VIEWS.iso!),
    zoom: (f) => rig.zoom(f),
    dispose: () => {
      stop();
      detach();
      renderer.domElement.removeEventListener("pointermove", onMove);
      renderer.domElement.removeEventListener("pointerleave", onLeave);
      glow.dispose();
      stage.dispose();
    },
  };
}

export function CiWall3D({ onUnsupported }: { onUnsupported?: () => void }) {
  return (
    <ChartStage
      build={buildWall}
      presets={WALL_PRESETS}
      labels={WALL_LABELS}
      label={`3D chart of ${CI_SUMMARY.runs} CI runs from October 1 to December 8. Each run is a bar: date along the floor, hour of day in depth, wall minutes up on a log scale. Median ${fmt(CI_SUMMARY.wallBefore)} minutes over ${CI_SUMMARY.before} runs before November 4, ${fmt(CI_SUMMARY.wallAfter)} minutes over ${CI_SUMMARY.after} runs after.`}
      hint="Drag to orbit · hover a run"
      onUnsupported={onUnsupported}
      legend={
        <>
          <Swatch color={css(BEFORE)} label="Before Nov 4" />
          <Swatch color={css(AFTER)} label="From Nov 4" />
          <Swatch color="#dde2db" label="median shelf" line />
        </>
      }
    />
  );
}

/* ------------------------------------------------------------------------------------------------
 * Figure 2 in 3D. Each sampled run is a tower, its height linear in runner minutes, in date order on
 * its period's platform. The bill counts minutes linearly, so the heights do too.
 * ---------------------------------------------------------------------------------------------- */

const S = 0.055;
const CELL = 0.64;
const COLS = 7;
const PLAT_X = { before: -3.1, after: 3.1 };
const RATIO = CI_SUMMARY.runnerBefore / CI_SUMMARY.runnerAfter;
const REF_X = -7.1;
const AXIS_X = REF_X - 2.6;

function layout(runs: Run[], cx: number) {
  const sorted = [...runs].sort((a, b) => a.h - b.h);
  const rows = Math.ceil(sorted.length / COLS);
  return {
    rows,
    cells: sorted.map((r, i) => {
      const col = i % COLS;
      const row = Math.floor(i / COLS);
      return { r, x: cx + (col - (COLS - 1) / 2) * CELL, z: (row - (rows - 1) / 2) * CELL, h: r.m * S };
    }),
  };
}
const LAYOUT_B = layout(RUNNER_BEFORE, PLAT_X.before);
const LAYOUT_A = layout(RUNNER_AFTER, PLAT_X.after);
const PLAT_W = COLS * CELL + 0.5;
const platD = (rows: number) => rows * CELL + 0.5;
const D_B = platD(LAYOUT_B.rows);
const D_A = platD(LAYOUT_A.rows);

const RUNNER_PRESETS = [
  { id: "iso", label: "Isometric", short: "Iso" },
  { id: "compare", label: "Compare" },
  { id: "overhead", label: "Overhead", short: "Top" },
] as const;
const RUNNER_VIEWS: Record<string, View> = {
  iso: { yaw: 0.42, pitch: 0.36, dist: 19.5, target: [-1.1, 2.1, 0] },
  compare: { yaw: 0, pitch: 0.1, dist: 19, target: [-1.3, 2.4, 0] },
  overhead: { yaw: 0, pitch: 1.4, dist: 19, target: [-1.6, 0, 0] },
};

const RUNNER_LABELS: Label[] = [
  { key: "pb", text: "Before Nov 4", sub: `${RUNNER_BEFORE.length} sampled runs`, at: [PLAT_X.before, 0, D_B / 2 + 1.15], tone: "before" },
  { key: "pa", text: "From Nov 4", sub: `${RUNNER_AFTER.length} sampled runs`, at: [PLAT_X.after, 0, D_A / 2 + 1.15], tone: "after" },
  { key: "mb", text: `median ${fmt(CI_SUMMARY.runnerBefore)} min`, at: [PLAT_X.before + PLAT_W / 2 + 0.1, CI_SUMMARY.runnerBefore * S + 0.1, 0], tone: "before", align: "left", wide: true },
  { key: "ma", text: `median ${fmt(CI_SUMMARY.runnerAfter)} min`, at: [PLAT_X.after + PLAT_W / 2 + 0.1, CI_SUMMARY.runnerAfter * S + 0.1, 0], tone: "after", align: "left", wide: true },
  {
    key: "ratio",
    text: `${fmt(RATIO)}× lower median`,
    sub: "runner minutes per run",
    at: [PLAT_X.after, 2.6, 0],
    tone: "ink",
  },
  {
    key: "ref",
    text: `${PUSH_MINUTES.checks} of ${PUSH_MINUTES.total} job-minutes`,
    sub: "one push · checks the hook had passed",
    at: [REF_X, 0, 1.4],
    tone: "ink",
    wide: true,
  },
  ...[10, 25, 50, 75, 100].map((v) => ({ key: `y${v}`, text: `${v}`, at: [AXIS_X, v * S + 0.08, -Math.max(D_A, D_B) / 2] as [number, number, number], align: "right" as const, wide: true as const })),
  { key: "yt", text: "runner minutes", at: [AXIS_X, 100 * S + 0.55, -Math.max(D_A, D_B) / 2], align: "right", wide: true },
];

function buildRunner(a: BuildArgs): ChartApi | null {
  const stage = createStage(a.el, { background: C.panel, fov: 34, fog: [22, 52], onLost: a.onLost });
  if (!stage) return null;
  const { scene, camera, renderer } = stage;
  const rig = new OrbitRig(camera, RUNNER_VIEWS.iso!, { minDist: 5, maxDist: 34, minPitch: 0.01, maxPitch: 1.52 });
  const detach = rig.attach(renderer.domElement);
  const glow = glowTexture();

  scene.add(new THREE.HemisphereLight(0xdde2db, 0x07080a, 0.75));
  const key = new THREE.DirectionalLight(0xffffff, 1.6);
  key.position.set(5, 10, 8);
  const rim = new THREE.DirectionalLight(0x8fb3d9, 0.7);
  rim.position.set(-8, 6, -8);
  scene.add(key, rim);

  const floor = new THREE.Mesh(new THREE.PlaneGeometry(60, 60).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x111417, roughness: 0.95 }));
  floor.position.y = -0.004;
  const grid = new THREE.GridHelper(40, 64, 0x1d2226, 0x1d2226);
  scene.add(floor, grid);

  // Minute lines on a back rail, so heights read against a scale.
  const back = -Math.max(D_A, D_B) / 2;
  for (const v of [10, 25, 50, 75, 100])
    scene.add(
      flatLine(
        [
          [AXIS_X + 0.1, v * S, back],
          [PLAT_X.after + PLAT_W / 2 + 0.15, v * S, back],
        ],
        0x2c3237,
      ),
    );

  const platform = (cx: number, d: number, edge: number) => {
    const geo = new THREE.ExtrudeGeometry(roundedRect(PLAT_W, d, 0.12), { depth: 0.1, bevelEnabled: false, curveSegments: 6 }).rotateX(-Math.PI / 2);
    const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x1d2328, metalness: 0.5, roughness: 0.45 }));
    m.position.set(cx, -0.1, 0);
    const line = new THREE.LineLoop(
      new THREE.BufferGeometry().setFromPoints(roundedRect(PLAT_W, d, 0.12).getPoints(6).map((p) => new THREE.Vector3(p.x, 0, -p.y))),
      new THREE.LineBasicMaterial({ color: edge, transparent: true, opacity: 0.6, toneMapped: false }),
    );
    line.position.set(cx, 0.002, 0);
    scene.add(m, line);
  };
  platform(PLAT_X.before, D_B, BEFORE);
  platform(PLAT_X.after, D_A, AFTER);

  const unit = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
  const tower = (cells: typeof LAYOUT_B.cells, color: number, emissive: number) => {
    const mesh = new THREE.InstancedMesh(unit, new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: color, emissiveIntensity: emissive, roughness: 0.32, metalness: 0.2 }), cells.length);
    const c = new THREE.Color(color);
    cells.forEach((_, i) => mesh.setColorAt(i, c));
    const capsMesh = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshBasicMaterial({ color, toneMapped: false, transparent: true, opacity: 0.95 }),
      cells.length,
    );
    mesh.frustumCulled = capsMesh.frustumCulled = false;
    scene.add(mesh, capsMesh);
    return { mesh, caps: capsMesh, cells, base: c };
  };
  const towers = [tower(LAYOUT_B.cells, BEFORE, 0.22), tower(LAYOUT_A.cells, AFTER, 0.55)];

  const m4 = new THREE.Matrix4();
  const t0 = performance.now() / 1000;
  let grown = false;
  function grow(t: number, reduced: boolean) {
    if (grown) return;
    const age = reduced ? 99 : t - t0;
    let done = true;
    towers.forEach((tw, ti) => {
      tw.cells.forEach((c, i) => {
        const g = Math.min(1, Math.max(0, (age - 0.15 - ti * 0.35 - i * 0.025) * 1.6));
        if (g < 1) done = false;
        const e = 1 - (1 - g) ** 3;
        const h = Math.max(0.002, c.h * e);
        m4.makeScale(0.46, h, 0.46).setPosition(c.x, 0, c.z);
        tw.mesh.setMatrixAt(i, m4);
        m4.makeScale(0.5, 0.025, 0.5).setPosition(c.x, h + 0.012, c.z);
        tw.caps.setMatrixAt(i, m4);
      });
      tw.mesh.instanceMatrix.needsUpdate = true;
      tw.caps.instanceMatrix.needsUpdate = true;
    });
    if (done) {
      grown = true;
      for (const tw of towers) tw.mesh.computeBoundingSphere();
    }
  }

  // Median planes over each platform, and the ratio between them.
  const yB = CI_SUMMARY.runnerBefore * S;
  const yA = CI_SUMMARY.runnerAfter * S;
  const sB = shelf(PLAT_W + 0.3, D_B + 0.3, BEFORE, 0.13);
  sB.position.set(PLAT_X.before, yB, 0);
  const sA = shelf(PLAT_W + 0.3, D_A + 0.3, AFTER, 0.16);
  sA.position.set(PLAT_X.after, yA, 0);
  const bridge = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints(
      new THREE.QuadraticBezierCurve3(new THREE.Vector3(PLAT_X.before + PLAT_W / 2 + 0.15, yB, 0), new THREE.Vector3(0, yB + 0.9, 0), new THREE.Vector3(PLAT_X.after - PLAT_W / 2 - 0.15, yA, 0)).getPoints(40),
    ),
    new THREE.LineDashedMaterial({ color: 0xf3f5f1, dashSize: 0.14, gapSize: 0.08, toneMapped: false }),
  );
  bridge.computeLineDistances();
  scene.add(sB, sA, bridge);

  // One push before the change: 35 job-minutes, 29 of them static checks the hook had already passed.
  const refChecks = new THREE.Mesh(unit, new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: BEFORE, emissiveIntensity: 0.3, roughness: 0.4, transparent: true, opacity: 0.92 }));
  refChecks.scale.set(0.9, PUSH_MINUTES.checks * S, 0.9);
  refChecks.position.set(REF_X, 0, 0);
  const refRest = new THREE.Mesh(unit, new THREE.MeshStandardMaterial({ color: 0x3a434b, roughness: 0.6 }));
  refRest.scale.set(0.9, (PUSH_MINUTES.total - PUSH_MINUTES.checks) * S - 0.03, 0.9);
  refRest.position.set(REF_X, PUSH_MINUTES.checks * S + 0.03, 0);
  const refEdges = new THREE.LineSegments(new THREE.EdgesGeometry(unit), new THREE.LineDashedMaterial({ color: 0xf3f5f1, dashSize: 0.08, gapSize: 0.06, toneMapped: false }));
  refEdges.scale.set(0.96, PUSH_MINUTES.checks * S, 0.96);
  refEdges.position.set(REF_X, 0, 0);
  refEdges.computeLineDistances();
  const refBase = new THREE.Mesh(
    new THREE.PlaneGeometry(1.8, 1.8).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ map: glow, color: BEFORE, transparent: true, opacity: 0.25, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
  );
  refBase.position.set(REF_X, 0.003, 0);
  scene.add(refChecks, refRest, refEdges, refBase);

  // Hover: raycast the towers.
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const white = new THREE.Color(0xffffff);
  let hovered: { t: number; i: number } | null = null;
  const restore = () => {
    if (!hovered) return;
    const tw = towers[hovered.t]!;
    tw.mesh.setColorAt(hovered.i, tw.base);
    tw.mesh.instanceColor!.needsUpdate = true;
  };
  const onMove = (e: PointerEvent) => {
    const box = renderer.domElement.getBoundingClientRect();
    const px = e.clientX - box.left;
    const py = e.clientY - box.top;
    setTipPosition(a.tip.current, px, py, box.width, box.height);
    if (rig.dragging || !grown) return;
    ndc.set((px / box.width) * 2 - 1, -(py / box.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const hit = raycaster.intersectObjects(
      towers.map((tw) => tw.mesh),
      false,
    )[0];
    const t = hit ? towers.findIndex((tw) => tw.mesh === hit.object) : -1;
    const i = hit?.instanceId ?? -1;
    if (hovered && hovered.t === t && hovered.i === i) return;
    restore();
    if (t < 0 || i < 0) {
      hovered = null;
      renderer.domElement.style.cursor = "";
      a.onTip(null);
      return;
    }
    hovered = { t, i };
    const tw = towers[t]!;
    tw.mesh.setColorAt(i, white);
    tw.mesh.instanceColor!.needsUpdate = true;
    renderer.domElement.style.cursor = "crosshair";
    const r = tw.cells[i]!.r;
    a.onTip({ lines: [hoursToDate(r.h), `${fmt(r.m, 2)} runner minutes`, t === 0 ? "before the proof" : "after the proof"], tone: t === 0 ? "before" : "after" });
  };
  const onLeave = () => {
    restore();
    hovered = null;
    renderer.domElement.style.cursor = "";
    a.onTip(null);
  };
  renderer.domElement.addEventListener("pointermove", onMove);
  renderer.domElement.addEventListener("pointerleave", onLeave);

  const lv = new THREE.Vector3();
  const stop = runLoop(a.el, (dt, t) => {
    const reduced = a.reduced.current ?? false;
    rig.fitTo(stage.width / stage.height, 1.9);
    rig.update(dt, reduced);
    grow(t, reduced);
    pinLabels(RUNNER_LABELS, a.labels, stage, lv);
    renderer.render(scene, camera);
  });

  return {
    preset: (id) => rig.set(RUNNER_VIEWS[id] ?? RUNNER_VIEWS.iso!),
    zoom: (f) => rig.zoom(f),
    dispose: () => {
      stop();
      detach();
      renderer.domElement.removeEventListener("pointermove", onMove);
      renderer.domElement.removeEventListener("pointerleave", onLeave);
      glow.dispose();
      stage.dispose();
    },
  };
}

export function CiRunner3D({ onUnsupported }: { onUnsupported?: () => void }) {
  return (
    <ChartStage
      build={buildRunner}
      presets={RUNNER_PRESETS}
      labels={RUNNER_LABELS}
      label={`3D chart of runner minutes for ${CI_SUMMARY.sampled} sampled runs: ${RUNNER_BEFORE.length} towers before November 4 with median ${fmt(CI_SUMMARY.runnerBefore)} minutes, ${RUNNER_AFTER.length} towers after with median ${fmt(CI_SUMMARY.runnerAfter)} minutes. A reference tower shows one push before the change: ${PUSH_MINUTES.total} job-minutes, ${PUSH_MINUTES.checks} of them static checks.`}
      hint="Drag to orbit · hover a tower"
      onUnsupported={onUnsupported}
      legend={
        <>
          <Swatch color={css(BEFORE)} label={`Before Nov 4 · ${RUNNER_BEFORE.length}`} />
          <Swatch color={css(AFTER)} label={`From Nov 4 · ${RUNNER_AFTER.length}`} />
          <Swatch color="#dde2db" label="median plane" line />
        </>
      }
    />
  );
}
