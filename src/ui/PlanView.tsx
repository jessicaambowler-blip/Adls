import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useActivity } from '../activities/useActivity';
import { surfaceInfo } from '../model/ground';
import { roomAt, roomsOf } from '../model/finishes';

const FLOOR_TINT: Record<string, string> = { timber: '#c49a6c', carpet: '#968c80', vinyl: '#c4beb2', tiles: '#d6d4ce', concrete: '#b9b7b2' };
import { makeItem } from '../model/templates';
import { useClearances } from '../activities/useClearances';
import { CHAIRS, chairOf, catalogueEntry, itemBlocks, itemLabel } from '../model/catalogue';
import {
  add, clearOpening, dirOfHeading, dist, headingOf, itemCorners, itemToPlan, layoutBounds, mul, nearestWall, norm,
  projectOnSegment, rotate, solidWallRects, sub, uid, wallDir, wallLength, wallNormal, wallPoint,
} from '../model/geometry';
import { chairFootprint } from '../model/pathfinding';
import { useStore } from '../model/store';
import { askValue } from './dialogs';
import { toggleLabels } from './Timeline';
import { planPixels, runDetection } from './detectFlow';
import { placeAt, previewAt } from './placeFlow';
import { usePlacementCheck } from './usePlacement';
import { fillHeld, freePlacement } from './keys';
import { snapToPlan, type PlanPixels } from '../model/planSnap';
import type { Item, Layout, LayoutKey, Opening, Vec2, Wall } from '../model/types';
import { addRoom, addWalls, applyWallDrag, beginWallDrag, moveCorner, snapPoint, splitAtJunctions, splitWall, tidyWalls, type WallDrag } from '../model/walls';

type Drag =
  | { kind: 'item'; id: string; offset: Vec2 }
  | { kind: 'wall'; id: string; start: Vec2; d: WallDrag; n: Vec2 }
  | { kind: 'corner'; at: Vec2; other?: Vec2 }
  | { kind: 'label'; id: string; offset: Vec2 }
  | { kind: 'plan'; start: Vec2; orig: Vec2 }
  | { kind: 'opening'; id: string }
  | { kind: 'start' | 'end'; offset: Vec2 }
  | { kind: 'pan'; start: Vec2; vb: VB; client: Vec2 }
  | null;

interface VB { x: number; y: number; w: number; h: number }

const pts = (p: Vec2[]) => p.map((q) => `${q.x},${q.y}`).join(' ');

const fitView = (layout: Layout, aspect: number): VB => {
  const b = layoutBounds(layout);
  const bg = layout.background;
  // include the uploaded drawing so the whole plan is visible
  const bx0 = bg ? bg.x : Infinity, by0 = bg ? bg.y : Infinity;
  const bx1 = bg ? bg.x + bg.pxWidth * bg.scale : -Infinity, by1 = bg ? bg.y + bg.pxHeight * bg.scale : -Infinity;
  const minX = Math.min(b.minX, layout.start.x, bx0) - 500, maxX = Math.max(b.maxX, layout.start.x, bx1) + 500;
  const minY = Math.min(b.minY, layout.start.y, by0) - 500, maxY = Math.max(b.maxY, layout.start.y, by1) + 500;
  let w = maxX - minX, h = maxY - minY;
  if (w / h > aspect) h = w / aspect; else w = h * aspect;
  return { x: (minX + maxX) / 2 - w / 2, y: (minY + maxY) / 2 - h / 2, w, h };
};

/** cast a ray and return the distance to the first obstacle edge */
const rayCast = (o: Vec2, d: Vec2, polys: Vec2[][]) => {
  let best = Infinity;
  for (const poly of polys) for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const e = sub(b, a);
    const den = d.x * e.y - d.y * e.x;
    if (Math.abs(den) < 1e-9) continue;
    const ao = sub(a, o);
    const t = (ao.x * e.y - ao.y * e.x) / den;
    const u = (ao.x * d.y - ao.y * d.x) / den;
    if (t > 0.5 && u >= 0 && u <= 1 && t < best) best = t;
  }
  return best;
};

const ItemSymbol = ({ it, fs }: { it: Item; fs: number }) => {
  const hw = it.w / 2, hd = it.d / 2;
  const k = it.kind;
  const detail: JSX.Element[] = [];
  if (k.startsWith('bed')) {
    const n = it.w > 1200 ? 2 : 1;
    for (let i = 0; i < n; i++) {
      const pw = Math.min(680, it.w / n - 80);
      const cx = n === 1 ? 0 : (i - 0.5) * (it.w / 2);
      detail.push(<rect key={`p${i}`} x={cx - pw / 2} y={-hd + 90} width={pw} height={380} rx={60} className="sym-soft" />);
    }
    detail.push(<line key="d" x1={-hw} y1={hd - it.d * 0.68} x2={hw} y2={hd - it.d * 0.68} className="sym-line" />);
  } else if (k === 'toilet') {
    detail.push(<rect key="c" x={-hw + 10} y={-hd} width={it.w - 20} height={180} rx={30} className="sym-soft" />);
    detail.push(<ellipse key="b" cx={0} cy={-hd + 440} rx={hw - 20} ry={250} className="sym-soft" />);
  } else if (k === 'basin' || k === 'vanity') {
    detail.push(<ellipse key="b" cx={0} cy={20} rx={hw - 60} ry={hd - 80} className="sym-soft" />);
  } else if (k === 'shower') {
    detail.push(<line key="a" x1={-hw} y1={-hd} x2={hw} y2={hd} className="sym-line" />, <line key="b" x1={hw} y1={-hd} x2={-hw} y2={hd} className="sym-line" />);
    detail.push(<circle key="c" cx={0} cy={0} r={60} className="sym-soft" />);
  } else if (k === 'turning-space') {
    return (
      <g>
        <circle r={it.w / 2} className="turning" />
        <text y={fs * 0.35} className="item-label" fontSize={fs}>⌀ {it.w}</text>
      </g>
    );
  } else if (k === 'grab-rail') {
    return <rect x={-hw} y={-hd} width={it.w} height={it.d} rx={it.d / 2} className="rail" />;
  } else if (k === 'surface') {
    const info = surfaceInfo(it.surface);
    return <rect x={-hw} y={-hd} width={it.w} height={it.d} className={`surface surf-${info.id}`} style={{ fill: info.colour }} />;
  } else if (k === 'car-space') {
    return <g><rect x={-hw} y={-hd} width={it.w} height={it.d} className="carspace" /><rect x={hw - 1200} y={-hd} width={1200} height={it.d} className="carspace-zone" /></g>;
  } else if (k === 'tree') {
    return <g><circle r={Math.max(hw, 900)} className="tree-canopy" /><circle r={hw / 2} className="tree-trunk" /></g>;
  } else if (k === 'fence') {
    return <rect x={-hw} y={-hd} width={it.w} height={it.d} className="fence-sym" />;
  } else if (k === 'gate') {
    return <g><line x1={-hw} y1={0} x2={hw} y2={0} className="door-leaf" /><path d={`M ${-hw} 0 L ${-hw + it.w * 0.3} ${it.w * 0.95}`} className="door-leaf" /></g>;
  } else if (k === 'grab-rail-l') {
    return <g><rect x={-hw} y={-hd} width={it.w} height={it.d} rx={it.d / 2} className="rail" /><circle cx={hw - 40} cy={0} r={70} className="rail" /></g>;
  } else if (k === 'ramp') {
    const r = it.ramp;
    const top = -hd + (r ? Math.min(it.d, r.landing) : 0);
    return (
      <g>
        <rect x={-hw} y={-hd} width={it.w} height={it.d} className="item ramp-sym" />
        <line x1={-hw} y1={top} x2={hw} y2={top} className="sym-line" />
        <line x1={0} y1={hd - 150} x2={0} y2={top + 200} className="ramp-arrow" />
        <polyline points={`-120,${top + 380} 0,${top + 200} 120,${top + 380}`} className="ramp-arrow" />
        {r && <text x={0} y={(top + hd) / 2 + fs * 0.35} fontSize={fs * 0.8} textAnchor="middle" className="ramp-text" transform={`rotate(${-it.rotation} 0 ${(top + hd) / 2})`}>UP 1:{r.gradient}</text>}
      </g>
    );
  } else if (k === 'step') {
    detail.push(<line key="s" x1={-hw} y1={hd - 60} x2={hw} y2={hd - 60} className="sym-line" />);
  } else if (k === 'wardrobe' || k === 'kitchen-bench' || k === 'drawers') {
    detail.push(<line key="f" x1={-hw} y1={hd - 40} x2={hw} y2={hd - 40} className="sym-line" />);
  }
  return (
    <g>
      <rect x={-hw} y={-hd} width={it.w} height={it.d} rx={Math.min(40, hw, hd)} className={`item kind-${k} ${itemBlocks(k) ? '' : 'nonblocking'}`} />
      {detail}
      {/* front edge indicator */}
      <line x1={-hw * 0.4} y1={hd} x2={hw * 0.4} y2={hd} className="front-mark" />
    </g>
  );
};

const LiveChair = ({ layoutKey }: { layoutKey: LayoutKey }) => {
  const built = useActivity(layoutKey);
  const time = useStore((s) => s.time);
  const act = useStore((s) => s.project.activity);
  const type = act.type;
  if (type === 'imported') return null;
  const C = chairOf(act);
  const c = built.chair(time);
  const p = built.person(time);
  const fp = chairFootprint(c, C.width, C.length);
  const tip = add(c, rotate({ x: 0, y: C.length / 2 + 150 }, c.heading));
  const h = built.helper?.(time);
  return (
    <g pointerEvents="none">
      <polygon points={pts(fp)} className="live-chair" />
      <line x1={c.x} y1={c.y} x2={tip.x} y2={tip.y} className="live-arrow" />
      <circle cx={p.x} cy={p.y} r={170} className="live-person" />
      {h && <circle cx={h.x} cy={h.y} r={230} className="live-helper" />}
    </g>
  );
};

/** Green / amber / red outline (and why) for an item being placed or moved. */
const FitMark = ({ layout, it, fs, show }: { layout: Layout; it: Item; fs: number; show: 'always' | 'problems' }) => {
  const r = usePlacementCheck(layout, it);
  if (!r || (show === 'problems' && r.status === 'ok')) return null;
  const c = itemCorners(it);
  const top = c.reduce((a, b) => (b.y < a.y ? b : a));
  const w = r.note.length * fs * 0.42 + fs;
  return (
    <g pointerEvents="none">
      <polygon points={pts(c)} className={`fit ${r.status}`} />
      {r.note && (
        <g transform={`translate(${it.x} ${top.y - fs * 1.1})`}>
          <rect x={-w / 2} y={-fs * 0.75} width={w} height={fs * 1.3} rx={fs * 0.3} className={`fit-note ${r.status}`} />
          <text y={fs * 0.15} fontSize={fs * 0.75} textAnchor="middle" className="fit-text">{r.note}</text>
        </g>
      )}
    </g>
  );
};

export const PlanView = ({ layoutKey }: { layoutKey: LayoutKey }) => {
  const layout = useStore((s) => s.project.layouts[layoutKey]);
  const selection = useStore((s) => s.selection);
  const rooms = useMemo(() => (layout ? roomsOf(layout) : []), [layout?.walls, layout?.labels]); // eslint-disable-line react-hooks/exhaustive-deps
  const tool = useStore((s) => s.tool);
  useStore((s) => s.placing); // redraw the preview when it is turned with the keyboard
  const labels = useStore((s) => s.showLabels);
  const gridMm = useStore((s) => s.gridMm);
  const panel = useStore((s) => s.panel);
  // "Align to grid": moving and drawing step in this many mm
  const snap = (v: number) => (freePlacement() ? Math.round(v) : Math.round(v / Math.max(1, gridMm)) * Math.max(1, gridMm));
  const settings = useStore((s) => s.project.activity);
  const notes = useStore((s) => s.project.notes);
  const set = useStore((s) => s.set);
  const updateLayout = useStore((s) => s.updateLayout);
  const checkpoint = useStore((s) => s.checkpoint);
  const built = useActivity(layoutKey);
  const clearances2 = useClearances(layoutKey);
  const svgRef = useRef<SVGSVGElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [vb, setVb] = useState<VB>({ x: -500, y: -500, w: 5000, h: 5000 });
  const [drag, setDrag] = useState<Drag>(null);
  const [draw, setDraw] = useState<Vec2[]>([]);
  const [cursor, setCursor] = useState<Vec2 | null>(null);
  const [calib, setCalib] = useState<Vec2[]>([]);
  const [area, setArea] = useState<{ a: Vec2; b: Vec2 } | null>(null);
  const [room, setRoom] = useState<{ a: Vec2; b: Vec2 } | null>(null);
  const [surf, setSurf] = useState<{ a: Vec2; b: Vec2 } | null>(null);
  const [typed, setTyped] = useState('');
  // the key handler reads these (state from its last render can be out of date between fast key presses)
  const live = useRef({ draw: [] as Vec2[], typed: '', cursor: null as Vec2 | null, thick: [] as number[], cursorThick: 0 });
  const space = useRef(false);
  // the uploaded plan's pixels, for snapping to the walls drawn on it while tracing
  const pix = useRef<PlanPixels | null>(null);
  const bgNow = layout.background;
  useEffect(() => {
    pix.current = null;
    if (!bgNow || (tool !== 'draw-wall' && tool !== 'add-room')) return;
    let gone = false;
    planPixels(bgNow).then((px) => { if (!gone) pix.current = px; }).catch(() => undefined);
    return () => { gone = true; };
  }, [bgNow?.dataUrl, bgNow?.scale, bgNow?.x, bgNow?.y, tool]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Snap for drawing: existing corners, then walls drawn on the uploaded plan, then existing walls / grid. */
  const snapDrawPt = (p: Vec2, prev?: Vec2): { p: Vec2; plan: boolean; thick?: number } => {
    const tol = vb.w / 70;
    const s0 = snapPoint(layout, p, tol, prev, gridMm);
    if (s0.kind === 'corner' || !pix.current || !bgNow) return { p: s0.p, plan: false };
    const ps = snapToPlan(pix.current, p, Math.max(tol, 150));
    if (ps.x === undefined && ps.y === undefined) return { p: s0.p, plan: false };
    let q = { x: Math.round(ps.x ?? p.x), y: Math.round(ps.y ?? p.y) };
    if (prev) {
      const d = sub(q, prev);
      if (ps.x === undefined && Math.abs(d.x) < Math.abs(d.y) * 0.18) q = { x: prev.x, y: q.y };
      else if (ps.y === undefined && Math.abs(d.y) < Math.abs(d.x) * 0.18) q = { x: q.x, y: prev.y };
    }
    return { p: q, plan: true, thick: ps.thickness };
  };
  live.current.draw = draw; live.current.typed = typed; live.current.cursor = cursor;
  const detection = useStore((s) => (s.detection?.layoutKey === layoutKey ? s.detection : undefined));
  const detecting = useStore((s) => s.detecting);
  const pointers = useRef(new Map<number, Vec2>());
  const pinch = useRef<{ d: number; vb: VB } | null>(null);

  const fit = useCallback(() => {
    const el = wrapRef.current;
    const aspect = el ? el.clientWidth / Math.max(1, el.clientHeight) : 1;
    setVb(fitView(layout, aspect));
  }, [layout]);
  // fit when the room structure changes size substantially
  const bgKey = layout.background ? `${layout.background.pxWidth}:${Math.round(layout.background.scale * 100)}` : '';
  const structKey = `${bgKey}:${layout.walls.length}:${Math.round(layoutBounds({ ...layout, items: [] }).maxX / 500)}:${Math.round(layoutBounds({ ...layout, items: [] }).maxY / 500)}`;
  useEffect(() => { fit(); }, [structKey, layoutKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => fit());
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);

  const toPlan = (e: { clientX: number; clientY: number }): Vec2 => {
    const svg = svgRef.current!;
    const pt = svg.createSVGPoint();
    pt.x = e.clientX; pt.y = e.clientY;
    const r = pt.matrixTransform(svg.getScreenCTM()!.inverse());
    return { x: r.x, y: r.y };
  };

  const fs = vb.w / 55; // label font size in mm

  // ----- pointer handlers
  const onWheel = (e: React.WheelEvent) => {
    const p = toPlan(e);
    const k = Math.exp(e.deltaY * 0.0012);
    setVb((v) => ({ x: p.x - (p.x - v.x) * k, y: p.y - (p.y - v.y) * k, w: v.w * k, h: v.h * k }));
  };

  const startDrag = (e: React.PointerEvent, d: Drag) => {
    // while a tool (scale, draw, pin, detect) is active, let the click reach the tool
    if (tool !== 'select') return;
    e.stopPropagation();
    svgRef.current?.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (d && d.kind !== 'pan') { checkpoint(); set({ dragging: true }); }
    setDrag(d);
  };

  const onBgDown = (e: React.PointerEvent) => {
    const p = toPlan(e);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    svgRef.current?.setPointerCapture(e.pointerId);
    // pan with the middle or right button, or with the space bar held, whatever tool is active
    if (e.button === 1 || e.button === 2 || space.current) {
      e.preventDefault();
      setDrag({ kind: 'pan', start: p, vb, client: { x: e.clientX, y: e.clientY } });
      return;
    }
    if (tool === 'move-plan' && layout.background) {
      checkpoint();
      setDrag({ kind: 'plan', start: p, orig: { x: layout.background.x, y: layout.background.y } });
      return;
    }
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = { d: dist(a, b), vb };
      setDrag(null);
      return;
    }
    if (tool === 'detect-area') {
      setArea({ a: p, b: p });
      return;
    }
    if (tool === 'draw-wall') {
      const D = live.current.draw;
      const sn = snapDrawPt(p, D[D.length - 1]);
      const q = sn.p;
      if (sn.thick) live.current.thick.push(sn.thick);
      const last = D[D.length - 1];
      if (last && dist(q, last) < 20) { finishWalls(D); live.current.draw = []; return; }
      if (D.length >= 2 && dist(q, D[0]) < 20) { finishWalls([...D, D[0]]); live.current.draw = []; return; }
      live.current.draw = [...D, q];
      live.current.typed = '';
      setDraw(live.current.draw);
      setTyped('');
      return;
    }
    if (tool === 'add-room') {
      const q = snapDrawPt(p).p;
      setRoom({ a: q, b: q });
      return;
    }
    if (tool === 'place') {
      // ground surfaces are drawn by dragging out their area; everything else is a click
      const pl = useStore.getState().placing;
      if (pl?.what === 'item' && pl.kind === 'surface') { const q = { x: snap(p.x), y: snap(p.y) }; setSurf({ a: q, b: q }); return; }
      placeAt(layoutKey, p);
      return;
    }
    if (tool === 'add-label') {
      const at = { x: snap(p.x), y: snap(p.y) };
      set({ tool: 'select' });
      askValue('What is this room called?', 'Room name', '', 'Add name').then((text) => {
        if (!text?.trim()) return;
        const id = uid('label');
        updateLayout((l) => { (l.labels ??= []).push({ id, text: text.trim(), ...at }); }, { key: layoutKey });
        set({ selection: { type: 'label', id } });
      });
      return;
    }
    if (tool === 'split-wall') {
      const nw = nearestWall(layout, p);
      if (nw && nw.distance < Math.max(nw.wall.thickness, vb.w / 60)) {
        let ids: [string, string] | null = null;
        updateLayout((l) => { ids = splitWall(l, nw.wall.id, nw.point); }, { key: layoutKey });
        set({ tool: 'select', selection: ids ? { type: 'wall', id: (ids as [string, string])[1] } : null });
      }
      return;
    }
    if (tool === 'draw-room') {
      const q = snapDraw(p);
      if (draw.length >= 3 && dist(q, draw[0]) < vb.w / 60) {
        finishDraw(draw);
      } else setDraw([...draw, q]);
      return;
    }
    if (tool === 'calibrate') {
      const next = [...calib, p];
      if (next.length === 2) {
        const measured = dist(next[0], next[1]);
        setCalib([]);
        set({ tool: 'select' });
        askValue(`You picked two points ${Math.round(measured)} mm apart at the current scale. What is the real distance between them?`, 'Real distance (mm)', String(Math.round(measured)), 'Set scale').then((ans) => {
        const real = ans ? parseFloat(ans) : NaN;
        if (real > 0 && layout.background) {
          const k = real / measured;
          updateLayout((l) => {
            if (!l.background) return;
            l.background.scale *= k;
            l.background.calibrated = true;
            // keep the first picked point fixed
            l.background.x = next[0].x - (next[0].x - l.background.x) * k;
            l.background.y = next[0].y - (next[0].y - l.background.y) * k;
          });
        }
        });
      } else setCalib(next);
      return;
    }
    if (tool === 'pin-note') {
      set({ pendingPin: { x: Math.round(p.x), y: Math.round(p.y) }, tool: 'select', panel: 'notes' });
      return;
    }
    // clicking a room's floor picks the room (for its finishes)
    const room = tool === 'select' ? roomAt(rooms, p) : undefined;
    set({ selection: room ? { type: 'label', id: room.label.id } : null });
    setDrag({ kind: 'pan', start: p, vb, client: { x: e.clientX, y: e.clientY } });
  };

  const snapDraw = (p: Vec2) => {
    let q = { x: snap(p.x), y: snap(p.y) };
    const last = draw[draw.length - 1];
    if (last) {
      const d = sub(q, last);
      if (Math.abs(d.x) < Math.abs(d.y) * 0.18) q = { x: last.x, y: q.y };
      else if (Math.abs(d.y) < Math.abs(d.x) * 0.18) q = { x: q.x, y: last.y };
    }
    return q;
  };

  const finishDraw = (poly: Vec2[]) => {
    const walls: Wall[] = poly.map((a, i) => ({ id: uid('wall'), a, b: poly[(i + 1) % poly.length], thickness: 110 }));
    updateLayout((l) => {
      l.walls = walls;
      l.openings = [];
    });
    setDraw([]);
    set({ tool: 'select' });
  };

  /** add the drawn walls to the layout (Enter, double-click, or clicking the last point again) */
  const finishWalls = (poly: Vec2[]) => {
    // walls traced over a plan take the thickness drawn on it
    const th = live.current.thick.slice().sort((a, b) => a - b);
    const thickness = th.length ? Math.max(70, Math.min(400, th[Math.floor(th.length / 2)])) : 110;
    live.current.thick = [];
    if (poly.length >= 2) updateLayout((l) => { addWalls(l, poly, thickness); }, { key: layoutKey });
    setDraw([]);
    setTyped('');
  };

  const onMove = (e: React.PointerEvent) => {
    const p = toPlan(e);
    if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch.current && pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      const k = pinch.current.d / Math.max(1, dist(a, b));
      const v0 = pinch.current.vb;
      const cx = v0.x + v0.w / 2, cy = v0.y + v0.h / 2;
      setVb({ x: cx - (v0.w * k) / 2, y: cy - (v0.h * k) / 2, w: v0.w * k, h: v0.h * k });
      return;
    }
    if (area) { setArea({ ...area, b: p }); return; }
    if (room) { setRoom({ ...room, b: snapDrawPt(p).p }); return; }
    if (surf) { setSurf({ ...surf, b: { x: snap(p.x), y: snap(p.y) } }); return; }
    if (tool === 'draw-wall' || tool === 'add-room') {
      const L = live.current.draw;
      const sn = snapDrawPt(p, L[L.length - 1]);
      live.current.cursor = sn.p;
      live.current.cursorThick = sn.plan ? sn.thick ?? 0 : -1;
      setCursor(sn.p);
    }
    if (tool === 'split-wall' || tool === 'place') setCursor(p);
    if (tool === 'draw-room') setCursor(snapDraw(p));
    else if (tool === 'calibrate') setCursor(p);
    if (!drag) return;
    if (drag.kind === 'pan') {
      const svg = svgRef.current!;
      const scale = drag.vb.w / svg.clientWidth;
      setVb({ ...drag.vb, x: drag.vb.x - (e.clientX - drag.client.x) * scale, y: drag.vb.y - (e.clientY - drag.client.y) * scale });
      return;
    }
    if (drag.kind === 'item') {
      updateLayout((l) => {
        const it = l.items.find((i) => i.id === drag.id);
        if (!it) return;
        it.x = snap(p.x - drag.offset.x);
        it.y = snap(p.y - drag.offset.y);
        // snap wall-mounted items against the nearest wall
        const cat = catalogueEntry(it.kind);
        if (cat?.wallMounted && !e.altKey) {
          const nw = nearestWall(l, { x: it.x, y: it.y });
          if (nw) {
            const gap = nw.distance - nw.wall.thickness / 2 - it.d / 2;
            if (Math.abs(gap) < 180) {
              let n = wallNormal(nw.wall);
              if ((it.x - nw.point.x) * n.x + (it.y - nw.point.y) * n.y < 0) n = mul(n, -1);
              it.rotation = Math.round(headingOf(n));
              const c = add(nw.point, mul(n, nw.wall.thickness / 2 + it.d / 2));
              it.x = Math.round(c.x); it.y = Math.round(c.y);
            }
          }
        }
      }, { commit: false, key: layoutKey });
    } else if (drag.kind === 'wall') {
      const amount = snap((p.x - drag.start.x) * drag.n.x + (p.y - drag.start.y) * drag.n.y);
      updateLayout((l) => { applyWallDrag(l, drag.d, amount); }, { commit: false, key: layoutKey });
    } else if (drag.kind === 'plan') {
      updateLayout((l) => { if (l.background) { l.background.x = Math.round(drag.orig.x + p.x - drag.start.x); l.background.y = Math.round(drag.orig.y + p.y - drag.start.y); } }, { commit: false, key: layoutKey });
    } else if (drag.kind === 'label') {
      updateLayout((l) => { const lb = l.labels?.find((x) => x.id === drag.id); if (lb) { lb.x = snap(p.x - drag.offset.x); lb.y = snap(p.y - drag.offset.y); } }, { commit: false, key: layoutKey });
    } else if (drag.kind === 'corner') {
      // square to the other end of the selected wall when close; 10 mm steps
      let q = { x: snap(p.x), y: snap(p.y) };
      if (drag.other && !e.altKey) {
        const d = sub(q, drag.other);
        if (Math.abs(d.x) < Math.abs(d.y) * 0.15) q = { x: drag.other.x, y: q.y };
        else if (Math.abs(d.y) < Math.abs(d.x) * 0.15) q = { x: q.x, y: drag.other.y };
      }
      const from = drag.at;
      updateLayout((l) => { moveCorner(l, from, q); }, { commit: false, key: layoutKey });
      setDrag({ ...drag, at: q });
    } else if (drag.kind === 'opening') {
      updateLayout((l) => {
        const o = l.openings.find((x) => x.id === drag.id);
        const w = o && l.walls.find((x) => x.id === o.wallId);
        if (!o || !w) return;
        const L = wallLength(w);
        const t = projectOnSegment(p, w.a, w.b).t * L;
        o.offset = snap(Math.max(o.width / 2 + 50, Math.min(L - o.width / 2 - 50, t)));
      }, { commit: false, key: layoutKey });
    } else if (drag.kind === 'start' || drag.kind === 'end') {
      updateLayout((l) => {
        const q = { x: snap(p.x - drag.offset.x), y: snap(p.y - drag.offset.y) };
        if (drag.kind === 'start') l.start = { ...l.start, ...q };
        else l.end = q;
      }, { commit: false, key: layoutKey });
    }
  };

  const onUp = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (area) {
      const big = Math.abs(area.a.x - area.b.x) > 1500 && Math.abs(area.a.y - area.b.y) > 1500;
      if (big) runDetection(layoutKey, area.a, area.b);
      setArea(null);
    }
    if (surf) {
      const r = surf;
      setSurf(null);
      const w = Math.abs(r.a.x - r.b.x), d = Math.abs(r.a.y - r.b.y);
      if (w > 300 && d > 300) {
        const pl = useStore.getState().placing;
        if (pl?.what === 'item') {
          const it = makeItem('surface', Math.round((r.a.x + r.b.x) / 2), Math.round((r.a.y + r.b.y) / 2), 0, { ...pl.over, w: Math.round(w), d: Math.round(d) });
          updateLayout((l) => { l.items.push(it); }, { key: layoutKey });
          set({ tool: 'select', placing: undefined, selection: { type: 'item', id: it.id } });
        }
      } else placeAt(layoutKey, r.a);
    }
    if (room) {
      const r = room;
      setRoom(null);
      if (Math.abs(r.a.x - r.b.x) > 500 && Math.abs(r.a.y - r.b.y) > 500) {
        updateLayout((l) => { addRoom(l, r.a, r.b); }, { key: layoutKey });
        set({ tool: 'select' });
      }
    }
    if (drag?.kind === 'wall' || drag?.kind === 'corner') updateLayout((l) => tidyWalls(l), { commit: false, key: layoutKey });
    if (pointers.current.size < 2) pinch.current = null;
    setDrag(null);
    if (useStore.getState().dragging) set({ dragging: false });
  };

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (tool === 'draw-wall') {
        const L = live.current;
        // type a length (mm) and press Enter to place the next corner that far along
        if (/^[0-9]$/.test(e.key)) { L.typed = (L.typed + e.key).slice(0, 6); setTyped(L.typed); e.preventDefault(); return; }
        if (e.key === 'Backspace' && L.typed) { L.typed = L.typed.slice(0, -1); setTyped(L.typed); e.preventDefault(); return; }
        if (e.key === 'Enter') {
          e.preventDefault();
          const last = L.draw[L.draw.length - 1];
          if (L.typed && last && L.cursor) {
            const len = parseInt(L.typed, 10);
            let dir = sub(L.cursor, last);
            if (Math.abs(dir.x) > Math.abs(dir.y) * 2) dir = { x: Math.sign(dir.x) || 1, y: 0 };
            else if (Math.abs(dir.y) > Math.abs(dir.x) * 2) dir = { x: 0, y: Math.sign(dir.y) || 1 };
            const d = norm(dir);
            L.draw = [...L.draw, { x: Math.round(last.x + d.x * len), y: Math.round(last.y + d.y * len) }];
            L.typed = '';
            setDraw(L.draw);
            setTyped('');
          } else { finishWalls(L.draw); L.draw = []; }
          return;
        }
        if (e.key === 'Escape') { finishWalls(L.draw); L.draw = []; set({ tool: 'select' }); return; }
      }
      if (e.key === 'Escape') { setDraw([]); setCalib([]); setArea(null); setRoom(null); set({ tool: 'select', placing: undefined }); }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [set, tool]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const dn = (e: KeyboardEvent) => { if (e.code === 'Space' && (e.target as HTMLElement)?.tagName !== 'INPUT') space.current = true; };
    const up = (e: KeyboardEvent) => { if (e.code === 'Space') space.current = false; };
    window.addEventListener('keydown', dn);
    window.addEventListener('keyup', up);
    return () => { window.removeEventListener('keydown', dn); window.removeEventListener('keyup', up); };
  }, []);

  // leaving the wall tool keeps what was drawn
  useEffect(() => {
    if (tool !== 'draw-wall' && draw.length >= 2 && tool !== 'draw-room') finishWalls(draw);
    if (tool !== 'draw-wall' && tool !== 'draw-room') setDraw([]);
    setCursor(null);
  }, [tool]); // eslint-disable-line react-hooks/exhaustive-deps

  // ----- derived drawing data
  const wallRects = useMemo(() => solidWallRects(layout), [layout]);
  const selectedItem = selection?.type === 'item' ? layout.items.find((i) => i.id === selection.id) : undefined;
  const clearances = useMemo(() => {
    if (!selectedItem || selectedItem.kind === 'turning-space') return [];
    const polys = [...wallRects, ...layout.items.filter((i) => i.id !== selectedItem.id && itemBlocks(i.kind) && i.kind !== 'grab-rail').map(itemCorners)];
    const out: { a: Vec2; b: Vec2; d: number }[] = [];
    const hw = selectedItem.w / 2, hd = selectedItem.d / 2;
    for (const [lx, ly, dx, dy] of [[hw, 0, 1, 0], [-hw, 0, -1, 0], [0, hd, 0, 1], [0, -hd, 0, -1]]) {
      const a = itemToPlan(selectedItem, { x: lx, y: ly });
      const dir = rotate({ x: dx, y: dy }, selectedItem.rotation);
      const d = rayCast(a, dir, polys);
      if (d < 4000 && d > 5) out.push({ a, b: add(a, mul(dir, d)), d: Math.round(d) });
    }
    return out;
  }, [selectedItem, wallRects, layout.items]);

  const C = chairOf(settings);
  const route = settings.type !== 'imported' ? built.route : undefined;
  const prints = useMemo(() => {
    if (!route || !settings.showSweptPath) return [];
    const out: { poly: Vec2[]; hit: boolean }[] = [];
    let last = -1e9;
    for (const s of route.samples) {
      if (s.dist - last < 200) continue;
      last = s.dist;
      out.push({ poly: chairFootprint(s, C.width, C.length), hit: !!s.hit });
    }
    return out;
  }, [route, settings.showSweptPath, C.width, C.length]);

  const startTip = add(layout.start, mul(dirOfHeading(layout.start.heading), 450));
  const bg = layout.background;
  const layoutNotes = notes.filter((n) => n.layout === layoutKey && n.pin);

  const doorSymbol = (o: Opening, w: Wall) => {
    const d = wallDir(w);
    const n = mul(wallNormal(w), o.swingSide);
    const s = wallPoint(w, o.offset - o.width / 2);
    const e = wallPoint(w, o.offset + o.width / 2);
    const sel = selection?.type === 'opening' && selection.id === o.id;
    const common = { onPointerDown: (ev: React.PointerEvent) => { if (tool !== 'select') return; set({ selection: { type: 'opening', id: o.id } }); startDrag(ev, { kind: 'opening', id: o.id }); } };
    const thick = w.thickness;
    const gap = [add(s, mul(wallNormal(w), thick / 2)), add(e, mul(wallNormal(w), thick / 2)), add(e, mul(wallNormal(w), -thick / 2)), add(s, mul(wallNormal(w), -thick / 2))];
    const mid = wallPoint(w, o.offset);
    const lbl = add(mid, mul(n, -thick / 2 - fs * 1.1));
    if (o.kind === 'window') {
      return (
        <g key={o.id} {...common} className={`opening ${sel ? 'selected' : ''}`}>
          <polygon points={pts(gap)} className="window-gap" />
          <line x1={s.x} y1={s.y} x2={e.x} y2={e.y} className="window-line" />
        </g>
      );
    }
    const hinge = o.hinge === 'start' ? s : e;
    const other = o.hinge === 'start' ? e : s;
    const leaf = o.width - 60;
    const openTip = add(hinge, mul(n, leaf));
    const closedTip = add(hinge, mul(norm(sub(other, hinge)), leaf));
    const v1 = sub(openTip, hinge), v2 = sub(closedTip, hinge);
    const sweep = v1.x * v2.y - v1.y * v2.x > 0 ? 1 : 0;
    void d;
    return (
      <g key={o.id} {...common} className={`opening ${sel ? 'selected' : ''}`}>
        <polygon points={pts(gap)} className="door-gap" />
        {o.kind === 'door' && (
          <>
            <line x1={hinge.x} y1={hinge.y} x2={openTip.x} y2={openTip.y} className="door-leaf" />
            <path d={`M ${openTip.x} ${openTip.y} A ${leaf} ${leaf} 0 0 ${sweep} ${closedTip.x} ${closedTip.y}`} className="door-arc" />
          </>
        )}
        {o.kind === 'sliding-door' && <line x1={s.x} y1={s.y} x2={e.x} y2={e.y} className="door-leaf" transform={`translate(${n.x * 40} ${n.y * 40})`} />}
        {(sel || (labels && o.width > fs * 5)) && (
          <text x={lbl.x} y={lbl.y} fontSize={fs * 0.8} className="dim-label" textAnchor="middle">
            {o.kind === 'opening' ? `${o.width} opening` : `~${clearOpening(o)} clear`}
          </text>
        )}
      </g>
    );
  };

  const cursorCls = tool === 'select' ? (drag?.kind === 'pan' ? 'grabbing' : '') : 'crosshair';

  return (
    <div className="plan-wrap" ref={wrapRef}>
      <svg
        ref={svgRef}
        className={`plan ${cursorCls}`}
        viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`}
        preserveAspectRatio="xMidYMid meet"
        onWheel={onWheel}
        onPointerDown={onBgDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        onContextMenu={(e) => e.preventDefault()}
        role="application"
        aria-label="Floor plan editor. Drag furniture, walls and doors to change the layout."
      >
        <defs>
          <pattern id="grid" width="500" height="500" patternUnits="userSpaceOnUse">
            <path d="M 500 0 L 0 0 0 500" fill="none" stroke="#dde2e6" strokeWidth={vb.w / 1200} />
          </pattern>
        </defs>
        <rect x={vb.x - vb.w} y={vb.y - vb.h} width={vb.w * 3} height={vb.h * 3} fill="url(#grid)" />
        {bg && <image href={bg.dataUrl} x={bg.x} y={bg.y} width={bg.pxWidth * bg.scale} height={bg.pxHeight * bg.scale} opacity={bg.opacity} preserveAspectRatio="none" pointerEvents="none" />}

        {/* floor fill */}
        {layout.walls.length > 2 && (layout.walls.every((w, i) => dist(w.b, layout.walls[(i + 1) % layout.walls.length].a) < 2)
          ? <polygon points={pts(layout.walls.map((w) => w.a))} className={`floor-fill ${bg ? 'over-plan' : ''}`} pointerEvents="none" />
          : (() => { const b = layoutBounds({ ...layout, items: [] }); return <rect x={b.minX} y={b.minY} width={b.maxX - b.minX} height={b.maxY - b.minY} className={`floor-fill ${bg ? 'over-plan' : ''}`} pointerEvents="none" />; })())}

        {/* rooms with their own floor (a light tint), and the selected room */}
        {rooms.map((r) => {
          const sel = selection?.type === 'label' && selection.id === r.label.id;
          const f = r.label.finish;
          const tint = f?.floor || f?.floorColour ? f.floorColour ?? FLOOR_TINT[f.floor ?? layout.floor] : null;
          if (!tint && !sel) return null;
          return <rect key={r.label.id} x={r.rect.x0} y={r.rect.y0} width={r.rect.x1 - r.rect.x0} height={r.rect.y1 - r.rect.y0} className={`room-fill ${sel ? 'selected' : ''}`} style={tint ? { fill: tint } : undefined} pointerEvents="none" />;
        })}

        {/* swept path */}
        {prints.map((p, i) => <polygon key={i} points={pts(p.poly)} className={`swept ${p.hit ? 'hit' : ''}`} pointerEvents="none" />)}
        {route && <polyline points={pts(route.samples.filter((_, i) => i % 4 === 0))} className="route" pointerEvents="none" />}
        {built.parking && <polygon points={pts(chairFootprint(built.parking, C.width, C.length))} className="parking" pointerEvents="none" />}

        {/* items (ground surfaces underneath everything else) */}
        {[...layout.items].sort((a, b) => Number(b.kind === 'surface' || b.kind === 'car-space') - Number(a.kind === 'surface' || a.kind === 'car-space')).map((it) => {
          const sel = selection?.type === 'item' && selection.id === it.id;
          return (
            <g
              key={it.id}
              transform={`translate(${it.x} ${it.y}) rotate(${it.rotation})`}
              className={`item-g ${sel ? 'selected' : ''} ${it.id === built.target?.id ? 'target' : ''}`}
              onPointerDown={(e) => {
                if (tool !== 'select') return;
                set({ selection: { type: 'item', id: it.id } });
                const p = toPlan(e);
                startDrag(e, { kind: 'item', id: it.id, offset: sub(p, { x: it.x, y: it.y }) });
              }}
            >
              <ItemSymbol it={it} fs={fs} />
            </g>
          );
        })}
        {layout.items.map((it) => {
          const sel = selection?.type === 'item' && selection.id === it.id;
          if (it.kind === 'turning-space' || it.kind === 'grab-rail' || it.kind === 'grab-rail-l' || it.kind === 'fence' || it.kind === 'gate' || ((it.kind === 'ramp' || it.kind === 'car-space') && !sel) || (!labels && !sel)) return null;
          // names only where they fit inside the item (the selected item always shows its name)
          const text = itemLabel(it.kind, it.label);
          const across = Math.abs(Math.cos((it.rotation * Math.PI) / 180)) > 0.5 ? it.w : it.d;
          let size = fs * 0.9;
          if (text.length * size * 0.56 > across * 1.05) size = fs * 0.7;
          if (text.length * size * 0.56 > across * 1.05 && !sel) return null;
          return (
            <text key={`l${it.id}`} x={it.x} y={it.y + size * 0.38} fontSize={size} className="item-label" pointerEvents="none">{text}</text>
          );
        })}

        {/* walls */}
        {wallRects.map((r, i) => <polygon key={i} points={pts(r)} className="wall-solid" pointerEvents="none" />)}
        {layout.walls.map((w) => {
          const sel = selection?.type === 'wall' && selection.id === w.id;
          const n = wallNormal(w);
          const L = wallLength(w);
          const mid = wallPoint(w, L / 2);
          const lbl = add(mid, mul(n, w.thickness / 2 + fs * 1.3));
          return (
            <g key={w.id}>
              <line
                x1={w.a.x} y1={w.a.y} x2={w.b.x} y2={w.b.y}
                className={`wall-hit ${sel ? 'selected' : ''}`}
                style={{ cursor: tool === 'select' ? (Math.abs(w.b.x - w.a.x) >= Math.abs(w.b.y - w.a.y) ? 'ns-resize' : 'ew-resize') : undefined }}
                strokeWidth={Math.max(w.thickness, vb.w / 90)}
                onPointerDown={(e) => {
                  if (tool !== 'select') return;
                  const p = toPlan(e);
                  startDrag(e, null);
                  checkpoint(); // so the whole move is one undo step
                  // walls meeting this one in the middle become joints, so only this room's stretch moves
                  updateLayout((l) => splitAtJunctions(l), { commit: false, key: layoutKey });
                  const l = useStore.getState().project.layouts[layoutKey];
                  const piece = nearestWall(l, p)?.wall ?? w;
                  set({ selection: { type: 'wall', id: piece.id } });
                  setDrag({ kind: 'wall', id: piece.id, start: p, d: beginWallDrag(l, piece.id), n: wallNormal(piece) });
                }}
              />
              {(sel || (labels && L > fs * 12)) && (
                <text x={lbl.x} y={lbl.y} fontSize={fs * 0.8} className="dim-label" textAnchor="middle" pointerEvents="none">
                  {Math.round(L - w.thickness)}
                </text>
              )}
            </g>
          );
        })}
        {layout.openings.map((o) => {
          const w = layout.walls.find((x) => x.id === o.wallId);
          return w ? doorSymbol(o, w) : null;
        })}

        {/* room names */}
        {(layout.labels ?? []).map((lb) => {
          const sel = selection?.type === 'label' && selection.id === lb.id;
          if (!labels && !sel) return null;
          return (
            <text
              key={lb.id} x={lb.x} y={lb.y} fontSize={fs * 1.15} textAnchor="middle" className={`room-name ${sel ? 'selected' : ''}`}
              onPointerDown={(e) => { if (tool !== 'select') return; set({ selection: { type: 'label', id: lb.id } }); startDrag(e, { kind: 'label', id: lb.id, offset: sub(toPlan(e), lb) }); }}
              onDoubleClick={() => askValue('Rename', 'Name', lb.text, 'Rename').then((t) => { if (t !== null && t !== undefined) updateLayout((l) => { const x = l.labels?.find((q) => q.id === lb.id); if (x) x.text = t.trim() || x.text; }, { key: layoutKey }); })}
            >
              {lb.text}
            </text>
          );
        })}

        {/* corner handles of the selected wall */}
        {selection?.type === 'wall' && tool === 'select' && (() => {
          const w = layout.walls.find((x) => x.id === selection.id);
          if (!w) return null;
          return [w.a, w.b].map((c, i) => (
            <rect
              key={i} x={c.x - fs * 0.45} y={c.y - fs * 0.45} width={fs * 0.9} height={fs * 0.9} className="corner-handle"
              onPointerDown={(e) => { startDrag(e, { kind: 'corner', at: { ...c }, other: i === 0 ? { ...w.b } : { ...w.a } }); }}
            >
              <title>Drag this corner. Every wall meeting here follows. (Alt: free angle)</title>
            </rect>
          ));
        })()}

        {/* pushing / pulling a wall: the rooms either side with their sizes, and how far it has moved */}
        {drag?.kind === 'wall' && (() => {
          const w = layout.walls.find((x) => x.id === drag.id);
          const w0 = drag.d.orig.find((x) => x.id === drag.id);
          if (!w || !w0) return null;
          const horiz = Math.abs(w.b.x - w.a.x) >= Math.abs(w.b.y - w.a.y);
          const pos = horiz ? (w.a.y + w.b.y) / 2 : (w.a.x + w.b.x) / 2;
          const lo = Math.min(horiz ? w.a.x : w.a.y, horiz ? w.b.x : w.b.y), hi = Math.max(horiz ? w.a.x : w.a.y, horiz ? w.b.x : w.b.y);
          const moved = Math.round((w.a.x - w0.a.x) * drag.n.x + (w.a.y - w0.a.y) * drag.n.y);
          const mid = wallPoint(w, wallLength(w) / 2);
          const side = rooms.filter((r) => {
            const R = r.rect;
            const near = horiz ? Math.min(Math.abs(R.y0 - pos), Math.abs(R.y1 - pos)) : Math.min(Math.abs(R.x0 - pos), Math.abs(R.x1 - pos));
            const overlap = horiz ? Math.min(R.x1, hi) - Math.max(R.x0, lo) : Math.min(R.y1, hi) - Math.max(R.y0, lo);
            return near < w.thickness / 2 + 40 && overlap > 200;
          });
          return (
            <g pointerEvents="none">
              {side.map((r) => {
                // each room's new size, written just on its own side of the wall
                const R = r.rect, cx = (R.x0 + R.x1) / 2, cy = (R.y0 + R.y1) / 2;
                const before = horiz ? cy < pos : cx < pos;
                const off = w.thickness / 2 + fs * 0.6;
                const tx = horiz ? mid.x : pos + (before ? -off : off), ty = horiz ? pos + (before ? -off : off + fs * 0.8) : mid.y + fs * 2.6;
                return (
                  <g key={r.label.id}>
                    <rect x={R.x0} y={R.y0} width={R.x1 - R.x0} height={R.y1 - R.y0} className="room-live" />
                    <text x={tx} y={ty} fontSize={fs * 0.85} textAnchor={horiz ? 'middle' : before ? 'end' : 'start'} className="room-live-text">{Math.round(R.x1 - R.x0)} × {Math.round(R.y1 - R.y0)}</text>
                  </g>
                );
              })}
              <g transform={`translate(${mid.x + drag.n.x * fs * 2.2} ${mid.y + drag.n.y * fs * 2.2})`}>
                <rect x={-fs * 2.6} y={-fs * 0.8} width={fs * 5.2} height={fs * 1.4} rx={fs * 0.3} className="fit-note ok" style={{ fill: '#1565c0' }} />
                <text y={fs * 0.2} fontSize={fs * 0.85} textAnchor="middle" className="fit-text">{horiz ? '↕' : '↔'} {Math.abs(moved)} mm</text>
              </g>
            </g>
          );
        })()}

        {/* how well the selected item fits: always while it is being dragged, otherwise only problems */}
        {panel === 'room' && selection?.type === 'item' && (() => {
          const it = layout.items.find((i) => i.id === selection.id);
          return it ? <FitMark layout={layout} it={it} fs={fs} show={drag?.kind === 'item' ? 'always' : 'problems'} /> : null;
        })()}

        {/* clearance dimensions for the selected item */}
        {clearances.map((c, i) => {
          const m = mul(add(c.a, c.b), 0.5);
          return (
            <g key={i} pointerEvents="none">
              <line x1={c.a.x} y1={c.a.y} x2={c.b.x} y2={c.b.y} className="clear-line" />
              <rect x={m.x - fs * 1.6} y={m.y - fs * 0.6} width={fs * 3.2} height={fs * 1.2} rx={fs * 0.3} className="clear-bg" />
              <text x={m.x} y={m.y + fs * 0.35} fontSize={fs * 0.85} className="clear-text" textAnchor="middle">{c.d}</text>
            </g>
          );
        })}

        {/* clearance guides: turning circles in each room, and doorways too narrow for the chair */}
        {settings.showClearances !== false && clearances2.map((c, i) => c.kind === 'turn' ? (
          <g key={`cl${i}`} pointerEvents="none" className={`cl-turn ${c.status}`}>
            <circle cx={c.at.x} cy={c.at.y} r={c.need / 2} />
            {c.status !== 'ok' && <text x={c.at.x} y={c.at.y + fs * 0.3} fontSize={fs * 0.75} textAnchor="middle">⌀{c.max}</text>}
          </g>
        ) : c.status !== 'ok' ? (
          <g key={`cl${i}`} pointerEvents="none" className={`cl-door ${c.status}`}>
            <circle cx={c.at.x} cy={c.at.y} r={fs * 0.9} />
            <text x={c.at.x} y={c.at.y + fs * 0.35} fontSize={fs} textAnchor="middle">!</text>
          </g>
        ) : null)}
        {/* contacts */}
        {route?.contacts.map((c, i) => <circle key={i} cx={c.at.x} cy={c.at.y} r={220} className="contact" pointerEvents="none" />)}

        {settings.type !== 'imported' && <LiveChair layoutKey={layoutKey} />}

        {/* start / end markers */}
        <g className="marker start" onPointerDown={(e) => { if (tool !== 'select') return; set({ selection: { type: 'start' } }); startDrag(e, { kind: 'start', offset: sub(toPlan(e), layout.start) }); }}>
          <circle cx={layout.start.x} cy={layout.start.y} r={fs * 1.2} />
          <line x1={layout.start.x} y1={layout.start.y} x2={startTip.x} y2={startTip.y} />
          <text x={layout.start.x} y={layout.start.y + fs * 0.35} fontSize={fs * 0.9} textAnchor="middle">S</text>
        </g>
        {settings.type === 'navigate' && (
          <g className="marker end" onPointerDown={(e) => { if (tool !== 'select') return; set({ selection: { type: 'end' } }); startDrag(e, { kind: 'end', offset: sub(toPlan(e), layout.end) }); }}>
            <circle cx={layout.end.x} cy={layout.end.y} r={fs * 1.2} />
            <text x={layout.end.x} y={layout.end.y + fs * 0.35} fontSize={fs * 0.9} textAnchor="middle">E</text>
          </g>
        )}

        {/* note pins */}
        {layoutNotes.map((n) => (
          <g key={n.id} className={`pin ${n.category}`} pointerEvents="none">
            <circle cx={n.pin!.x} cy={n.pin!.y} r={fs * 0.9} />
            <text x={n.pin!.x} y={n.pin!.y + fs * 0.3} fontSize={fs * 0.8} textAnchor="middle">{notes.indexOf(n) + 1}</text>
          </g>
        ))}

        {/* drawing tool preview */}
        {tool === 'draw-room' && draw.length > 0 && (
          <g pointerEvents="none">
            <polyline points={pts(cursor ? [...draw, cursor] : draw)} className="draw-line" />
            {draw.map((p, i) => <circle key={i} cx={p.x} cy={p.y} r={fs * 0.4} className="draw-pt" />)}
            {cursor && (
              <text x={cursor.x + fs} y={cursor.y - fs} fontSize={fs} className="dim-label">
                {Math.round(dist(cursor, draw[draw.length - 1]))} mm
              </text>
            )}
          </g>
        )}
        {tool === 'draw-wall' && (
          <g pointerEvents="none">
            {draw.length > 0 && <polyline points={pts(cursor ? [...draw, cursor] : draw)} className="draw-line" />}
            {draw.map((p, i) => <circle key={i} cx={p.x} cy={p.y} r={fs * 0.4} className="draw-pt" />)}
            {cursor && <circle cx={cursor.x} cy={cursor.y} r={fs * 0.35} className={`snap-pt ${live.current.cursorThick >= 0 ? 'on-plan' : ''}`} />}
            {cursor && draw.length > 0 && (
              <text x={cursor.x + fs} y={cursor.y - fs} fontSize={fs} className="dim-label">
                {typed ? `${typed} mm ⏎` : `${Math.round(dist(cursor, draw[draw.length - 1]))} mm`}
              </text>
            )}
          </g>
        )}
        {tool === 'place' && cursor && (() => {
          const pv = previewAt(layoutKey, cursor);
          if (pv.item) return (
            <>
              <g pointerEvents="none" opacity={0.55} transform={`translate(${pv.item.x} ${pv.item.y}) rotate(${pv.item.rotation})`}><ItemSymbol it={pv.item} fs={fs} /></g>
              <FitMark layout={layout} it={{ ...pv.item, id: '__preview' }} fs={fs} show="always" />
            </>
          );
          if (pv.opening) {
            const w = layout.walls.find((x) => x.id === pv.opening!.wallId);
            if (!w) return null;
            const a = wallPoint(w, pv.opening.offset - pv.opening.width / 2), b = wallPoint(w, pv.opening.offset + pv.opening.width / 2);
            return <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} className="place-opening" pointerEvents="none" />;
          }
          // paint: show what a click would change (a side of a wall, or the room)
          const pl = useStore.getState().placing;
          if (pl?.what === 'paint') {
            const nw = nearestWall(layout, cursor);
            if (pl.target === 'wall' && !fillHeld() && nw && nw.distance < nw.wall.thickness / 2 + 250) {
              const n = wallNormal(nw.wall), s = (cursor.x - nw.point.x) * n.x + (cursor.y - nw.point.y) * n.y >= 0 ? 1 : -1;
              const o = mul(n, s * (nw.wall.thickness / 2 + 30));
              return <line x1={nw.wall.a.x + o.x} y1={nw.wall.a.y + o.y} x2={nw.wall.b.x + o.x} y2={nw.wall.b.y + o.y} className="paint-face" style={{ stroke: pl.colour }} pointerEvents="none" />;
            }
            const r = pl.target === 'floor' && fillHeld() ? null : roomAt(rooms, cursor);
            if (r) return <rect x={r.rect.x0} y={r.rect.y0} width={r.rect.x1 - r.rect.x0} height={r.rect.y1 - r.rect.y0} className="paint-room" style={{ fill: pl.colour ?? undefined }} pointerEvents="none" />;
            return null;
          }
          return <circle cx={cursor.x} cy={cursor.y} r={fs * 0.5} className="snap-pt" pointerEvents="none" />;
        })()}
        {tool === 'add-room' && cursor && !room && <circle cx={cursor.x} cy={cursor.y} r={fs * 0.35} className="snap-pt" pointerEvents="none" />}
        {surf && <rect x={Math.min(surf.a.x, surf.b.x)} y={Math.min(surf.a.y, surf.b.y)} width={Math.abs(surf.a.x - surf.b.x)} height={Math.abs(surf.a.y - surf.b.y)} className="room-preview" pointerEvents="none" />}
        {room && (
          <g pointerEvents="none">
            <rect x={Math.min(room.a.x, room.b.x)} y={Math.min(room.a.y, room.b.y)} width={Math.abs(room.a.x - room.b.x)} height={Math.abs(room.a.y - room.b.y)} className="room-preview" />
            <text x={(room.a.x + room.b.x) / 2} y={(room.a.y + room.b.y) / 2} fontSize={fs * 1.1} className="dim-label" textAnchor="middle">
              {Math.abs(Math.round(room.b.x - room.a.x)) - 110} × {Math.abs(Math.round(room.b.y - room.a.y)) - 110} mm inside
            </text>
          </g>
        )}
        {tool === 'split-wall' && cursor && (() => {
          const nw = nearestWall(layout, cursor);
          if (!nw || nw.distance > Math.max(nw.wall.thickness, vb.w / 60)) return null;
          const n = wallNormal(nw.wall);
          const a = add(nw.point, mul(n, nw.wall.thickness)), b = add(nw.point, mul(n, -nw.wall.thickness));
          return <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} className="split-line" pointerEvents="none" />;
        })()}
        {area && <rect x={Math.min(area.a.x, area.b.x)} y={Math.min(area.a.y, area.b.y)} width={Math.abs(area.a.x - area.b.x)} height={Math.abs(area.a.y - area.b.y)} className="detect-area" pointerEvents="none" />}
        {detection && (
          <g pointerEvents="none" className="proposal">
            {detection.walls.map((w) => <line key={w.id} x1={w.a.x} y1={w.a.y} x2={w.b.x} y2={w.b.y} className="prop-wall" strokeWidth={Math.max(w.thickness, vb.w / 300)} />)}
            {detection.openings.map((o) => {
              const w = detection.walls.find((x) => x.id === o.wallId);
              if (!w) return null;
              const s = wallPoint(w, o.offset - o.width / 2), e = wallPoint(w, o.offset + o.width / 2);
              return <line key={o.id} x1={s.x} y1={s.y} x2={e.x} y2={e.y} className={`prop-open ${o.kind}`} strokeWidth={Math.max(w.thickness * 2.2, vb.w / 160)} />;
            })}
          </g>
        )}
        {tool === 'calibrate' && calib.map((p, i) => <circle key={i} cx={p.x} cy={p.y} r={fs * 0.5} className="draw-pt" />)}
        {tool === 'calibrate' && calib.length === 1 && cursor && (
          <g pointerEvents="none">
            <line x1={calib[0].x} y1={calib[0].y} x2={cursor.x} y2={cursor.y} className="draw-line" />
            <text x={(cursor.x + calib[0].x) / 2} y={(cursor.y + calib[0].y) / 2 - fs * 0.8} fontSize={fs} textAnchor="middle" className="dim-label">{Math.round(dist(cursor, calib[0]))} mm at the current scale</text>
          </g>
        )}
      </svg>

      {false && <div className="plan-edit-tools" role="toolbar" aria-label="Plan tools">
        {([['select', 'Select', 'Select and move things', '↖'], ['draw-wall', 'Walls', 'Draw new walls', '✎'], ['add-room', 'Room', 'Add a room', '▭'], ['split-wall', 'Split', 'Split a wall so part of it can move', '✂'], ['add-label', 'Name', 'Write a room name on the plan', 'T']] as const).map(([t, label, title, icon]) => (
          <button key={t} className={tool === t ? 'on' : ''} onClick={() => set({ tool: t, selection: t === 'select' ? selection : null })} title={title} aria-label={title}>
            <span aria-hidden>{icon}</span> {label}
          </button>
        ))}
      </div>}
      <div className="plan-tools">
        <button onClick={() => setVb((v) => ({ x: v.x + v.w * 0.1, y: v.y + v.h * 0.1, w: v.w * 0.8, h: v.h * 0.8 }))} aria-label="Zoom in">＋</button>
        <button onClick={() => setVb((v) => ({ x: v.x - v.w * 0.125, y: v.y - v.h * 0.125, w: v.w * 1.25, h: v.h * 1.25 }))} aria-label="Zoom out">－</button>
        <button onClick={fit}>Fit</button>
      </div>
      {detecting && <div className="tool-banner">Finding walls…</div>}
      {detection && <div className="tool-banner review">Check the walls found, then choose “Use these walls”.</div>}
      {!detection && layout.unverified && tool === 'select' && <div className="verify-flag">Measurements not checked</div>}
      {tool !== 'select' && (
        <div className="tool-banner">
          {tool === 'draw-room' && 'Click each corner; click the first again to finish'}
          {tool === 'draw-wall' && (draw.length === 0
            ? 'Click where the wall starts'
            : 'Next corner, or type a length + Enter · Esc to finish')}
          {tool === 'move-plan' && 'Drag to line up the plan'}
          {tool === 'add-room' && 'Drag from corner to corner'}
          {tool === 'split-wall' && 'Click a wall to split it'}
          {tool === 'add-label' && 'Click to place the name'}
          {tool === 'place' && <PlaceHint />}
          {tool === 'calibrate' && (calib.length === 0
            ? 'Scale: click one end of a known measurement'
            : 'Now click the other end')}
          {tool === 'pin-note' && 'Click to pin the note'}
          {tool === 'detect-area' && !detecting && 'Drag a box around the area'}
        </div>
      )}
      <div className="plan-legend">
        <span><i className="lg route" /> route</span>
        {settings.showSweptPath && <span><i className="lg swept" /> chair space</span>}
        <span><i className="lg contact" /> contact</span>
      </div>
    </div>
  );
};

const PlaceHint = () => {
  const pl = useStore((s) => s.placing);
  if (!pl) return null;
  return <>{pl.what === 'opening' ? `Click a wall to add the ${pl.label.toLowerCase()}` : pl.what === 'template' ? 'Click inside the bathroom' : pl.what === 'paint' ? (pl.target === 'wall' ? 'Click a wall to paint that side · Shift-click: whole room · Esc to finish' : 'Click a room for its floor · Shift-click: whole house · Esc to finish') : `Click to place · R or , . to turn · hold Alt to place freely · Esc to cancel`}</>;
};
