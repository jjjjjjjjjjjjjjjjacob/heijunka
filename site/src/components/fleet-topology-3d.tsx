"use client";

// A preview of `heijunka ui`'s 3D Space view (src/ui/dashboard-html.ts, view 2): hex host plinths on a
// ring, a CPU ring and a RAM ring on each, lease orbs, agent nodes, warm-pool slots and open tasks in
// orbit, and arcs for mail, task contracts and the SSH mesh. The hosts and leases are the simulator's
// nominal sample floor, and each ring color is the real admission verdict for a heavy run. The agents,
// mail and tasks are illustrative.

import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { describeCause, evaluate, type FloorHost } from "@/lib/floor";
import { DISPATCHES, SCENARIOS } from "@/lib/floor-scenarios";
import { C, createStage, css, glowTexture, KIND_COLOR, NoWebGL, OrbitRig, pin, runLoop, StageControls, useReducedMotion, type View } from "./three-kit";

type Tip = { title: string; lines: string[] };

const HEAVY = DISPATCHES.find((d) => d.id === "heavy")!.job;
const SAMPLE = SCENARIOS.find((s) => s.id === "nominal")!.hosts;

type Agent = { id: string; harness: string; host: string };
const AGENTS: Agent[] = [
  { id: "orchestrator@app", harness: "Claude Code", host: "laptop" },
  { id: "mobile@app", harness: "Antigravity", host: "laptop" },
  { id: "backend@app", harness: "Codex", host: "workstation" },
  { id: "ops@app", harness: "Pi", host: "workstation" },
  { id: "reviewer@app", harness: "Claude Code", host: "linux-worker" },
  { id: "docs@app", harness: "OpenCode", host: "linux-worker" },
];
type Arc = { from: string; to: string; kind: "mail" | "task" | "mesh"; label: string };
const ARCS: Arc[] = [
  { from: "laptop", to: "workstation", kind: "task", label: "orchestrator@app → backend@app · task: Add retry with backoff to the webhook sender" },
  { from: "workstation", to: "linux-worker", kind: "mail", label: "backend@app → reviewer@app · evidence: test-output, diff" },
  { from: "linux-worker", to: "laptop", kind: "mail", label: "reviewer@app → orchestrator@app · verdict" },
  { from: "workstation", to: "laptop", kind: "mesh", label: "ssh mux" },
  { from: "linux-worker", to: "workstation", kind: "mesh", label: "ssh mux" },
  { from: "laptop", to: "linux-worker", kind: "mesh", label: "ssh mux" },
];
const TASKS: Record<string, { title: string; role: string; status: string }[]> = {
  workstation: [{ title: "Add retry with backoff to the webhook sender", role: "backend@app", status: "open" }],
  "linux-worker": [{ title: "Verify: webhook retry", role: "reviewer@app", status: "open" }],
  laptop: [],
};
const WARM: Record<string, { total: number; used: number }> = { workstation: { total: 6, used: 2 }, "linux-worker": { total: 4, used: 1 }, laptop: { total: 0, used: 0 } };

const R = 3.4;
const TASK_C = 0x8c97e8;
const WARM_C = 0x62c6c0;
const ARC_C = { mail: KIND_COLOR.agent!, task: 0xeef1ec, mesh: 0x4a5a63 };

const loadColor = (lpc: number) => (lpc < 0.75 ? C.go : lpc < 1 ? C.hold : C.stop);

type PresetId = "overview" | "top" | `host:${string}`;

const fmt = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));

function hostTip(h: FloorHost): Tip {
  const e = evaluate(h, HEAVY);
  return {
    title: `${h.name} · ${h.role}`,
    lines: [
      `${h.platform}/${h.arch} · ${h.cores} cores · ${h.memTotal} GB`,
      `load ${(h.reading.load1 / h.cores).toFixed(2)} per core · ${fmt(h.reading.memAvailable)} GB free`,
      e.ok ? `admits heavy · score ${e.score.toFixed(3)}` : `refuses heavy: ${e.causes.map(describeCause)[0]}`,
    ],
  };
}

function build(
  el: HTMLElement,
  refs: {
    labels: React.RefObject<(HTMLDivElement | null)[]>;
    tip: React.RefObject<HTMLDivElement | null>;
    reduced: React.RefObject<boolean>;
    onTip: (t: Tip | null) => void;
    onLost: () => void;
  },
) {
  const stage = createStage(el, { background: 0x111417, fov: 38, fog: [16, 40], onLost: refs.onLost });
  if (!stage) return null;
  const { scene, camera, renderer } = stage;
  const views: Record<string, View> = {
    overview: { yaw: 0.72, pitch: 0.56, dist: 12.5, target: [0, 0.6, 0] },
    top: { yaw: 0, pitch: 1.45, dist: 13.5, target: [0, 0, 0] },
  };
  const rig = new OrbitRig(camera, views.overview!, { minDist: 4, maxDist: 26, minPitch: 0.05, maxPitch: 1.5 });
  const detach = rig.attach(renderer.domElement);
  const glow = glowTexture();

  scene.add(new THREE.HemisphereLight(0xdde2db, 0x050607, 0.75));
  const key = new THREE.DirectionalLight(0xffffff, 1.5);
  key.position.set(5, 9, 6);
  const rim = new THREE.DirectionalLight(0x8fb3d9, 0.8);
  rim.position.set(-6, 5, -8);
  scene.add(key, rim);

  // Stars, as in heijunka ui: a dome that only rotates with the camera's yaw and pitch.
  const starPos = new Float32Array(520 * 3);
  for (let i = 0; i < 520; i++) {
    const u = Math.random();
    const th = Math.random() * Math.PI * 2;
    const r = 60;
    const y = 0.05 + u * 0.9;
    const s = Math.sqrt(1 - y * y);
    starPos.set([Math.cos(th) * s * r, y * r, Math.sin(th) * s * r], i * 3);
  }
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute("position", new THREE.BufferAttribute(starPos, 3));
  const stars = new THREE.Points(starGeo, new THREE.PointsMaterial({ color: 0xc8dcff, size: 1.3, sizeAttenuation: false, transparent: true, opacity: 0.55, fog: false }));
  scene.add(stars);

  const floor = new THREE.Mesh(new THREE.CircleGeometry(30, 64).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x0e1113, roughness: 0.95 }));
  floor.position.y = -0.003;
  const grid = new THREE.GridHelper(40, 40, 0x22343a, 0x1a2328);
  (grid.material as THREE.LineBasicMaterial).transparent = true;
  (grid.material as THREE.LineBasicMaterial).opacity = 0.75;
  scene.add(floor, grid);

  const pickables: THREE.Object3D[] = [];
  const hitGeo = new THREE.SphereGeometry(0.2, 8, 6);
  const hitMat = new THREE.MeshBasicMaterial({ visible: false });
  /** Adds an invisible hit sphere of `radius` world units, so small orbs are easy to hover. */
  function pickable(obj: THREE.Object3D, tip: Tip, radius = 0.22) {
    const hit = new THREE.Mesh(hitGeo, hitMat);
    hit.scale.setScalar(radius / (0.2 * obj.scale.x));
    hit.userData.tip = tip;
    obj.add(hit);
    pickables.push(hit);
  }

  const pos: Record<string, THREE.Vector3> = {};
  SAMPLE.forEach((h, i) => {
    const a = -Math.PI / 2 + (i / SAMPLE.length) * Math.PI * 2;
    pos[h.name] = new THREE.Vector3(Math.cos(a) * R, 0, Math.sin(a) * R);
  });

  type Orbiter = { obj: THREE.Object3D; host: THREE.Vector3; r: number; y: number; a0: number; speed: number; bob: number };
  const orbiters: Orbiter[] = [];
  const orbGeo = new THREE.SphereGeometry(1, 16, 12);
  const agentGeo = new THREE.OctahedronGeometry(1, 0);
  const slotGeo = new THREE.BoxGeometry(1, 1, 1);
  const slotEdges = new THREE.EdgesGeometry(slotGeo);

  function orb(color: number, size: number, geo: THREE.BufferGeometry = orbGeo) {
    const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color, toneMapped: false }));
    m.scale.setScalar(size);
    const g = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow, color, transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }));
    g.scale.setScalar(7);
    m.add(g);
    return m;
  }

  for (const h of SAMPLE) {
    const p = pos[h.name]!;
    const e = evaluate(h, HEAVY);
    const status = e.ok ? C.go : C.stop;
    const g = new THREE.Group();
    g.position.copy(p);

    const halo = new THREE.Mesh(
      new THREE.PlaneGeometry(4.2, 4.2).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ map: glow, color: status, transparent: true, opacity: 0.22, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
    );
    halo.position.y = 0.002;
    const plinth = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 0.98, 0.34, 6), new THREE.MeshStandardMaterial({ color: 0x1d2329, metalness: 0.55, roughness: 0.4 }));
    plinth.position.y = 0.17;
    plinth.rotation.y = Math.PI / 6;
    const rimLine = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.CircleGeometry(0.9, 6).rotateX(-Math.PI / 2)), new THREE.LineBasicMaterial({ color: status, toneMapped: false }));
    rimLine.position.y = 0.345;
    rimLine.rotation.y = Math.PI / 6;
    const inner = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.CircleGeometry(0.5, 6).rotateX(-Math.PI / 2)),
      new THREE.LineBasicMaterial({ color: 0x4a5a63, transparent: true, opacity: 0.7 }),
    );
    inner.position.y = 0.346;
    inner.rotation.y = Math.PI / 6;

    const lpc = h.reading.load1 / h.cores;
    const memUsed = 1 - h.reading.memAvailable / h.memTotal;
    const ringY = 0.46;
    const track = (r: number, tube: number) => {
      const m = new THREE.Mesh(new THREE.TorusGeometry(r, tube, 6, 96), new THREE.MeshBasicMaterial({ color: 0x2a3238, toneMapped: false }));
      m.rotation.x = Math.PI / 2;
      m.position.y = ringY;
      return m;
    };
    const arc = (r: number, tube: number, frac: number, color: number) => {
      const m = new THREE.Mesh(new THREE.TorusGeometry(r, tube, 8, 96, Math.PI * 2 * Math.min(1, Math.max(0.01, frac))), new THREE.MeshBasicMaterial({ color, toneMapped: false }));
      m.rotation.x = -Math.PI / 2;
      m.rotation.z = Math.PI / 2;
      m.position.y = ringY;
      return m;
    };
    const cpu = arc(1.12, 0.032, lpc / 1.5, loadColor(lpc));
    const mem = arc(1.28, 0.02, memUsed, memUsed > 0.9 ? C.stop : KIND_COLOR.agent!);
    g.add(halo, plinth, rimLine, inner, track(1.12, 0.012), track(1.28, 0.008), cpu, mem);

    const hit = new THREE.Mesh(new THREE.CylinderGeometry(1.0, 1.0, 0.7, 6), hitMat);
    hit.position.y = 0.35;
    hit.userData.tip = hostTip(h);
    g.add(hit);
    pickables.push(hit);
    scene.add(g);

    h.leases.forEach((l, i) => {
      const o = orb(KIND_COLOR[l.kind] ?? C.ink, l.gate || l.landing ? 0.1 : 0.075);
      pickable(o, { title: `${l.kind} lease${l.gate ? " · full gate" : ""}`, lines: [`${l.label} · ${l.holder}`, `on ${h.name}`] });
      orbiters.push({ obj: o, host: p, r: 1.55, y: 0.74, a0: (i / Math.max(1, h.leases.length)) * Math.PI * 2, speed: 0.22, bob: i });
      scene.add(o);
    });

    const agents = AGENTS.filter((a) => a.host === h.name);
    agents.forEach((a, i) => {
      const o = orb(KIND_COLOR.agent!, 0.09, agentGeo);
      pickable(o, { title: a.id, lines: [`${a.harness} · on ${h.name}`, "sample agent"] });
      orbiters.push({ obj: o, host: p, r: 1.95, y: 1.15, a0: (i / Math.max(1, agents.length)) * Math.PI * 2 + 0.5, speed: -0.35, bob: i + 3 });
      scene.add(o);
    });

    const warm = WARM[h.name]!;
    for (let i = 0; i < warm.total; i++) {
      const busy = i < warm.used;
      const o: THREE.Object3D = busy
        ? new THREE.Mesh(slotGeo, new THREE.MeshBasicMaterial({ color: WARM_C, toneMapped: false }))
        : new THREE.LineSegments(slotEdges, new THREE.LineBasicMaterial({ color: WARM_C, toneMapped: false }));
      o.scale.setScalar(0.11);
      pickable(o, { title: `warm slot ${i + 1} · ${busy ? "busy" : "free"}`, lines: [`on ${h.name}`, "keeps node_modules; skips the install when the dependency hash matches"] }, 0.16);
      orbiters.push({ obj: o, host: p, r: 1.22, y: 0.18, a0: (i / warm.total) * Math.PI * 2, speed: 0.08, bob: -1 });
      scene.add(o);
    }

    TASKS[h.name]!.forEach((t, i) => {
      const o = orb(TASK_C, 0.085);
      pickable(o, { title: `task · ${t.status}`, lines: [t.title, `${t.role} · on ${h.name}`] });
      orbiters.push({ obj: o, host: p, r: 2.25, y: 1.55, a0: i * 2.1, speed: 0.12, bob: i + 7 });
      scene.add(o);
    });
  }

  // Arcs with particles that run their length.
  type Runner = { curve: THREE.QuadraticBezierCurve3; sprite: THREE.Sprite; phase: number; speed: number };
  const runners: Runner[] = [];
  for (const a of ARCS) {
    const p0 = pos[a.from]!.clone().setY(0.62);
    const p1 = pos[a.to]!.clone().setY(0.62);
    const mid = p0.clone().lerp(p1, 0.5);
    mid.y = a.kind === "mail" ? 2.7 : a.kind === "task" ? 2.25 : 1.3;
    const curve = new THREE.QuadraticBezierCurve3(p0, mid, p1);
    const geo = new THREE.BufferGeometry().setFromPoints(curve.getPoints(64));
    const mat =
      a.kind === "mail"
        ? new THREE.LineBasicMaterial({ color: ARC_C.mail, transparent: true, opacity: 0.6, toneMapped: false })
        : new THREE.LineDashedMaterial({ color: ARC_C[a.kind], dashSize: a.kind === "task" ? 0.16 : 0.08, gapSize: 0.1, transparent: true, opacity: a.kind === "task" ? 0.75 : 0.6, toneMapped: false });
    const line = new THREE.Line(geo, mat);
    if (a.kind !== "mail") line.computeLineDistances();
    scene.add(line);
    const n = a.kind === "mail" ? 3 : a.kind === "task" ? 2 : 1;
    for (let i = 0; i < n; i++) {
      const sprite = new THREE.Sprite(
        new THREE.SpriteMaterial({ map: glow, color: ARC_C[a.kind], transparent: true, opacity: a.kind === "mesh" ? 0.5 : 0.95, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
      );
      sprite.scale.setScalar(a.kind === "mesh" ? 0.32 : 0.42);
      if (a.kind !== "mesh") pickable(sprite, { title: a.kind === "mail" ? "mail" : "task contract", lines: [a.label, "sample"] }, 0.2);
      scene.add(sprite);
      runners.push({ curve, sprite, phase: i / n, speed: a.kind === "mail" ? 0.24 : a.kind === "task" ? 0.17 : 0.09 });
    }
  }

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let hoverTip: Tip | null = null;
  const onMove = (e: PointerEvent) => {
    const box = renderer.domElement.getBoundingClientRect();
    const tip = refs.tip.current;
    if (tip) {
      const x = Math.min(e.clientX - box.left + 14, box.width - 250);
      const y = Math.min(e.clientY - box.top + 14, box.height - 96);
      tip.style.transform = `translate3d(${x.toFixed(0)}px, ${y.toFixed(0)}px, 0)`;
    }
    if (rig.dragging) return;
    ndc.set(((e.clientX - box.left) / box.width) * 2 - 1, -((e.clientY - box.top) / box.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const hit = raycaster.intersectObjects(pickables, false)[0];
    const next = (hit?.object.userData.tip as Tip | undefined) ?? null;
    if (next !== hoverTip) {
      hoverTip = next;
      renderer.domElement.style.cursor = next ? "pointer" : "";
      refs.onTip(next);
    }
  };
  const onLeave = () => {
    hoverTip = null;
    renderer.domElement.style.cursor = "";
    refs.onTip(null);
  };
  renderer.domElement.addEventListener("pointermove", onMove);
  renderer.domElement.addEventListener("pointerleave", onLeave);

  const labelAt = new THREE.Vector3();
  let clock = 0;
  const stop = runLoop(el, (dt, t) => {
    const reduced = refs.reduced.current ?? false;
    rig.fitTo(stage.width / stage.height, 1.5);
    rig.update(dt, reduced);
    if (!reduced) clock += dt;
    for (const o of orbiters) {
      const a = o.a0 + clock * o.speed;
      o.obj.position.set(o.host.x + Math.cos(a) * o.r, o.y + (o.bob >= 0 ? Math.sin(clock * 1.4 + o.bob) * 0.05 : 0), o.host.z + Math.sin(a) * o.r);
      if (o.bob >= 0) o.obj.rotation.y = clock * 0.8;
    }
    for (const r of runners) {
      const u = (r.phase + clock * r.speed) % 1;
      r.sprite.position.copy(r.curve.getPoint(u));
    }
    stars.rotation.y = reduced ? 0 : t * 0.004;
    SAMPLE.forEach((h, i) => pin(refs.labels.current?.[i], labelAt.copy(pos[h.name]!).setY(2.05), stage));
    renderer.render(scene, camera);
  });

  return {
    preset(id: PresetId) {
      rig.spin = 0;
      if (id === "overview" || id === "top") rig.set(views[id]!);
      else {
        const p = pos[id.slice(5)];
        if (p) rig.set({ yaw: Math.atan2(p.x, p.z) + 0.35, pitch: 0.5, dist: 6.2, target: [p.x, 0.7, p.z] });
      }
    },
    orbit(on: boolean) {
      if (on) rig.set(views.overview!);
      rig.spin = on ? 0.22 : 0;
    },
    zoom: (f: number) => rig.zoom(f),
    dispose() {
      stop();
      detach();
      renderer.domElement.removeEventListener("pointermove", onMove);
      renderer.domElement.removeEventListener("pointerleave", onLeave);
      glow.dispose();
      stage.dispose();
    },
  };
}

type Api = NonNullable<ReturnType<typeof build>>;

const PRESETS: { id: PresetId; label: string; short?: string; wide?: true }[] = [
  { id: "overview", label: "Fleet overview", short: "Fleet" },
  { id: "top", label: "Top-down mesh", short: "Top" },
  ...SAMPLE.map((h) => ({ id: `host:${h.name}` as PresetId, label: h.name, wide: true as const })),
];

export function FleetTopology3D({ className = "" }: { className?: string }) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const labels = useRef<(HTMLDivElement | null)[]>([]);
  const tipRef = useRef<HTMLDivElement>(null);
  const reducedRef = useRef(false);
  const api = useRef<Api | null>(null);
  const reduced = useReducedMotion();
  const [failed, setFailed] = useState(false);
  const [tip, setTip] = useState<Tip | null>(null);
  const [preset, setPreset] = useState<PresetId | null>("overview");
  const [orbiting, setOrbiting] = useState(false);

  useEffect(() => {
    reducedRef.current = reduced;
  }, [reduced]);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const built = build(el, { labels, tip: tipRef, reduced: reducedRef, onTip: setTip, onLost: () => setFailed(true) });
    if (!built) {
      setFailed(true);
      return;
    }
    api.current = built;
    return () => {
      built.dispose();
      api.current = null;
    };
  }, []);

  return (
    <figure className={`min-w-0 border border-rule bg-panel text-panel-ink ${className}`}>
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-panel-line px-4 py-2.5">
        <span className="plate text-panel-ink">heijunka ui · 3D Space</span>
        <span className="font-mono text-[11px] text-panel-dim">sample fleet · hover to inspect</span>
      </figcaption>
      <div className="relative h-[380px] overflow-hidden md:h-[400px]">
        <div
          ref={canvasRef}
          role="img"
          aria-label="3D fleet preview: workstation, linux-worker and laptop on a ring, with their leases, sample agents, warm-pool slots and tasks in orbit, and arcs for mail, task contracts and the SSH mesh."
          className="absolute inset-0"
        />
        {failed ? (
          <div className="absolute inset-0">
            <NoWebGL>The 3D preview needs WebGL, and this browser could not start it. heijunka ui has a 2D Graph view too.</NoWebGL>
          </div>
        ) : (
          <>
            <div className="pointer-events-none absolute inset-0" aria-hidden>
              {SAMPLE.map((h, i) => (
                <div
                  key={h.name}
                  ref={(node) => {
                    labels.current[i] = node;
                  }}
                  className="invisible absolute left-0 top-0 will-change-transform"
                >
                  <div className="-translate-x-1/2 -translate-y-full whitespace-nowrap border border-panel-line bg-panel/85 px-2 py-1 text-center backdrop-blur-sm">
                    <div className="font-mono text-[11.5px] font-medium text-panel-ink">{h.name}</div>
                    <div className="font-mono text-[9.5px] text-panel-dim">
                      {(h.reading.load1 / h.cores).toFixed(2)}/core · {fmt(h.reading.memAvailable)}G free
                    </div>
                  </div>
                </div>
              ))}
              <div ref={tipRef} className={`absolute left-0 top-0 z-10 w-[240px] will-change-transform ${tip ? "" : "invisible"}`}>
                {tip ? (
                  <div className="border border-panel-line bg-panel/95 px-3 py-2 font-mono text-[10.5px] leading-[1.6] shadow-[0_8px_30px_rgba(0,0,0,0.45)]">
                    <div className="text-[11.5px] font-medium text-panel-ink">{tip.title}</div>
                    {tip.lines.map((l) => (
                      <div key={l} className="text-panel-dim">
                        {l}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
            <div className="pointer-events-none absolute inset-x-0 top-0 flex justify-end p-2.5">
              <StageControls
                presets={PRESETS}
                active={orbiting ? null : preset}
                onPreset={(id) => {
                  setOrbiting(false);
                  setPreset(id);
                  api.current?.preset(id);
                }}
                onZoom={(f) => api.current?.zoom(f)}
                extra={
                  <button
                    type="button"
                    aria-pressed={orbiting}
                    onClick={() => {
                      const next = !orbiting;
                      setOrbiting(next);
                      if (next) setPreset("overview");
                      api.current?.orbit(next);
                    }}
                    aria-label="Auto-orbit"
                    className={`plate border border-panel-line px-2 py-1.5 backdrop-blur-sm sm:px-2.5 ${orbiting ? "bg-panel-ink text-panel" : "bg-panel/85 text-panel-dim hover:text-panel-ink"}`}
                  >
                    <span className="sm:hidden">Orbit</span>
                    <span className="max-sm:hidden">Auto-orbit</span>
                  </button>
                }
              />
            </div>
            <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-wrap items-end justify-between gap-2 p-2.5 font-mono text-[10px] text-panel-dim" aria-hidden>
              <div className="flex flex-wrap gap-x-3 gap-y-1 border border-panel-line bg-panel/80 px-2.5 py-1.5 backdrop-blur-sm">
                <Swatch color={css(ARC_C.mail)} label="mail" />
                <Swatch color={css(ARC_C.task)} label="task contract" dashed />
                <Swatch color={css(KIND_COLOR.agent!)} label="agent" />
                <Swatch color={css(KIND_COLOR.heavy!)} label="lease" />
                <Swatch color={css(WARM_C)} label="warm slot" />
                <Swatch color={css(TASK_C)} label="task" />
              </div>
              <span className="hidden border border-panel-line bg-panel/80 px-2.5 py-1.5 backdrop-blur-sm sm:inline">Drag to orbit</span>
            </div>
          </>
        )}
      </div>
    </figure>
  );
}

function Swatch({ color, label, dashed = false }: { color: string; label: string; dashed?: boolean }) {
  return (
    <span className="flex items-center gap-1.5">
      {dashed ? <span className="w-3 border-t border-dashed" style={{ borderColor: color }} /> : <span className="size-2 rounded-full" style={{ background: color }} />}
      {label}
    </span>
  );
}
