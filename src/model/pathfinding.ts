import { itemBlocks, itemLabel } from './catalogue';
import { surfaceInfo } from './ground';
import { dirOfHeading, dist, headingOf, itemCorners, itemToLocal, layoutBounds, polygonsOverlap, rotate, solidWallRects, sub, wallDir, wallNormal, wallPoint } from './geometry';
import type { Layout, Vec2 } from './types';

export interface PoseSample { x: number; y: number; heading: number; t: number; dist: number; /** the chair outline overlaps a wall or furniture here */ hit?: boolean }

export interface RouteResult {
  samples: PoseSample[];
  status: 'clear' | 'tight' | 'blocked';
  /** smallest gap (mm) between the chair's sides and an obstacle along the route (approximate) */
  minSideClearance: number;
  contacts: { at: Vec2; with: string; t: number }[];
  /** where the chair first overlaps a wall (e.g. a doorway too narrow for it) */
  narrow?: { at: Vec2; t: number };
  duration: number;
}

interface Obstacle { poly: Vec2[]; label: string; minX: number; maxX: number; minY: number; maxY: number }

const CELL = 50;

const pointInPoly = (p: Vec2, poly: Vec2[]) => {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
};

export const obstaclesOf = (layout: Layout, ignoreIds: string[] = []): Obstacle[] => {
  const polys: { poly: Vec2[]; label: string }[] = solidWallRects(layout).map((poly) => ({ poly, label: 'wall' }));
  for (const it of layout.items) {
    if (!itemBlocks(it.kind) || ignoreIds.includes(it.id)) continue;
    if ((it.elevation ?? 0) > 700) continue; // wall-mounted above knee height
    polys.push({ poly: itemCorners(it), label: itemLabel(it.kind, it.label).toLowerCase() });
  }
  return polys.map(({ poly, label }) => ({
    poly, label,
    minX: Math.min(...poly.map((p) => p.x)), maxX: Math.max(...poly.map((p) => p.x)),
    minY: Math.min(...poly.map((p) => p.y)), maxY: Math.max(...poly.map((p) => p.y)),
  }));
};

class Grid {
  w: number; h: number; ox: number; oy: number;
  blocked: Uint8Array; clearance: Float32Array;
  /** cells on rough ground (lawn, gravel) = 1, or a step = 2 – passable but avoided where there is another way */
  rough: Uint8Array;
  constructor(layout: Layout, obstacles: Obstacle[], extra: Vec2[]) {
    const b = layoutBounds(layout);
    const xs = [b.minX, b.maxX, ...extra.map((p) => p.x)];
    const ys = [b.minY, b.maxY, ...extra.map((p) => p.y)];
    this.ox = Math.min(...xs) - 1200;
    this.oy = Math.min(...ys) - 1200;
    this.w = Math.ceil((Math.max(...xs) + 1200 - this.ox) / CELL);
    this.h = Math.ceil((Math.max(...ys) + 1200 - this.oy) / CELL);
    this.blocked = new Uint8Array(this.w * this.h);
    this.rough = new Uint8Array(this.w * this.h);
    const surf = layout.items.filter((it) => it.kind === 'surface' || it.kind === 'ramp');
    if (surf.length) for (let j = 0; j < this.h; j++) for (let i = 0; i < this.w; i++) {
      const p = this.centre(i, j);
      let r = 0;
      for (const it of surf) {
        const q = itemToLocal(it, p);
        if (Math.abs(q.x) > it.w / 2 || Math.abs(q.y) > it.d / 2) continue;
        if (it.kind === 'ramp' || !surfaceInfo(it.surface).rough) { r = 0; break; } // a path or ramp over lawn is smooth
        r = 1;
      }
      this.rough[j * this.w + i] = r;
    }
    // a real step (60 mm or more) is a barrier: the route only goes over one when there is no other way
    const steps = layout.items.filter((it) => it.kind === 'step' && it.h >= 60);
    for (const it of steps) for (let j = 0; j < this.h; j++) for (let i = 0; i < this.w; i++) {
      const q = itemToLocal(it, this.centre(i, j));
      if (Math.abs(q.x) <= it.w / 2 + 100 && Math.abs(q.y) <= it.d / 2 + 100) this.rough[j * this.w + i] = 2;
    }
    for (let j = 0; j < this.h; j++) for (let i = 0; i < this.w; i++) {
      const p = this.centre(i, j);
      for (const o of obstacles) {
        if (p.x < o.minX || p.x > o.maxX || p.y < o.minY || p.y > o.maxY) continue;
        if (pointInPoly(p, o.poly)) { this.blocked[j * this.w + i] = 1; break; }
      }
    }
    // chamfer distance transform (mm to nearest blocked cell)
    const INF = 1e9;
    const d = new Float32Array(this.w * this.h);
    for (let k = 0; k < d.length; k++) d[k] = this.blocked[k] ? 0 : INF;
    const a = CELL, dg = CELL * Math.SQRT2;
    for (let j = 0; j < this.h; j++) for (let i = 0; i < this.w; i++) {
      const k = j * this.w + i; let v = d[k];
      if (i > 0) v = Math.min(v, d[k - 1] + a);
      if (j > 0) { v = Math.min(v, d[k - this.w] + a); if (i > 0) v = Math.min(v, d[k - this.w - 1] + dg); if (i < this.w - 1) v = Math.min(v, d[k - this.w + 1] + dg); }
      d[k] = v;
    }
    for (let j = this.h - 1; j >= 0; j--) for (let i = this.w - 1; i >= 0; i--) {
      const k = j * this.w + i; let v = d[k];
      if (i < this.w - 1) v = Math.min(v, d[k + 1] + a);
      if (j < this.h - 1) { v = Math.min(v, d[k + this.w] + a); if (i < this.w - 1) v = Math.min(v, d[k + this.w + 1] + dg); if (i > 0) v = Math.min(v, d[k + this.w - 1] + dg); }
      d[k] = v;
    }
    // distance from cell centre to the obstacle *edge* is about half a cell less
    for (let k = 0; k < d.length; k++) d[k] = Math.max(0, d[k] - CELL / 2);
    this.clearance = d;
  }
  centre(i: number, j: number): Vec2 { return { x: this.ox + (i + 0.5) * CELL, y: this.oy + (j + 0.5) * CELL }; }
  cellOf(p: Vec2) { return { i: Math.max(0, Math.min(this.w - 1, Math.floor((p.x - this.ox) / CELL))), j: Math.max(0, Math.min(this.h - 1, Math.floor((p.y - this.oy) / CELL))) }; }
  isRough(p: Vec2) { const { i, j } = this.cellOf(p); return !!this.rough[j * this.w + i]; }
  clearAt(p: Vec2) { const { i, j } = this.cellOf(p); return this.clearance[j * this.w + i]; }

  /** With `partial`, a goal that can't be reached gives the path to the nearest point that can. */
  astar(from: Vec2, to: Vec2, radius: number, overSteps = true, partial = false): Vec2[] | null {
    const s = this.cellOf(from), g = this.cellOf(to);
    const W = this.w, N = W * this.h;
    const sk = s.j * W + s.i, gk = g.j * W + g.i;
    // near the start and goal the chair is allowed to be close to things (parking beside a bed, etc.)
    const relax = (k: number) => Math.min(Math.hypot((k % W) - g.i, Math.floor(k / W) - g.j), Math.hypot((k % W) - s.i, Math.floor(k / W) - s.j)) * CELL < 600;
    const ok = (k: number) => (overSteps || this.rough[k] !== 2) && this.clearance[k] >= (relax(k) ? Math.min(radius, 150) : radius);
    const gScore = new Float32Array(N).fill(Infinity);
    const came = new Int32Array(N).fill(-1);
    const closed = new Uint8Array(N);
    // binary heap
    const heap: number[] = []; const f = new Float32Array(N).fill(Infinity);
    const push = (k: number) => { heap.push(k); let c = heap.length - 1; while (c > 0) { const p = (c - 1) >> 1; if (f[heap[p]] <= f[heap[c]]) break; [heap[p], heap[c]] = [heap[c], heap[p]]; c = p; } };
    const pop = () => { const top = heap[0]; const last = heap.pop()!; if (heap.length) { heap[0] = last; let c = 0; for (;;) { const l = 2 * c + 1, r = l + 1; let m = c; if (l < heap.length && f[heap[l]] < f[heap[m]]) m = l; if (r < heap.length && f[heap[r]] < f[heap[m]]) m = r; if (m === c) break; [heap[m], heap[c]] = [heap[c], heap[m]]; c = m; } } return top; };
    const h = (k: number) => Math.hypot((k % W) - g.i, Math.floor(k / W) - g.j) * CELL;
    gScore[sk] = 0; f[sk] = h(sk); push(sk);
    const comfort = radius + 250;
    while (heap.length) {
      const k = pop();
      if (k === gk) break;
      if (closed[k]) continue; closed[k] = 1;
      const i = k % W, j = Math.floor(k / W);
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        if (!di && !dj) continue;
        const ni = i + di, nj = j + dj;
        if (ni < 0 || nj < 0 || ni >= W || nj >= this.h) continue;
        const nk = nj * W + ni;
        if (closed[nk]) continue;
        if (!ok(nk) && nk !== gk) continue;
        const step = (di && dj ? Math.SQRT2 : 1) * CELL;
        const penalty = Math.max(0, comfort - this.clearance[nk]) * 0.8; // prefer the middle of corridors
        const ng = gScore[k] + step * (this.rough[nk] === 2 ? 400 : this.rough[nk] ? 12 : 1) + penalty * step / CELL;
        if (ng < gScore[nk]) { gScore[nk] = ng; came[nk] = k; f[nk] = ng + h(nk); push(nk); }
      }
    }
    let end = gk;
    if (came[gk] === -1 && gk !== sk) {
      if (!partial) return null;
      // stop as close to the goal as the chair can get
      let best = -1, bd = Infinity;
      for (let k = 0; k < N; k++) if ((closed[k] || came[k] !== -1) && h(k) < bd) { bd = h(k); best = k; }
      if (best < 0 || best === sk) return null;
      end = best;
    }
    const out: Vec2[] = [];
    for (let k = end; k !== -1; k = came[k]) out.push(this.centre(k % W, Math.floor(k / W)));
    out.reverse();
    out[0] = from;
    if (end === gk) out[out.length - 1] = to;
    return out;
  }

  lineClear(a: Vec2, b: Vec2, radius: number) {
    const n = Math.ceil(dist(a, b) / (CELL / 2));
    for (let s = 1; s < n; s++) {
      const p = { x: a.x + ((b.x - a.x) * s) / n, y: a.y + ((b.y - a.y) * s) / n };
      if (this.clearAt(p) < radius) return false;
    }
    return true;
  }

  /** does a straight line cross rough ground? */
  lineRough(a: Vec2, b: Vec2) {
    const n = Math.ceil(dist(a, b) / (CELL / 2));
    for (let s = 1; s < n; s++) {
      const { i, j } = this.cellOf({ x: a.x + ((b.x - a.x) * s) / n, y: a.y + ((b.y - a.y) * s) / n });
      if (this.rough[j * this.w + i]) return true;
    }
    return false;
  }
}

const simplify = (grid: Grid, pts: Vec2[], radius: number) => {
  if (pts.length < 3) return pts;
  const out = [pts[0]];
  let i = 0;
  while (i < pts.length - 1) {
    let j = pts.length - 1;
    // shortcuts must not cut across lawn or gravel when the planned path went round it
    while (j > i + 1 && (!grid.lineClear(pts[i], pts[j], radius) || (grid.lineRough(pts[i], pts[j]) && !pts.slice(i, j + 1).some((q) => grid.isRough(q))))) j--;
    out.push(pts[j]); i = j;
  }
  return out;
};

const chaikin = (pts: Vec2[], iterations = 3) => {
  let p = pts;
  for (let n = 0; n < iterations; n++) {
    if (p.length < 3) return p;
    const q: Vec2[] = [p[0]];
    for (let i = 0; i < p.length - 1; i++) {
      const a = p[i], b = p[i + 1];
      q.push({ x: 0.75 * a.x + 0.25 * b.x, y: 0.75 * a.y + 0.25 * b.y }, { x: 0.25 * a.x + 0.75 * b.x, y: 0.25 * a.y + 0.75 * b.y });
    }
    q.push(p[p.length - 1]);
    p = q;
  }
  return p;
};

const angleDiff = (a: number, b: number) => ((((b - a) % 360) + 540) % 360) - 180;

/** Turn a list of (x,y,heading) waypoints into timed samples. */
export const timeSamples = (pts: { x: number; y: number; heading: number }[], speed = 750, turnRate = 80, t0 = 0): PoseSample[] => {
  const out: PoseSample[] = [];
  let t = t0, d = 0;
  pts.forEach((p, i) => {
    if (i > 0) {
      const q = pts[i - 1];
      const ds = dist(p, q);
      const dh = Math.abs(angleDiff(q.heading, p.heading));
      t += Math.max(ds / speed, dh / turnRate);
      d += ds;
    }
    out.push({ ...p, t, dist: d });
  });
  return out;
};

export interface RouteRequest {
  start: Vec2 & { heading: number };
  goal: Vec2 & { heading?: number };
  chairWidth: number;
  chairLength: number;
  ignoreItemIds?: string[];
  /** straight final approach into the goal along the goal heading (mm). Negative = reverse in. */
  approach?: number;
  speed?: number;
}

/**
 * Make the route pass square through doorways, as a wheelchair user lines up before a door: where a
 * path segment crosses a door or opening, add points `lead` mm either side of its centre along the
 * wall's normal. Without this, the smoothed path cuts diagonally across narrow doorways and a long
 * chair clips the frame.
 */
const alignDoors = (layout: Layout, path: Vec2[], lead = 650, room?: (p: Vec2) => boolean): Vec2[] => {
  const doors = layout.openings.filter((o) => o.kind !== 'window').map((o) => {
    const w = layout.walls.find((x) => x.id === o.wallId);
    return w ? { c: wallPoint(w, o.offset), d: wallDir(w), n: wallNormal(w), half: o.width / 2 } : null;
  }).filter((x): x is NonNullable<typeof x> => !!x);
  const out: Vec2[] = [path[0]];
  for (let i = 1; i < path.length; i++) {
    const p = path[i - 1], q = path[i];
    const hits: { t: number; pts: Vec2[] }[] = [];
    for (const dr of doors) {
      const sp = (p.x - dr.c.x) * dr.n.x + (p.y - dr.c.y) * dr.n.y;
      const sq = (q.x - dr.c.x) * dr.n.x + (q.y - dr.c.y) * dr.n.y;
      if (sp === sq || Math.sign(sp) === Math.sign(sq)) continue;
      const t = sp / (sp - sq);
      const x = { x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t };
      if (Math.abs((x.x - dr.c.x) * dr.d.x + (x.y - dr.c.y) * dr.d.y) > dr.half + 100) continue;
      const s = Math.sign(sq - sp);
      // line up square before the door: the full lead where there is room for the chair there,
      // otherwise no further back than where the segment starts
      const full = { x: dr.c.x - dr.n.x * s * lead, y: dr.c.y - dr.n.y * s * lead };
      const roomy = !!room?.(full);
      const l0 = roomy ? lead : Math.min(lead, Math.abs(sp) - 1);
      if (l0 < 150) continue;
      // with room to line up, drop the points that would have the chair cutting across in front of the door
      if (roomy) while (out.length > 1) {
        const z = out[out.length - 1], sz = -s * ((z.x - dr.c.x) * dr.n.x + (z.y - dr.c.y) * dr.n.y);
        if (sz > 0 && sz < lead && Math.abs((z.x - dr.c.x) * dr.d.x + (z.y - dr.c.y) * dr.d.y) < dr.half + lead) out.pop(); else break;
      }
      // (each point twice so the smoothing passes straight through the doorway instead of cutting the corner)
      // after it: no further than where the segment ends, so the chair never overshoots and backs up
      const l1 = Math.min(lead, Math.abs(sq) - 1);
      const before = { x: dr.c.x - dr.n.x * s * l0, y: dr.c.y - dr.n.y * s * l0 }, after = { x: dr.c.x + dr.n.x * s * l1, y: dr.c.y + dr.n.y * s * l1 };
      hits.push({ t, pts: l1 < 150 ? [before, { ...before }] : [before, { ...before }, after, { ...after }] });
    }
    hits.sort((a, b) => a.t - b.t).forEach((h) => out.push(...h.pts));
    out.push(q);
  }
  return out;
};

export const planRoute = (layout: Layout, req: RouteRequest): RouteResult => {
  const obstacles = obstaclesOf(layout, req.ignoreItemIds);
  const grid = new Grid(layout, obstacles, [req.start, req.goal]);
  const half = req.chairWidth / 2;

  const approach = req.goal.heading !== undefined ? req.approach ?? 500 : 0;
  const preGoal = req.goal.heading !== undefined ? sub(req.goal, rotate({ x: 0, y: approach }, req.goal.heading)) : req.goal;

  let status: RouteResult['status'] = 'clear';
  let path: Vec2[] | null = null;
  // a tight squeeze indoors beats going over a step (out the front and round the back, say): try every
  // clearance without steps first, and only then allow them
  for (const [r, st, overSteps] of [[half + 60, 'clear', false], [half + 10, 'tight', false], [half - 60, 'tight', false], [half + 60, 'clear', true], [half + 10, 'tight', true], [half - 60, 'tight', true]] as const) {
    path = grid.astar(req.start, preGoal, r, overSteps);
    if (path) { status = st; path = alignDoors(layout, simplify(grid, path, r), req.chairLength / 2 + 250, (q) => grid.clearAt(q) >= r); break; }
  }
  // Too narrow anywhere for this chair: still follow the home's doorways and hallways (and flag where
  // it doesn't fit) rather than drawing a line through the walls. Only with no way through at all
  // does it fall back to a straight line.
  if (!path) for (const r of [Math.max(80, half - 160), 60]) {
    path = grid.astar(req.start, preGoal, r, true);
    if (path) { status = 'blocked'; path = alignDoors(layout, simplify(grid, path, r), req.chairLength / 2 + 250, (q) => grid.clearAt(q) >= r); break; }
  }
  // can't get there at all: go as far as it can and stop (the problem is reported)
  let short = false;
  if (!path) {
    path = grid.astar(req.start, preGoal, 60, true, true);
    if (path) { status = 'blocked'; short = true; path = alignDoors(layout, simplify(grid, path, 60), req.chairLength / 2 + 250, (q) => grid.clearAt(q) >= 60); }
  }
  if (!path) { status = 'blocked'; path = [req.start, preGoal]; }
  if (approach !== 0 && !short) path.push({ x: req.goal.x, y: req.goal.y });

  const smooth = chaikin(path, 3);
  // resample every ~40 mm and attach headings
  const dense: Vec2[] = [];
  for (let i = 0; i < smooth.length - 1; i++) {
    const a = smooth[i], b = smooth[i + 1];
    const n = Math.max(1, Math.ceil(dist(a, b) / 40));
    for (let s = 0; s < n; s++) dense.push({ x: a.x + ((b.x - a.x) * s) / n, y: a.y + ((b.y - a.y) * s) / n });
  }
  dense.push(smooth[smooth.length - 1]);

  const withHeading: { x: number; y: number; heading: number }[] = [{ ...req.start }];
  let lastH = req.start.heading;
  for (let i = 1; i < dense.length; i++) {
    // look far enough ahead that tiny sideways jogs don't swing the chair round
    let j = Math.min(dense.length - 1, i + 3);
    while (j < dense.length - 1 && dist(dense[j], dense[i - 1]) < 60) j++;
    const look = dense[j];
    const d = sub(look, dense[i - 1]);
    if (req.goal.heading !== undefined && dist(dense[i], req.goal) < Math.abs(approach) - 20) {
      // keep the final (forward or reversing) approach aligned with the goal heading
      lastH = lastH + angleDiff(lastH, req.goal.heading);
    } else if (Math.hypot(d.x, d.y) > 1) lastH = lastH + angleDiff(lastH, headingOf(d));
    withHeading.push({ ...dense[i], heading: lastH });
  }
  // insert a turn-on-the-spot at the start (from start heading to first travel heading)
  if (withHeading.length > 2) withHeading.splice(1, 0, { ...withHeading[0], heading: withHeading[2].heading });
  if (req.goal.heading !== undefined) {
    const last = withHeading[withHeading.length - 1];
    withHeading.push({ x: last.x, y: last.y, heading: last.heading + angleDiff(last.heading, req.goal.heading) });
  }

  const samples = timeSamples(withHeading, req.speed ?? 750);

  // Check the chair footprint along the route against walls and furniture.
  const contacts: RouteResult['contacts'] = [];
  let minSide = Infinity;
  const lastBy = new Map<string, number>();
  let narrow: RouteResult['narrow'];
  for (const s of samples) {
    if (dist(s, req.goal) > Math.abs(approach) + 400 && dist(s, req.start) > 600) minSide = Math.min(minSide, grid.clearAt(s) - half);
    const fp = chairFootprint(s, req.chairWidth, req.chairLength);
    const hit = obstacles.find((o) => polygonsOverlap(fp, o.poly));
    if (hit && s.dist - (lastBy.get(hit.label) ?? -1e9) > 900) {
      contacts.push({ at: { x: s.x, y: s.y }, with: hit.label, t: s.t });
    }
    if (hit) { lastBy.set(hit.label, s.dist); s.hit = true; }
    if (!narrow && hit?.label === 'wall' && s.dist > 150) narrow = { at: { x: s.x, y: s.y }, t: s.t };
  }
  if (contacts.length && status === 'clear') status = 'tight';

  return { samples, status, minSideClearance: Number.isFinite(minSide) ? Math.round(Math.max(-999, minSide)) : 999, contacts, narrow, duration: samples[samples.length - 1]?.t ?? 0 };
};

/** Chair footprint rectangle; origin is the chair's centre, front = heading direction. */
export const chairFootprint = (p: { x: number; y: number; heading: number }, width: number, length: number): Vec2[] => {
  const hw = width / 2, hl = length / 2;
  return [
    { x: -hw, y: -hl }, { x: hw, y: -hl }, { x: hw, y: hl }, { x: -hw, y: hl },
  ].map((c) => { const r = rotate(c, p.heading); return { x: p.x + r.x, y: p.y + r.y }; });
};

export const sampleAt = (samples: PoseSample[], t: number): { x: number; y: number; heading: number; dist: number } => {
  if (!samples.length) return { x: 0, y: 0, heading: 0, dist: 0 };
  if (t <= samples[0].t) return samples[0];
  const last = samples[samples.length - 1];
  if (t >= last.t) return last;
  let lo = 0, hi = samples.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (samples[m].t <= t) lo = m; else hi = m; }
  const a = samples[lo], b = samples[hi];
  const u = (t - a.t) / (b.t - a.t || 1);
  return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, heading: a.heading + (b.heading - a.heading) * u, dist: a.dist + (b.dist - a.dist) * u };
};

export { dirOfHeading };

/**
 * For each candidate start, flood-fill the floor a wheelchair can reach. Returns the start that
 * reaches the most floor inside the house, and the most open reachable spot as a goal.
 */
export const exploreFrom = (layout: Layout, starts: (Vec2 & { heading: number })[], chairWidth: number) => {
  if (!starts.length) return null;
  const grid = new Grid(layout, obstaclesOf(layout), starts);
  const b = layoutBounds({ ...layout, items: [] });
  const need = chairWidth / 2 + 20;
  let best: { start: Vec2 & { heading: number }; goal: Vec2; reached: number } | null = null;
  for (const st of starts) {
    const s = grid.cellOf(st);
    const W = grid.w, N = W * grid.h;
    const seen = new Uint8Array(N);
    const q = [s.j * W + s.i];
    seen[q[0]] = 1;
    let reached = 0, goalK = -1, goalScore = -1;
    while (q.length) {
      const k = q.pop()!;
      const i = k % W, j = Math.floor(k / W);
      const p = grid.centre(i, j);
      const inside = p.x > b.minX + 200 && p.x < b.maxX - 200 && p.y > b.minY + 200 && p.y < b.maxY - 200;
      if (inside) {
        reached++;
        const score = Math.min(grid.clearance[k], 1500) + Math.min(800, dist(p, st) / 4);
        if (score > goalScore) { goalScore = score; goalK = k; }
      }
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const ni = i + di, nj = j + dj;
        if (ni < 0 || nj < 0 || ni >= W || nj >= grid.h) continue;
        const nk = nj * W + ni;
        if (seen[nk]) continue;
        // let the flood start right next to a wall (the start point sits outside a doorway)
        if (grid.clearance[nk] < need && dist(grid.centre(ni, nj), st) > 500) continue;
        seen[nk] = 1;
        q.push(nk);
      }
    }
    if (goalK >= 0 && (!best || reached > best.reached)) best = { start: st, goal: grid.centre(goalK % W, Math.floor(goalK / W)), reached };
  }
  return best;
};
