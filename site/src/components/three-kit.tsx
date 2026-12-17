"use client";

// Shared pieces for the site's vanilla three.js stages: one renderer per stage, a damped orbit rig that
// never takes the page's wheel or vertical swipe, a visibility-gated frame loop, HTML labels pinned to
// world points, and full disposal so a remount (React strict mode, route change) leaves no GPU state.

import { useEffect, useState } from "react";
import * as THREE from "three";

/** Site tokens as hex numbers (globals.css). Andon colors mean admission state and nothing else. */
export const C = {
  panel: 0x15181b,
  panel2: 0x1b1f23,
  line: 0x2c3237,
  ink: 0xdde2db,
  dim: 0x8a929a,
  go: 0x34c27a,
  hold: 0xf2b51d,
  stop: 0xf0503f,
} as const;

/** Lease kinds use cool neutrals, so they never read as an admission lamp. */
export const KIND_COLOR: Record<string, number> = {
  heavy: 0xeef1ec,
  check: 0x8fb3d9,
  sim: 0x62c6c0,
  agent: 0xa99ee0,
  dev: 0xb8c0c7,
};

export const css = (hex: number) => `#${hex.toString(16).padStart(6, "0")}`;

export function useReducedMotion() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const on = () => setReduced(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return reduced;
}

export type Stage = {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  width: number;
  height: number;
  dispose: () => void;
};

/** A renderer, scene and camera that fill `host`. Returns null when WebGL cannot start. */
export function createStage(host: HTMLElement, opts: { background: number; fov?: number; fog?: [number, number]; onLost?: () => void }): Stage | null {
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "high-performance" });
  } catch {
    return null;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(opts.background, 1);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  const canvas = renderer.domElement;
  // pan-y: a vertical swipe still scrolls the page; a horizontal drag orbits.
  canvas.style.cssText = "display:block;width:100%;height:100%;touch-action:pan-y;outline:none;";
  canvas.setAttribute("aria-hidden", "true");
  host.appendChild(canvas);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(opts.background);
  if (opts.fog) scene.fog = new THREE.Fog(opts.background, opts.fog[0], opts.fog[1]);
  const camera = new THREE.PerspectiveCamera(opts.fov ?? 36, 1, 0.1, 220);

  const stage: Stage = { renderer, scene, camera, width: 1, height: 1, dispose };
  const resize = () => {
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (!w || !h) return;
    stage.width = w;
    stage.height = h;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(host);
  resize();
  const lost = (e: Event) => {
    e.preventDefault();
    opts.onLost?.();
  };
  canvas.addEventListener("webglcontextlost", lost);

  function dispose() {
    ro.disconnect();
    canvas.removeEventListener("webglcontextlost", lost);
    disposeTree(scene);
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.remove();
  }
  return stage;
}

/** Free every geometry, material and texture under `root`. */
export function disposeTree(root: THREE.Object3D) {
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    mesh.geometry?.dispose();
    const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const m of mats) {
      for (const v of Object.values(m)) if (v instanceof THREE.Texture) v.dispose();
      m.dispose();
    }
  });
}

/**
 * Runs `frame` on each animation frame while `el` is on screen and the tab is visible.
 * dt is in seconds, capped so a resumed tab does not jump.
 */
export function runLoop(el: HTMLElement, frame: (dt: number, t: number) => void) {
  let raf = 0;
  let running = false;
  let visible = true;
  let last = performance.now();
  const tick = (now: number) => {
    raf = requestAnimationFrame(tick);
    const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
    last = now;
    frame(dt, now / 1000);
  };
  const sync = () => {
    const want = visible && !document.hidden;
    if (want && !running) {
      running = true;
      last = performance.now();
      raf = requestAnimationFrame(tick);
    } else if (!want && running) {
      running = false;
      cancelAnimationFrame(raf);
    }
  };
  const io = new IntersectionObserver(
    (entries) => {
      visible = entries.some((e) => e.isIntersecting);
      sync();
    },
    { rootMargin: "160px" },
  );
  io.observe(el);
  document.addEventListener("visibilitychange", sync);
  sync();
  return () => {
    cancelAnimationFrame(raf);
    running = false;
    io.disconnect();
    document.removeEventListener("visibilitychange", sync);
  };
}

export type View = { yaw: number; pitch: number; dist: number; target: [number, number, number] };

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * A damped orbit camera. Drag orbits; the wheel is left to the page, so zoom comes from buttons.
 * On touch only a horizontal drag orbits, because the canvas keeps `touch-action: pan-y`.
 */
export class OrbitRig {
  cur: { yaw: number; pitch: number; dist: number; tx: number; ty: number; tz: number };
  goal: { yaw: number; pitch: number; dist: number; tx: number; ty: number; tz: number };
  /** Distance multiplier for narrow stages, so a portrait phone still frames the scene. */
  fit = 1;
  spin = 0;
  dragging = false;
  /** True when the last press moved far enough to count as a drag, not a click. */
  moved = false;
  private lastX = 0;
  private lastY = 0;
  private downX = 0;
  private downY = 0;

  constructor(
    private camera: THREE.PerspectiveCamera,
    view: View,
    private limits = { minDist: 4, maxDist: 40, minPitch: 0.02, maxPitch: 1.52 },
  ) {
    const v = { yaw: view.yaw, pitch: view.pitch, dist: view.dist, tx: view.target[0], ty: view.target[1], tz: view.target[2] };
    this.cur = { ...v };
    this.goal = { ...v };
    this.apply();
  }

  set(view: Partial<View>, instant = false) {
    const g = this.goal;
    if (view.yaw !== undefined) {
      // Turn the short way round.
      const d = ((((view.yaw - this.cur.yaw) % (Math.PI * 2)) + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
      g.yaw = this.cur.yaw + d;
    }
    if (view.pitch !== undefined) g.pitch = clamp(view.pitch, this.limits.minPitch, this.limits.maxPitch);
    if (view.dist !== undefined) g.dist = clamp(view.dist, this.limits.minDist, this.limits.maxDist);
    if (view.target) [g.tx, g.ty, g.tz] = view.target;
    if (instant) {
      this.cur = { ...g };
      this.apply();
    }
  }

  zoom(factor: number) {
    this.goal.dist = clamp(this.goal.dist * factor, this.limits.minDist, this.limits.maxDist);
  }

  update(dt: number, reduced: boolean) {
    if (this.spin && !this.dragging && !reduced) this.goal.yaw += this.spin * dt;
    const k = reduced ? 1 : 1 - Math.exp(-dt * 6);
    const c = this.cur;
    const g = this.goal;
    c.yaw += (g.yaw - c.yaw) * k;
    c.pitch += (g.pitch - c.pitch) * k;
    c.dist += (g.dist - c.dist) * k;
    c.tx += (g.tx - c.tx) * k;
    c.ty += (g.ty - c.ty) * k;
    c.tz += (g.tz - c.tz) * k;
    this.apply();
  }

  private apply() {
    const c = this.cur;
    const d = c.dist * this.fit;
    const cp = Math.cos(c.pitch);
    this.camera.position.set(c.tx + d * cp * Math.sin(c.yaw), c.ty + d * Math.sin(c.pitch), c.tz + d * cp * Math.cos(c.yaw));
    this.camera.lookAt(c.tx, c.ty, c.tz);
  }

  /** Narrow stages pull the camera back so the scene's width still fits. */
  fitTo(aspect: number, wide = 1.6) {
    this.fit = aspect >= wide ? 1 : clamp(wide / aspect, 1, 2.1) ** 0.72;
  }

  attach(el: HTMLElement) {
    const down = (e: PointerEvent) => {
      if (e.button !== 0) return;
      this.dragging = true;
      this.moved = false;
      this.lastX = this.downX = e.clientX;
      this.lastY = this.downY = e.clientY;
    };
    const move = (e: PointerEvent) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.lastX;
      const dy = e.clientY - this.lastY;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      if (Math.abs(e.clientX - this.downX) + Math.abs(e.clientY - this.downY) > 4) this.moved = true;
      this.goal.yaw -= dx * 0.0065;
      if (e.pointerType !== "touch") this.goal.pitch = clamp(this.goal.pitch + dy * 0.005, this.limits.minPitch, this.limits.maxPitch);
      this.cur.yaw += (this.goal.yaw - this.cur.yaw) * 0.5;
    };
    const up = () => {
      this.dragging = false;
    };
    el.addEventListener("pointerdown", down);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    return () => {
      el.removeEventListener("pointerdown", down);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
  }
}

const _v = new THREE.Vector3();

/** Pins an absolutely positioned element to a world point. Hides it behind the camera. */
export function pin(el: HTMLElement | null | undefined, p: THREE.Vector3, stage: Stage) {
  if (!el) return false;
  _v.copy(p).project(stage.camera);
  if (_v.z > 1 || _v.z < -1) {
    el.style.visibility = "hidden";
    return false;
  }
  const x = (_v.x * 0.5 + 0.5) * stage.width;
  const y = (-_v.y * 0.5 + 0.5) * stage.height;
  el.style.visibility = "visible";
  el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
  return true;
}

/** Screen position of a world point, in CSS pixels. */
export function toScreen(p: THREE.Vector3, stage: Stage) {
  _v.copy(p).project(stage.camera);
  return { x: (_v.x * 0.5 + 0.5) * stage.width, y: (-_v.y * 0.5 + 0.5) * stage.height, behind: _v.z > 1 };
}

/** A soft round glow, white, for additive sprites and floor halos. Tint it with the material color. */
export function glowTexture(size = 128) {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d")!;
  const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, "rgba(255,255,255,1)");
  grad.addColorStop(0.22, "rgba(255,255,255,0.55)");
  grad.addColorStop(0.55, "rgba(255,255,255,0.14)");
  grad.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** The site's hatch (measured load) as a tiling texture. */
export function hatchTexture() {
  const s = 64;
  const c = document.createElement("canvas");
  c.width = c.height = s;
  const g = c.getContext("2d")!;
  g.fillStyle = "#3a4148";
  g.fillRect(0, 0, s, s);
  g.strokeStyle = "#a9b1b8";
  g.lineWidth = 3;
  for (let i = -s; i <= s * 2; i += 12) {
    g.beginPath();
    g.moveTo(i, s);
    g.lineTo(i + s, 0);
    g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

/** A rounded rectangle in the XY plane, centered. */
export function roundedRect(w: number, h: number, r: number) {
  const s = new THREE.Shape();
  const x = -w / 2;
  const y = -h / 2;
  s.moveTo(x + r, y);
  s.lineTo(x + w - r, y);
  s.quadraticCurveTo(x + w, y, x + w, y + r);
  s.lineTo(x + w, y + h - r);
  s.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  s.lineTo(x + r, y + h);
  s.quadraticCurveTo(x, y + h, x, y + h - r);
  s.lineTo(x, y + r);
  s.quadraticCurveTo(x, y, x + r, y);
  return s;
}

const BTN = "plate px-2 py-1.5 transition-colors focus-visible:outline-offset-[-2px] sm:px-2.5";

/** Camera presets and zoom buttons, laid over a stage. */
export function StageControls<P extends string>({
  presets,
  active,
  onPreset,
  onZoom,
  extra,
}: {
  /** `short` replaces `label` below the sm breakpoint, and `wide` presets hide there, so the bar fits on one row. */
  presets: readonly { id: P; label: string; short?: string; wide?: true }[];
  active: P | null;
  onPreset: (id: P) => void;
  onZoom: (factor: number) => void;
  extra?: React.ReactNode;
}) {
  return (
    <div className="pointer-events-auto flex flex-wrap items-center justify-end gap-1.5">
      <div role="group" aria-label="Camera presets" className="flex flex-wrap border border-panel-line bg-panel/85 backdrop-blur-sm">
        {presets.map((p) => (
          <button
            key={p.id}
            type="button"
            aria-pressed={active === p.id}
            aria-label={p.label}
            onClick={() => onPreset(p.id)}
            className={`${BTN} ${active === p.id ? "bg-panel-ink text-panel" : "text-panel-dim hover:text-panel-ink"} ${p.wide ? "max-sm:hidden" : ""}`}
          >
            {p.short ? (
              <>
                <span className="sm:hidden">{p.short}</span>
                <span className="max-sm:hidden">{p.label}</span>
              </>
            ) : (
              p.label
            )}
          </button>
        ))}
      </div>
      {extra}
      <div role="group" aria-label="Zoom" className="flex border border-panel-line bg-panel/85 font-mono text-[13px] backdrop-blur-sm">
        <button type="button" aria-label="Zoom in" onClick={() => onZoom(0.84)} className="w-8 py-1 text-panel-dim hover:text-panel-ink">
          +
        </button>
        <button type="button" aria-label="Zoom out" onClick={() => onZoom(1.19)} className="w-8 border-l border-panel-line py-1 text-panel-dim hover:text-panel-ink">
          −
        </button>
      </div>
    </div>
  );
}

/** The message a stage shows when WebGL cannot start. */
export function NoWebGL({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid h-full place-items-center px-6 text-center">
      <p className="max-w-[46ch] font-mono text-[11.5px] leading-relaxed text-panel-dim">{children}</p>
    </div>
  );
}

/** Same size as a stage, shown while its code loads. */
export function StagePlaceholder({ className = "", label = "Loading 3D view" }: { className?: string; label?: string }) {
  return (
    <div className={`relative grid place-items-center overflow-hidden bg-panel ${className}`}>
      <div
        aria-hidden
        className="absolute inset-0 opacity-40"
        style={{
          backgroundImage: "linear-gradient(var(--color-panel-line) 1px, transparent 1px), linear-gradient(90deg, var(--color-panel-line) 1px, transparent 1px)",
          backgroundSize: "32px 32px",
          maskImage: "radial-gradient(ellipse at center, black 30%, transparent 75%)",
        }}
      />
      <span className="plate relative text-panel-dim">{label}</span>
    </div>
  );
}
