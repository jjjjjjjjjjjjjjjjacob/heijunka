"use client";

// The landing page's 3D compute floor. It draws FloorSim's live state: each host is a plinth with a CPU
// column and a RAM prism on the same scales as the 2D lanes (hatched = measured, solid = leases still
// starting, frame = the limit, outline = this dispatch), a stack of lease blocks, and an Andon ring that
// shows the admission verdict. Dispatches fly from the agent hub; an exit 75 ripples across every host
// that refused.

import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { DEFAULT_COSTS, type Lease, type LeaseKind, type Terms } from "@/lib/floor";
import {
  C,
  createStage,
  css,
  glowTexture,
  hatchTexture,
  KIND_COLOR,
  NoWebGL,
  OrbitRig,
  pin,
  roundedRect,
  runLoop,
  StageControls,
  toScreen,
  useReducedMotion,
  type View,
} from "./three-kit";

export type StationVerdict = "runs" | "admits" | "refuses" | "swamped" | "idle";

export type Station = {
  name: string;
  role: string;
  platform: string;
  arch: string;
  cores: number;
  memTotal: number;
  verdict: StationVerdict;
  terms: Terms;
  leases: Lease[];
  /** Refusal causes, in the CLI's words. */
  causes: string[];
  score: number | null;
  /** Paging past the limit now. */
  paging: boolean;
  /** Draw the outline of the next dispatch. */
  ghost: boolean;
  /** Runs this host took in the "without heijunka" comparison. */
  runs?: number;
};

export type FloorPulse = { to: string | null; refused: string[]; chaos: boolean };
export type FloorMode = "leveled" | "chaos";

type PresetId = "iso" | "overhead" | "side";
const PRESETS: { id: PresetId; label: string; short?: string }[] = [
  { id: "iso", label: "Isometric", short: "Iso" },
  { id: "overhead", label: "Overhead" },
  { id: "side", label: "Side" },
];
const VIEWS: Record<PresetId, View> = {
  iso: { yaw: 0.4, pitch: 0.4, dist: 20, target: [0.4, 0.95, -1.9] },
  overhead: { yaw: 0, pitch: 1.18, dist: 23, target: [0, 0.6, -2] },
  side: { yaw: 0, pitch: 0.1, dist: 16, target: [0, 1.75, -1] },
};
/** On a narrow stage the diagonal iso view stacks the host labels, so face the row instead. */
const ISO_NARROW: View = { yaw: 0.12, pitch: 0.5, dist: 17, target: [0, 0.9, -1.6] };
const viewFor = (id: PresetId, aspect: number) => (id === "iso" && aspect < 1.25 ? ISO_NARROW : VIEWS[id]);

export const VERDICT_WORD: Record<StationVerdict, string> = { runs: "Runs here", admits: "Admits", refuses: "Refuses", swamped: "Swamped", idle: "Idle" };
const VERDICT_TEXT: Record<StationVerdict, string> = {
  runs: "text-go",
  admits: "text-hold",
  refuses: "text-stop",
  swamped: "text-stop",
  idle: "text-panel-dim",
};
const RING: Record<StationVerdict, number> = { runs: C.go, admits: C.hold, refuses: C.stop, swamped: C.stop, idle: 0x3a4249 };
const HALO: Record<StationVerdict, number> = { runs: 0.6, admits: 0.2, refuses: 0.32, swamped: 0.7, idle: 0 };

const SPACING = 4.5;
const HUB = new THREE.Vector3(0, 4.1, -5.8);
const COL_H = 2.3;
const PLINTH = { w: 3.15, d: 2.25, h: 0.26 };
const TOP = PLINTH.h + 0.015;
const CPU_X = -0.86;
const MEM_X = 0.02;
const STACK_X = 0.92;
const FLIGHT = 0.95;
const SEGS = 40;

const blockH = (kind: LeaseKind) => 0.1 + DEFAULT_COSTS[kind].cores * 0.062;

/* ------------------------------------------------------------------------------------------------
 * A gauge column: glass shell, limit frame, hatched measured fill, one solid segment per starting
 * lease, the reserved marker, this dispatch as an outline, and red heat for anything past the limit.
 * ---------------------------------------------------------------------------------------------- */

type ColumnTarget = {
  measured: number;
  segs: { y0: number; h: number; kind: LeaseKind }[];
  reserved: number;
  ghostBase: number;
  ghostSize: number;
  ghost: boolean;
  limit: number;
  top: number;
};

class Column {
  group = new THREE.Group();
  private unit: THREE.BufferGeometry;
  private measured: THREE.Mesh;
  private hatch: THREE.Texture;
  private segs: { mesh: THREE.Mesh; mat: THREE.MeshStandardMaterial; y0: number; h: number; ty0: number; th: number; kind: LeaseKind }[] = [];
  private reserved: THREE.LineSegments;
  private ghostFill: THREE.Mesh;
  private ghostEdges: THREE.LineSegments;
  private heat: THREE.Mesh;
  private heatMat: THREE.MeshBasicMaterial;
  private limitFrame: THREE.LineSegments;
  private over: THREE.Mesh;
  private cur = { measured: 0, reserved: 0, gBase: 0, gSize: 0, top: 0 };
  tgt: ColumnTarget = { measured: 0, segs: [], reserved: 0, ghostBase: 0, ghostSize: 0, ghost: false, limit: COL_H, top: 0 };
  private red = new THREE.Color(C.stop);
  private tmp = new THREE.Color();

  constructor(
    shape: "box" | "hex",
    private w: number,
    hatch: THREE.Texture,
  ) {
    this.unit = shape === "box" ? new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0) : new THREE.CylinderGeometry(0.5, 0.5, 1, 6).translate(0, 0.5, 0);
    const edges = new THREE.EdgesGeometry(this.unit);
    const flat = new THREE.EdgesGeometry(shape === "box" ? new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2) : new THREE.CircleGeometry(0.5, 6).rotateX(-Math.PI / 2));

    const glass = new THREE.Mesh(
      this.unit,
      new THREE.MeshStandardMaterial({ color: 0xa8b4bf, transparent: true, opacity: 0.075, roughness: 0.12, metalness: 0.2, depthWrite: false }),
    );
    glass.scale.set(w, COL_H, w);
    glass.renderOrder = 2;
    const glassEdges = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color: 0x4d5862, transparent: true, opacity: 0.85 }));
    glassEdges.scale.copy(glass.scale);

    this.hatch = hatch.clone();
    this.hatch.needsUpdate = true;
    this.measured = new THREE.Mesh(this.unit, new THREE.MeshStandardMaterial({ map: this.hatch, roughness: 0.75, metalness: 0.05, emissive: 0x15191d }));
    this.measured.scale.set(w * 0.8, 0.001, w * 0.8);

    for (let i = 0; i < 10; i++) {
      const mat = new THREE.MeshStandardMaterial({ color: C.ink, emissive: C.ink, emissiveIntensity: 0.5, roughness: 0.35, metalness: 0.1 });
      const mesh = new THREE.Mesh(this.unit, mat);
      mesh.visible = false;
      this.segs.push({ mesh, mat, y0: 0, h: 0, ty0: 0, th: 0, kind: "heavy" });
      this.group.add(mesh);
    }

    this.reserved = new THREE.LineSegments(flat, new THREE.LineBasicMaterial({ color: C.ink, transparent: true, opacity: 0.5 }));
    this.reserved.scale.set(w * 1.06, 1, w * 1.06);

    this.ghostFill = new THREE.Mesh(this.unit, new THREE.MeshBasicMaterial({ color: C.go, transparent: true, opacity: 0.14, depthWrite: false, toneMapped: false }));
    this.ghostEdges = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color: C.go, transparent: true, opacity: 0.95, toneMapped: false }));

    this.heatMat = new THREE.MeshBasicMaterial({ color: C.stop, transparent: true, opacity: 0.32, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false });
    this.heat = new THREE.Mesh(this.unit, this.heatMat);

    this.limitFrame = new THREE.LineSegments(flat, new THREE.LineBasicMaterial({ color: 0xf3f5f1, toneMapped: false }));
    this.limitFrame.scale.set(w * 1.18, 1, w * 1.18);
    this.over = new THREE.Mesh(this.unit, new THREE.MeshBasicMaterial({ color: C.stop, transparent: true, opacity: 0.07, depthWrite: false, toneMapped: false }));

    this.group.add(glass, glassEdges, this.measured, this.reserved, this.ghostFill, this.ghostEdges, this.heat, this.limitFrame, this.over);
  }

  set(t: ColumnTarget, instant: boolean) {
    this.tgt = t;
    this.segs.forEach((s, i) => {
      const seg = t.segs[i];
      if (seg) {
        if (!s.mesh.visible || instant) {
          s.y0 = seg.y0;
          s.h = instant ? seg.h : 0;
        }
        s.ty0 = seg.y0;
        s.th = seg.h;
        s.kind = seg.kind;
        s.mesh.visible = true;
      } else {
        s.th = 0;
      }
    });
    if (instant) {
      this.cur = { measured: t.measured, reserved: t.reserved, gBase: t.ghostBase, gSize: t.ghostSize, top: t.top };
    }
  }

  frame(k: number, time: number, ghostColor: THREE.Color, reduced: boolean) {
    const c = this.cur;
    const t = this.tgt;
    c.measured += (t.measured - c.measured) * k;
    c.reserved += (t.reserved - c.reserved) * k;
    c.gBase += (t.ghostBase - c.gBase) * k;
    c.gSize += (t.ghostSize - c.gSize) * k;
    c.top += (t.top - c.top) * k;

    this.measured.scale.y = Math.max(0.001, c.measured);
    this.measured.visible = c.measured > 0.004;
    this.hatch.repeat.set(1, Math.max(0.3, c.measured * 2.4));

    for (const s of this.segs) {
      if (!s.mesh.visible) continue;
      s.y0 += (s.ty0 - s.y0) * k;
      s.h += (s.th - s.h) * k;
      if (s.th === 0 && s.h < 0.004) {
        s.mesh.visible = false;
        continue;
      }
      s.mesh.position.y = s.y0 + 0.012;
      s.mesh.scale.set(this.w * 0.8, Math.max(0.001, s.h - 0.024), this.w * 0.8);
      const past = s.y0 + s.h > t.limit + 0.001;
      this.tmp.setHex(KIND_COLOR[s.kind] ?? C.ink);
      if (past) this.tmp.lerp(this.red, 0.85);
      s.mat.color.copy(this.tmp);
      s.mat.emissive.copy(this.tmp);
      s.mat.emissiveIntensity = past ? 0.95 + (reduced ? 0 : 0.35 * Math.sin(time * 7)) : 0.5;
    }

    this.reserved.position.y = c.reserved;
    this.reserved.visible = c.reserved > 0.01;

    this.ghostFill.visible = this.ghostEdges.visible = t.ghost && c.gSize > 0.01;
    this.ghostFill.position.y = this.ghostEdges.position.y = c.gBase;
    this.ghostFill.scale.set(this.w * 0.94, Math.max(0.001, c.gSize), this.w * 0.94);
    this.ghostEdges.scale.copy(this.ghostFill.scale);
    (this.ghostFill.material as THREE.MeshBasicMaterial).color.copy(ghostColor);
    const gm = this.ghostEdges.material as THREE.LineBasicMaterial;
    gm.color.copy(ghostColor);
    gm.opacity = reduced ? 0.9 : 0.6 + 0.35 * Math.sin(time * 3.4);

    const overLimit = c.top - t.limit;
    this.heat.visible = overLimit > 0.01;
    this.heat.position.y = t.limit;
    this.heat.scale.set(this.w * 0.86, Math.max(0.001, overLimit), this.w * 0.86);
    this.heatMat.opacity = reduced ? 0.34 : 0.26 + 0.14 * Math.sin(time * 6.5);

    this.limitFrame.position.y = t.limit;
    this.over.position.y = t.limit;
    this.over.scale.set(this.w * 0.99, Math.max(0.001, COL_H - t.limit), this.w * 0.99);
  }
}

/* ------------------------------------------------------------------------------------------------
 * A station: plinth, Andon ring and halo, the two columns, the lease stack, swap rings and a ripple.
 * ---------------------------------------------------------------------------------------------- */

type Block = { mesh: THREE.Mesh; mat: THREE.MeshStandardMaterial; edges: THREE.LineSegments; y: number; ty: number; h: number; lease: Lease | null };

class StationView {
  group = new THREE.Group();
  name: string;
  hit: THREE.Mesh;
  cpu: Column;
  mem: Column;
  blocks: Block[] = [];
  data: Station | null = null;
  queue: { at: number; s: Station }[] = [];
  appear = new Map<string, number>();
  ringColor = new THREE.Color(0x3a4249);
  private ringMat: THREE.MeshBasicMaterial;
  private haloMat: THREE.MeshBasicMaterial;
  private swap: { mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial }[] = [];
  private ripple: { mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial };
  private select: THREE.Line;
  rippleAt = -10;
  flashAt = -10;
  selected = false;
  private target = new THREE.Color();
  private ghostColor = new THREE.Color();

  constructor(name: string, x: number, shared: { unitBox: THREE.BufferGeometry; edgeBox: THREE.EdgesGeometry; glow: THREE.Texture; hatch: THREE.Texture }) {
    this.name = name;
    this.group.position.set(x, 0, 0);

    const plinthGeo = new THREE.ExtrudeGeometry(roundedRect(PLINTH.w, PLINTH.d, 0.2), {
      depth: PLINTH.h - 0.04,
      bevelEnabled: true,
      bevelThickness: 0.02,
      bevelSize: 0.02,
      bevelSegments: 2,
      curveSegments: 6,
    });
    plinthGeo.rotateX(-Math.PI / 2);
    plinthGeo.translate(0, 0.02, 0);
    const plinth = new THREE.Mesh(plinthGeo, new THREE.MeshStandardMaterial({ color: 0x23292e, metalness: 0.6, roughness: 0.38 }));
    const deck = new THREE.Mesh(
      new THREE.ShapeGeometry(roundedRect(PLINTH.w - 0.22, PLINTH.d - 0.22, 0.14)).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: 0x15181b, metalness: 0.2, roughness: 0.8 }),
    );
    deck.position.y = TOP;
    const deckEdge = new THREE.LineLoop(
      new THREE.BufferGeometry().setFromPoints(roundedRect(PLINTH.w - 0.22, PLINTH.d - 0.22, 0.14).getPoints(10).map((p) => new THREE.Vector3(p.x, 0, -p.y))),
      new THREE.LineBasicMaterial({ color: 0x3a434b }),
    );
    deckEdge.position.y = TOP + 0.002;

    const ringShape = roundedRect(PLINTH.w + 0.5, PLINTH.d + 0.5, 0.42);
    ringShape.holes.push(roundedRect(PLINTH.w + 0.3, PLINTH.d + 0.3, 0.34));
    const ringGeo = new THREE.ShapeGeometry(ringShape, 10).rotateX(-Math.PI / 2);
    this.ringMat = new THREE.MeshBasicMaterial({ color: 0x3a4249, toneMapped: false });
    const ring = new THREE.Mesh(ringGeo, this.ringMat);
    ring.position.y = 0.006;

    this.haloMat = new THREE.MeshBasicMaterial({ map: shared.glow, color: C.go, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false });
    const halo = new THREE.Mesh(new THREE.PlaneGeometry(7.4, 6).rotateX(-Math.PI / 2), this.haloMat);
    halo.position.y = 0.004;

    for (let i = 0; i < 2; i++) {
      const mat = new THREE.MeshBasicMaterial({ color: C.stop, transparent: true, opacity: 0, depthWrite: false, toneMapped: false });
      const mesh = new THREE.Mesh(ringGeo, mat);
      mesh.position.y = 0.01;
      mesh.visible = false;
      this.swap.push({ mesh, mat });
      this.group.add(mesh);
    }
    const rmat = new THREE.MeshBasicMaterial({ color: C.stop, transparent: true, opacity: 0, depthWrite: false, toneMapped: false, blending: THREE.AdditiveBlending });
    this.ripple = { mesh: new THREE.Mesh(ringGeo, rmat), mat: rmat };
    this.ripple.mesh.position.y = 0.012;
    this.ripple.mesh.visible = false;

    const sel = new THREE.BufferGeometry().setFromPoints(roundedRect(PLINTH.w + 0.95, PLINTH.d + 0.95, 0.55).getPoints(12).map((p) => new THREE.Vector3(p.x, 0, -p.y)));
    this.select = new THREE.LineLoop(sel, new THREE.LineDashedMaterial({ color: 0xf3f5f1, dashSize: 0.16, gapSize: 0.12, transparent: true, opacity: 0.9, toneMapped: false }));
    this.select.computeLineDistances();
    this.select.position.y = 0.01;
    this.select.visible = false;

    this.cpu = new Column("box", 0.58, shared.hatch);
    this.cpu.group.position.set(CPU_X, TOP, 0);
    this.mem = new Column("hex", 0.66, shared.hatch);
    this.mem.group.position.set(MEM_X, TOP, 0);

    for (let i = 0; i < 14; i++) {
      const mat = new THREE.MeshStandardMaterial({ color: C.ink, emissive: C.ink, emissiveIntensity: 0.3, roughness: 0.3, metalness: 0.15 });
      const mesh = new THREE.Mesh(shared.unitBox, mat);
      const edges = new THREE.LineSegments(shared.edgeBox, new THREE.LineBasicMaterial({ color: 0xf3f5f1, transparent: true, opacity: 0.9, toneMapped: false }));
      mesh.visible = edges.visible = false;
      mesh.position.x = edges.position.x = STACK_X;
      this.blocks.push({ mesh, mat, edges, y: TOP, ty: TOP, h: 0, lease: null });
      this.group.add(mesh, edges);
    }

    this.hit = new THREE.Mesh(new THREE.BoxGeometry(PLINTH.w + 0.4, 3.4, PLINTH.d + 0.4), new THREE.MeshBasicMaterial({ visible: false }));
    this.hit.position.y = 1.7;
    this.hit.userData.station = name;

    this.group.add(halo, ring, plinth, deck, deckEdge, this.ripple.mesh, this.select, this.cpu.group, this.mem.group, this.hit);
  }

  /** The y of the top of the lease stack for a lease list. */
  stackTop(leases: Lease[]) {
    return leases.reduce((y, l) => y + blockH(l.kind) + 0.045, TOP);
  }

  apply(s: Station, instant: boolean) {
    this.data = s;
    const t = s.terms;
    const cpuScale = t.cores * t.loadLimit * 1.25;
    const cy = (v: number) => (v / cpuScale) * COL_H;
    const my = (v: number) => (v / t.memTotal) * COL_H;
    const starting = s.leases.filter((l) => l.starting);
    let atC = t.load1;
    let atM = t.memUsed;
    const cpuSegs = starting.map((l) => {
      const y0 = atC;
      atC += DEFAULT_COSTS[l.kind].cores;
      return { y0: cy(y0), h: cy(DEFAULT_COSTS[l.kind].cores), kind: l.kind };
    });
    const memSegs = starting.map((l) => {
      const y0 = atM;
      atM += DEFAULT_COSTS[l.kind].mem;
      return { y0: my(y0), h: my(DEFAULT_COSTS[l.kind].mem), kind: l.kind };
    });
    const cpuBase = Math.max(t.load1 + t.startingCores, t.reservedCores);
    const memBase = Math.max(t.memUsed + t.startingMem, t.reservedMem);
    this.cpu.set(
      { measured: cy(t.load1), segs: cpuSegs, reserved: cy(t.reservedCores), ghostBase: cy(cpuBase), ghostSize: cy(t.costCores), ghost: s.ghost, limit: cy(t.cores * t.loadLimit), top: cy(cpuBase) },
      instant,
    );
    this.mem.set(
      { measured: my(t.memUsed), segs: memSegs, reserved: my(t.reservedMem), ghostBase: my(memBase), ghostSize: my(t.costMem), ghost: s.ghost, limit: my(t.memTotal - t.memReserve), top: my(memBase) },
      instant,
    );

    let y = TOP;
    this.blocks.forEach((b, i) => {
      const lease = s.leases[i] ?? null;
      b.lease = lease;
      if (!lease) {
        b.mesh.visible = b.edges.visible = false;
        return;
      }
      const h = blockH(lease.kind);
      b.ty = y;
      b.h = h;
      if (instant || !b.mesh.visible) b.y = y;
      y += h + 0.045;
    });
  }

  ripple75(t: number) {
    this.rippleAt = t;
  }

  frame(dt: number, t: number, k: number, reduced: boolean) {
    while (this.queue.length && this.queue[0]!.at <= t) this.apply(this.queue.shift()!.s, false);
    const s = this.data;
    if (!s) return;
    const verdict = s.verdict;

    this.target.setHex(RING[verdict]);
    this.ringColor.lerp(this.target, reduced ? 1 : 1 - Math.exp(-dt * 7));
    this.ringMat.color.copy(this.ringColor);
    this.haloMat.color.copy(this.ringColor);
    const flash = reduced ? 0 : Math.max(0, 1 - (t - this.flashAt) / 0.7) * 0.55;
    const pulse = verdict === "swamped" ? 0.22 * Math.sin(t * 6.5) : verdict === "refuses" ? 0.06 * Math.sin(t * 3) : 0;
    this.haloMat.opacity = Math.max(0, HALO[verdict] + (reduced ? 0 : pulse) + flash);

    this.ghostColor.setHex(verdict === "runs" ? C.go : verdict === "admits" ? C.hold : C.stop);
    this.cpu.frame(k, t, this.ghostColor, reduced);
    this.mem.frame(k, t, this.ghostColor, reduced);

    for (const b of this.blocks) {
      const lease = b.lease;
      if (!lease) continue;
      const at = this.appear.get(lease.id) ?? -Infinity;
      if (t < at) {
        b.mesh.visible = b.edges.visible = false;
        continue;
      }
      b.mesh.visible = true;
      b.edges.visible = !!(lease.gate || lease.landing);
      const age = t - at;
      const drop = reduced || !Number.isFinite(age) ? 0 : Math.max(0, 1 - age / 0.42);
      b.y += (b.ty - b.y) * k;
      const y = b.y + drop * drop * 1.35;
      const color = KIND_COLOR[lease.kind] ?? C.ink;
      b.mat.color.setHex(color);
      b.mat.emissive.setHex(color);
      const dim = verdict === "idle" ? 0.45 : 1;
      b.mat.emissiveIntensity = ((lease.starting ? 0.62 : 0.16) + (reduced || !Number.isFinite(age) ? 0 : 1.5 * Math.exp(-age * 3.4))) * dim;
      b.mesh.position.y = b.edges.position.y = y + 0.005;
      b.mesh.scale.set(0.74, b.h - 0.01, 0.74);
      b.edges.scale.set(0.8, b.h + 0.01, 0.8);
      b.edges.position.y = y;
    }

    const swapping = s.paging || verdict === "swamped";
    this.swap.forEach((r, i) => {
      r.mesh.visible = swapping && !reduced;
      if (!r.mesh.visible) return;
      const ph = (t * 0.7 + i / 2) % 1;
      const sc = 1 + ph * 0.55;
      r.mesh.scale.set(sc, 1, sc);
      r.mat.opacity = 0.55 * (1 - ph);
    });
    if (swapping && reduced) this.swap[0]!.mesh.visible = true;
    if (swapping && reduced) this.swap[0]!.mat.opacity = 0.35;

    const rp = (t - this.rippleAt) / 0.8;
    this.ripple.mesh.visible = rp >= 0 && rp < 1;
    if (this.ripple.mesh.visible) {
      const sc = reduced ? 1.04 : 1 + rp * 0.65;
      this.ripple.mesh.scale.set(sc, 1, sc);
      this.ripple.mat.opacity = (1 - rp) * 0.95;
    }

    this.select.visible = this.selected;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Packets: a luminous head that runs a Bézier arc from the hub, with a fading trail.
 * ---------------------------------------------------------------------------------------------- */

type Packet = {
  line: THREE.Line;
  lineMat: THREE.LineBasicMaterial;
  head: THREE.Mesh;
  headMat: THREE.MeshBasicMaterial;
  glow: THREE.Sprite;
  glowMat: THREE.SpriteMaterial;
  pts: THREE.Vector3[];
  t0: number;
  active: boolean;
  arrived: boolean;
  burst: boolean;
  onArrive: (() => void) | null;
};

function makePacket(glow: THREE.Texture, headGeo: THREE.BufferGeometry): Packet {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(SEGS * 3), 3));
  const lineMat = new THREE.LineBasicMaterial({ color: C.go, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
  const line = new THREE.Line(geo, lineMat);
  line.frustumCulled = false;
  const headMat = new THREE.MeshBasicMaterial({ color: C.go, toneMapped: false });
  const head = new THREE.Mesh(headGeo, headMat);
  const glowMat = new THREE.SpriteMaterial({ map: glow, color: C.go, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
  const sprite = new THREE.Sprite(glowMat);
  sprite.scale.setScalar(0.95);
  line.visible = head.visible = sprite.visible = false;
  return { line, lineMat, head, headMat, glow: sprite, glowMat, pts: [], t0: 0, active: false, arrived: false, burst: false, onArrive: null };
}

const ease = (p: number) => (p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2);

/* ------------------------------------------------------------------------------------------------
 * The scene.
 * ---------------------------------------------------------------------------------------------- */

type Api = {
  update: (stations: Station[], pulses: FloorPulse[], mode: FloorMode) => void;
  preset: (id: PresetId) => void;
  zoom: (f: number) => void;
  dispose: () => void;
};

type Refs = {
  labels: React.RefObject<(HTMLDivElement | null)[]>;
  harness: React.RefObject<(HTMLDivElement | null)[]>;
  hubLabel: React.RefObject<HTMLDivElement | null>;
  callout: React.RefObject<HTMLDivElement | null>;
  active: React.RefObject<string | null>;
  reduced: React.RefObject<boolean>;
  onHover: (name: string | null) => void;
  onClick: (name: string | null) => void;
  onLost: () => void;
};

const HARNESSES = ["Claude Code", "Codex", "Antigravity", "OpenCode", "Pi"] as const;

function build(el: HTMLElement, refs: Refs): Api | null {
  const stage = createStage(el, { background: C.panel, fov: 34, fog: [20, 44], onLost: refs.onLost });
  if (!stage) return null;
  const { scene, camera, renderer } = stage;
  const rig = new OrbitRig(camera, viewFor("iso", stage.width / stage.height), { minDist: 7, maxDist: 34, minPitch: 0.04, maxPitch: 1.45 });
  const detach = rig.attach(renderer.domElement);

  const glow = glowTexture();
  const hatch = hatchTexture();
  const unitBox = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
  const edgeBox = new THREE.EdgesGeometry(unitBox);

  // Light: a cool key, a steel rim, and the hub's own glow.
  scene.add(new THREE.HemisphereLight(0xdde2db, 0x07080a, 0.7));
  const key = new THREE.DirectionalLight(0xffffff, 1.7);
  key.position.set(6, 11, 8);
  const rim = new THREE.DirectionalLight(0x8fb3d9, 0.9);
  rim.position.set(-9, 6, -10);
  const hubLight = new THREE.PointLight(0xdde2db, 14, 11, 2);
  hubLight.position.copy(HUB);
  scene.add(key, rim, hubLight);

  // Floor: matte deck, a precision grid, and a registration frame around the hosts.
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(90, 90).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x111417, roughness: 0.95 }));
  floor.position.y = -0.002;
  const fine = new THREE.GridHelper(60, 120, 0x1d2226, 0x1d2226);
  const major = new THREE.GridHelper(60, 24, 0x2c3237, 0x2c3237);
  for (const g of [fine, major]) {
    const m = g.material as THREE.LineBasicMaterial;
    m.transparent = true;
    m.opacity = g === fine ? 0.55 : 0.8;
  }
  major.position.y = 0.001;
  const registration = new THREE.LineLoop(
    new THREE.BufferGeometry().setFromPoints(roundedRect(SPACING * 2 + PLINTH.w + 2.2, PLINTH.d + 2.6, 0.05).getPoints(1).map((p) => new THREE.Vector3(p.x, 0, -p.y))),
    new THREE.LineBasicMaterial({ color: 0x3a434b }),
  );
  registration.position.y = 0.003;
  scene.add(floor, fine, major, registration);

  // Agent hub: a faceted core in a lattice, with the five harnesses on a ring.
  const hub = new THREE.Group();
  hub.position.copy(HUB);
  const coreMat = new THREE.MeshStandardMaterial({ color: 0x2a3137, emissive: C.ink, emissiveIntensity: 0.6, flatShading: true, metalness: 0.35, roughness: 0.3 });
  const core = new THREE.Mesh(new THREE.IcosahedronGeometry(0.38, 0), coreMat);
  const shell = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.IcosahedronGeometry(0.66, 1)), new THREE.LineBasicMaterial({ color: 0x6b7680, transparent: true, opacity: 0.5 }));
  const hubGlowMat = new THREE.SpriteMaterial({ map: glow, color: C.ink, transparent: true, opacity: 0.38, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
  const hubGlow = new THREE.Sprite(hubGlowMat);
  hubGlow.scale.setScalar(3.2);
  const orbit = new THREE.Mesh(new THREE.TorusGeometry(1.35, 0.011, 6, 128), new THREE.MeshBasicMaterial({ color: 0x4a545d, toneMapped: false }));
  orbit.rotation.x = Math.PI / 2;
  const satGeo = new THREE.SphereGeometry(0.085, 16, 12);
  const sats = HARNESSES.map(() => {
    const m = new THREE.Mesh(satGeo, new THREE.MeshBasicMaterial({ color: C.ink, toneMapped: false }));
    const g = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow, color: KIND_COLOR.agent, transparent: true, opacity: 0.7, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }));
    g.scale.setScalar(0.6);
    m.add(g);
    hub.add(m);
    return m;
  });
  const stem = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, -0.5, 0), new THREE.Vector3(0, -HUB.y, 0)]),
    new THREE.LineDashedMaterial({ color: 0x3a434b, dashSize: 0.1, gapSize: 0.1 }),
  );
  stem.computeLineDistances();
  hub.add(core, shell, hubGlow, orbit, stem);
  scene.add(hub);
  let hubFlashAt = -10;

  // Stations, and the conveyor arcs from the hub that packets ride.
  const shared = { unitBox, edgeBox, glow, hatch };
  let views: StationView[] = [];
  const conveyors: THREE.Line[] = [];
  const arcTo = (to: THREE.Vector3) => {
    const mid = HUB.clone().lerp(to, 0.5);
    mid.y = Math.max(HUB.y, to.y) + 1.6;
    return new THREE.QuadraticBezierCurve3(HUB.clone(), mid, to);
  };
  function ensureStations(stations: Station[]) {
    if (views.length === stations.length && views.every((v, i) => v.name === stations[i]!.name)) return;
    for (const v of views) {
      scene.remove(v.group);
    }
    for (const l of conveyors) scene.remove(l);
    conveyors.length = 0;
    const n = stations.length;
    views = stations.map((s, i) => {
      const v = new StationView(s.name, (i - (n - 1) / 2) * SPACING, shared);
      scene.add(v.group);
      const line = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(arcTo(new THREE.Vector3(v.group.position.x + STACK_X, TOP + 0.6, 0)).getPoints(48)),
        new THREE.LineDashedMaterial({ color: 0x343c43, dashSize: 0.14, gapSize: 0.12, transparent: true, opacity: 0.9 }),
      );
      line.computeLineDistances();
      conveyors.push(line);
      scene.add(line);
      return v;
    });
  }

  const headGeo = new THREE.SphereGeometry(0.075, 16, 12);
  const packets = Array.from({ length: 12 }, () => makePacket(glow, headGeo));
  for (const p of packets) scene.add(p.line, p.head, p.glow);

  function launch(to: THREE.Vector3, color: number, burst: boolean, onArrive: () => void) {
    const p = packets.find((x) => !x.active) ?? packets[0]!;
    p.pts = arcTo(to).getPoints(SEGS - 1);
    const pos = p.line.geometry.getAttribute("position") as THREE.BufferAttribute;
    p.pts.forEach((v, i) => pos.setXYZ(i, v.x, v.y, v.z));
    pos.needsUpdate = true;
    p.line.geometry.computeBoundingSphere();
    p.lineMat.color.setHex(color);
    p.headMat.color.setHex(color);
    p.glowMat.color.setHex(color);
    p.t0 = performance.now() / 1000;
    p.active = true;
    p.arrived = false;
    p.burst = burst;
    p.onArrive = onArrive;
    p.line.visible = p.head.visible = p.glow.visible = true;
    hubFlashAt = p.t0;
  }

  const seen = new WeakSet<FloorPulse>();
  let first = true;
  let mode: FloorMode = "leveled";

  function update(stations: Station[], pulses: FloorPulse[], m: FloorMode) {
    ensureStations(stations);
    mode = m;
    const now = performance.now() / 1000;
    const reduced = refs.reduced.current ?? false;
    const flight = reduced ? 0 : FLIGHT;
    const arriving = new Set<string>();

    for (const p of pulses) {
      if (seen.has(p)) continue;
      seen.add(p);
      if (first || reduced) continue;
      if (p.to) {
        const v = views.find((x) => x.name === p.to);
        const s = stations.find((x) => x.name === p.to);
        if (!v || !s) continue;
        arriving.add(v.name);
        const top = v.stackTop(s.leases);
        const dest = new THREE.Vector3(v.group.position.x + STACK_X, top + 0.15, 0);
        launch(dest, p.chaos ? C.stop : C.go, false, () => {
          v.flashAt = performance.now() / 1000;
        });
      } else {
        const refused = views.filter((x) => p.refused.includes(x.name));
        launch(new THREE.Vector3(0, 2.1, 0.6), C.stop, true, () => {
          const t = performance.now() / 1000;
          for (const v of refused) v.ripple75(t);
        });
      }
    }

    stations.forEach((s, i) => {
      const v = views[i]!;
      const at = arriving.has(s.name) ? now + flight : now;
      for (const l of s.leases) if (!v.appear.has(l.id)) v.appear.set(l.id, first ? -Infinity : at);
      const live = new Set(s.leases.map((l) => l.id));
      for (const id of v.appear.keys()) if (!live.has(id)) v.appear.delete(id);
      if (first) {
        v.apply(s, true);
        v.queue = [];
      } else if (at <= now) {
        // Nothing in flight to this host: take the new state now, after anything already queued.
        if (v.queue.length) v.queue.push({ at: v.queue[v.queue.length - 1]!.at, s });
        else v.apply(s, false);
      } else {
        v.queue.push({ at, s });
      }
    });
    first = false;
  }

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let hovered: string | null = null;
  function pick(e: PointerEvent | MouseEvent) {
    const box = renderer.domElement.getBoundingClientRect();
    ndc.set(((e.clientX - box.left) / box.width) * 2 - 1, -((e.clientY - box.top) / box.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const hit = raycaster.intersectObjects(
      views.map((v) => v.hit),
      false,
    )[0];
    return (hit?.object.userData.station as string | undefined) ?? null;
  }
  const onMove = (e: PointerEvent) => {
    if (rig.dragging) return;
    const name = pick(e);
    if (name !== hovered) {
      hovered = name;
      renderer.domElement.style.cursor = name ? "pointer" : "";
      refs.onHover(name);
    }
  };
  const onLeave = () => {
    if (hovered) {
      hovered = null;
      renderer.domElement.style.cursor = "";
      refs.onHover(null);
    }
  };
  const onClick = (e: MouseEvent) => {
    if (rig.moved) return;
    refs.onClick(pick(e));
  };
  renderer.domElement.addEventListener("pointermove", onMove);
  renderer.domElement.addEventListener("pointerleave", onLeave);
  renderer.domElement.addEventListener("click", onClick);

  const labelAt = new THREE.Vector3();
  const calloutAt = new THREE.Vector3();
  const hubLabelAt = new THREE.Vector3();
  const satWorld = new THREE.Vector3();

  function frame(dt: number, t: number) {
    const reduced = refs.reduced.current ?? false;
    rig.fitTo(stage!.width / stage!.height, 1.9);
    rig.update(dt, reduced);
    const k = reduced ? 1 : 1 - Math.exp(-dt * 7);

    if (!reduced) {
      core.rotation.y += dt * 0.42;
      core.rotation.x += dt * 0.17;
      shell.rotation.y -= dt * 0.16;
    }
    const hf = reduced ? 0 : Math.max(0, 1 - (t - hubFlashAt) / 0.6);
    hubGlowMat.opacity = 0.34 + 0.4 * hf + (reduced ? 0 : 0.05 * Math.sin(t * 2));
    hubGlowMat.color.setHex(mode === "chaos" ? C.stop : C.ink);
    coreMat.emissive.setHex(mode === "chaos" ? 0xf39a8f : C.ink);
    coreMat.emissiveIntensity = 0.55 + hf * 0.9;
    const spin = reduced ? 0 : t * 0.16;
    sats.forEach((m, i) => {
      const a = (i / sats.length) * Math.PI * 2 + spin;
      m.position.set(Math.cos(a) * 1.35, Math.sin(t * 1.3 + i) * (reduced ? 0 : 0.05), Math.sin(a) * 1.35);
      m.getWorldPosition(satWorld);
      pin(refs.harness.current?.[i], satWorld.setY(satWorld.y + 0.2), stage!);
    });
    pin(refs.hubLabel.current, hubLabelAt.set(HUB.x, HUB.y + 1.0, HUB.z), stage!);

    const active = refs.active.current;
    views.forEach((v, i) => {
      v.selected = active === v.name;
      v.frame(dt, t, k, reduced);
      pin(refs.labels.current?.[i], labelAt.set(v.group.position.x, 0, PLINTH.d / 2 + 0.55), stage!);
    });

    for (const p of packets) {
      if (!p.active) continue;
      const age = t - p.t0;
      const q = age / FLIGHT;
      if (q < 1) {
        const u = ease(Math.max(0, q));
        const idx = u * (SEGS - 1);
        const i0 = Math.floor(idx);
        const a = p.pts[i0]!;
        const b = p.pts[Math.min(SEGS - 1, i0 + 1)]!;
        p.head.position.copy(a).lerp(b, idx - i0);
        p.glow.position.copy(p.head.position);
        const tail = Math.max(0, Math.floor(idx - SEGS * 0.42));
        p.line.geometry.setDrawRange(tail, Math.max(2, i0 - tail + 2));
        p.lineMat.opacity = 0.9;
        p.glowMat.opacity = 1;
        p.head.scale.setScalar(1);
        p.glow.scale.setScalar(0.95);
      } else {
        if (!p.arrived) {
          p.arrived = true;
          p.onArrive?.();
        }
        const f = (age - FLIGHT) / (p.burst ? 0.55 : 0.4);
        if (f >= 1) {
          p.active = false;
          p.line.visible = p.head.visible = p.glow.visible = false;
          continue;
        }
        p.line.geometry.setDrawRange(Math.floor(SEGS * 0.6), SEGS);
        p.lineMat.opacity = 0.7 * (1 - f);
        p.head.scale.setScalar(Math.max(0.001, 1 - f));
        p.glow.scale.setScalar(p.burst ? 0.95 + f * 3.2 : 0.95 + f * 1.4);
        p.glowMat.opacity = 1 - f;
      }
    }

    const c = refs.callout.current;
    const sel = active ? views.find((v) => v.name === active) : undefined;
    if (c) {
      if (sel) {
        calloutAt.set(sel.group.position.x + PLINTH.w / 2 + 0.1, TOP + 1.9, 0);
        const sp = toScreen(calloutAt, stage!);
        const flip = sp.x > stage!.width - 270;
        const x = flip ? toScreen(calloutAt.set(sel.group.position.x - PLINTH.w / 2 - 0.1, TOP + 1.9, 0), stage!).x - 8 : sp.x + 8;
        const y = Math.min(Math.max(sp.y, 70), stage!.height - 70);
        c.style.visibility = sp.behind ? "hidden" : "visible";
        c.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(${flip ? "-100%" : "0"}, -50%)`;
      } else {
        c.style.visibility = "hidden";
      }
    }

    renderer.render(scene, camera);
  }

  const stop = runLoop(el, frame);

  return {
    update,
    preset: (id) => rig.set(viewFor(id, stage.width / stage.height)),
    zoom: (f) => rig.zoom(f),
    dispose: () => {
      stop();
      detach();
      renderer.domElement.removeEventListener("pointermove", onMove);
      renderer.domElement.removeEventListener("pointerleave", onLeave);
      renderer.domElement.removeEventListener("click", onClick);
      glow.dispose();
      hatch.dispose();
      stage.dispose();
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * React shell: labels, callout, controls, and the fallback.
 * ---------------------------------------------------------------------------------------------- */

const fmt = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));

export function Floor3D({ stations, pulses, mode, label, className = "" }: { stations: Station[]; pulses: FloorPulse[]; mode: FloorMode; label: string; className?: string }) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const labels = useRef<(HTMLDivElement | null)[]>([]);
  const harness = useRef<(HTMLDivElement | null)[]>([]);
  const hubLabel = useRef<HTMLDivElement>(null);
  const callout = useRef<HTMLDivElement>(null);
  const active = useRef<string | null>(null);
  const reducedRef = useRef(false);
  const api = useRef<Api | null>(null);
  const reduced = useReducedMotion();
  const [failed, setFailed] = useState(false);
  const [preset, setPreset] = useState<PresetId | null>("iso");
  const [hover, setHover] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);

  useEffect(() => {
    reducedRef.current = reduced;
  }, [reduced]);

  useEffect(() => {
    active.current = pinned ?? hover;
  }, [pinned, hover]);

  useEffect(() => {
    if (!pinned) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPinned(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pinned]);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const built = build(el, {
      labels,
      harness,
      hubLabel,
      callout,
      active,
      reduced: reducedRef,
      onHover: setHover,
      onClick: (name) => setPinned((p) => (name && p !== name ? name : null)),
      onLost: () => setFailed(true),
    });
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

  useEffect(() => {
    api.current?.update(stations, pulses, mode);
  }, [stations, pulses, mode]);

  const shown = stations.find((s) => s.name === (pinned ?? hover));

  return (
    <div className={`relative overflow-hidden bg-panel ${className}`}>
      <div ref={canvasRef} role="img" aria-label={label} className="absolute inset-0" />
      {failed ? (
        <div className="absolute inset-0">
          <NoWebGL>The 3D floor needs WebGL, and this browser could not start it. The host readouts below show the same state.</NoWebGL>
        </div>
      ) : (
        <>
          <div className="pointer-events-none absolute inset-0" aria-hidden>
            {stations.map((s, i) => (
              <div
                key={s.name}
                ref={(node) => {
                  labels.current[i] = node;
                }}
                className="invisible absolute left-0 top-0 will-change-transform"
              >
                <div className="-translate-x-1/2 whitespace-nowrap text-center">
                  <div className="font-mono text-[11px] font-medium text-panel-ink sm:text-[12px]">{s.name}</div>
                  <div className="font-mono text-[10px] text-panel-dim max-sm:hidden">
                    {s.cores}c · {s.memTotal}G · {s.role}
                  </div>
                  <div className={`plate mt-0.5 ${VERDICT_TEXT[s.verdict]}`}>
                    {s.runs !== undefined ? <span className="max-sm:hidden">{s.runs} of 6 runs · </span> : null}
                    {VERDICT_WORD[s.verdict]}
                  </div>
                </div>
              </div>
            ))}
            <div ref={hubLabel} className="invisible absolute left-0 top-0 will-change-transform max-sm:hidden">
              <div className="plate -translate-x-1/2 -translate-y-full whitespace-nowrap text-panel-ink">{mode === "chaos" ? "Agents · no admission" : "Agents → heijunka run"}</div>
            </div>
            {["Claude Code", "Codex", "Antigravity", "OpenCode", "Pi"].map((h, i) => (
              <div
                key={h}
                ref={(node) => {
                  harness.current[i] = node;
                }}
                className="invisible absolute left-0 top-0 will-change-transform max-sm:hidden"
              >
                <div className="-translate-x-1/2 -translate-y-full whitespace-nowrap font-mono text-[9.5px] text-panel-dim">{h}</div>
              </div>
            ))}
            <div ref={callout} className="invisible absolute left-0 top-0 z-10 w-[250px] will-change-transform">
              {shown ? <Callout s={shown} pinned={pinned === shown.name} /> : null}
            </div>
          </div>

          <div className="pointer-events-none absolute inset-x-0 top-0 flex flex-wrap items-start justify-between gap-2 p-2.5 md:p-3">
            <span
              className={`plate flex items-center gap-2 border bg-panel/85 px-2.5 py-1.5 backdrop-blur-sm ${mode === "chaos" ? "border-stop/60 text-stop" : "border-panel-line text-panel-ink"}`}
            >
              <span className={`size-2 rounded-full ${mode === "chaos" ? "animate-pulse bg-stop" : "bg-go"}`} aria-hidden />
              {mode === "chaos" ? "Without heijunka" : "Leveled by admission"}
            </span>
            <StageControls
              presets={PRESETS}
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

          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-wrap items-end justify-between gap-2 p-2.5 font-mono text-[10px] text-panel-dim md:p-3">
            <div className="hidden flex-wrap gap-x-3 gap-y-1 border border-panel-line bg-panel/80 px-2.5 py-1.5 backdrop-blur-sm sm:flex" aria-hidden>
              {(["heavy", "check", "sim", "agent"] as const).map((k) => (
                <span key={k} className="flex items-center gap-1.5">
                  <span className="size-2" style={{ background: css(KIND_COLOR[k]!) }} />
                  {k}
                </span>
              ))}
              <span className="flex items-center gap-1.5">
                <span className="hatch size-2 text-panel-dim" />
                measured
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2 border border-panel-ink" />
                limit
              </span>
            </div>
            <span className="border border-panel-line bg-panel/80 px-2.5 py-1.5 backdrop-blur-sm">Drag to orbit · click a host</span>
          </div>
        </>
      )}
    </div>
  );
}

function Callout({ s, pinned }: { s: Station; pinned: boolean }) {
  const t = s.terms;
  return (
    <div className="border border-panel-line bg-panel/95 px-3 py-2.5 font-mono text-[10.5px] leading-[1.6] text-panel-ink shadow-[0_8px_30px_rgba(0,0,0,0.45)] backdrop-blur">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-medium">{s.name}</span>
        <span className={`plate ${VERDICT_TEXT[s.verdict]}`}>{VERDICT_WORD[s.verdict]}</span>
      </div>
      <div className="text-panel-dim">
        {s.role} · {s.platform}/{s.arch} · {s.cores} cores · {s.memTotal} GB
      </div>
      <div className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-3">
        <span className="text-panel-dim">load after</span>
        <span className={t.loadAfter > t.loadLimit ? "text-stop" : ""}>
          {t.loadAfter.toFixed(2)} / {t.loadLimit.toFixed(2)} per core
        </span>
        <span className="text-panel-dim">mem after</span>
        <span className={t.memAfter < t.memReserve ? "text-stop" : ""}>
          {fmt(t.memAfter)} GB · reserve {fmt(t.memReserve)}
        </span>
        <span className="text-panel-dim">leases</span>
        <span>{s.leases.length ? s.leases.map((l) => l.kind + (l.gate ? " gate" : l.landing ? " landing" : "")).join(", ") : "none"}</span>
        {s.score !== null ? (
          <>
            <span className="text-panel-dim">score</span>
            <span>{s.score.toFixed(3)}</span>
          </>
        ) : null}
      </div>
      {s.causes.length ? (
        <ul className="mt-1.5 grid gap-1 border-l-2 border-stop pl-2 text-[10px] leading-snug">
          {s.causes.slice(0, 3).map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      ) : null}
      <div className="mt-1.5 text-[9.5px] text-panel-dim">{pinned ? "Pinned · click again or press Esc" : "Click to pin"}</div>
    </div>
  );
}
