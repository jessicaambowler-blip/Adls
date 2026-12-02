import { itemLabel } from './catalogue';
import { biggestCircle, type Status } from './clearance';
import { roomsOf } from './finishes';
import { itemCorners, polygonsOverlap, segmentRect, solidWallRects, wallPoint } from './geometry';
import { obstaclesOf } from './pathfinding';
import type { Item, ItemKind, Layout } from './types';

// Live feedback while placing or moving something (green / amber / red under the item):
//  red   – it physically clashes with a wall or another item at the same height, or it takes away
//          the last space big enough to turn the wheelchair in a room;
//  amber – it stands in front of a doorway, or makes a room's turning space tight;
//  green – none of these.

export interface PlacementCheck { status: Status; note: string }

/** Things that are drawn on the floor or are areas rather than objects: they never clash. */
const FLAT = new Set<ItemKind>(['rug', 'surface', 'car-space', 'shower', 'step', 'ramp', 'turning-space', 'patio', 'ceiling-fan', 'imported']);
/** Pairs that are meant to go together (a frame around the toilet, a commode over it…). */
const TOGETHER: [ItemKind, ItemKind][] = [
  ['toilet-frame', 'toilet'], ['shower-commode', 'toilet'], ['mobile-hoist', 'bed-queen'], ['mobile-hoist', 'bed-single'],
  ['mobile-hoist', 'bed-adjustable'], ['table-lamp', 'bedside-table'], ['table-lamp', 'hall-table'], ['table-lamp', 'desk'],
  ['dining-chair', 'dining-table'], ['dining-chair', 'desk'], ['curtains', 'blind'],
];
const together = (a: ItemKind, b: ItemKind) => TOGETHER.some(([x, y]) => (x === a && y === b) || (x === b && y === a));

/** The item's footprint pulled in a little, so things standing flush against each other don't count. */
const inset = (it: Item, by = 15) => itemCorners({ ...it, w: Math.max(1, it.w - by * 2), d: Math.max(1, it.d - by * 2) });
const span = (it: Item) => [it.elevation ?? 0, (it.elevation ?? 0) + it.h] as const;
const bbox = (pts: { x: number; y: number }[]) => ({
  x0: Math.min(...pts.map((p) => p.x)), x1: Math.max(...pts.map((p) => p.x)),
  y0: Math.min(...pts.map((p) => p.y)), y1: Math.max(...pts.map((p) => p.y)),
});

// turning space without the item, per room – kept while the same item is being moved around
const before = new Map<string, number>();
const roomKey = (l: Layout, id: string, r: { x0: number; x1: number; y0: number; y1: number }) =>
  `${id}|${r.x0},${r.x1},${r.y0},${r.y1}|${l.walls.length}|${l.items.filter((i) => i.id !== id).map((i) => `${i.x},${i.y},${i.rotation},${i.w},${i.d}`).join(';')}`;

/**
 * How well `it` fits where it is in `l` (`l` may or may not already contain it).
 * `chair` is the wheelchair being planned for.
 */
export const placementCheck = (l: Layout, it: Item, chair: { width: number; turn: number }): PlacementCheck => {
  if (FLAT.has(it.kind)) return { status: 'ok', note: '' };
  const name = itemLabel(it.kind, it.label);
  const mine = inset(it);
  const [lo, hi] = span(it);

  // 1. clashes
  if (lo < 2400 && solidWallRects(l).some((r) => polygonsOverlap(mine, r))) return { status: 'no', note: `${name} goes into a wall` };
  for (const o of l.items) {
    if (o.id === it.id || FLAT.has(o.kind) || together(it.kind, o.kind)) continue;
    const [a, b] = span(o);
    if (lo >= b - 20 || a >= hi - 20) continue; // one above the other
    if (polygonsOverlap(mine, inset(o))) return { status: 'no', note: `Overlaps the ${itemLabel(o.kind, o.label).toLowerCase()}` };
  }

  const blocks = obstaclesOf({ ...l, walls: [], openings: [], items: [it] }).length > 0;
  if (!blocks) return { status: 'ok', note: '' };

  // 2. turning space in the room(s) it is in
  const others = { ...l, items: l.items.filter((o) => o.id !== it.id) };
  const withIt = { ...l, items: [...others.items, it] };
  const box = bbox(mine);
  let worst: PlacementCheck = { status: 'ok', note: '' };
  for (const room of roomsOf(withIt)) {
    if (/hall/i.test(room.label.text)) continue;
    const r = room.rect;
    if (box.x1 < r.x0 || box.x0 > r.x1 || box.y1 < r.y0 || box.y0 > r.y1) continue;
    const k = roomKey(others, it.id, r);
    let was = before.get(k);
    if (was === undefined) {
      if (before.size > 200) before.clear();
      was = biggestCircle(obstaclesOf(others).map((o) => o.poly), r).diameter;
      before.set(k, was);
    }
    const now = biggestCircle(obstaclesOf(withIt).map((o) => o.poly), r).diameter;
    const st = (d: number): Status => (d >= chair.turn ? 'ok' : d >= chair.turn - 200 ? 'tight' : 'no');
    if (now >= was || st(now) === st(was)) continue;
    const s = st(now) === 'no' ? 'no' : 'tight';
    const note = `${room.label.text}: turning space ⌀${was} → ⌀${now} mm (needs ⌀${chair.turn})`;
    if (s === 'no' || worst.status === 'ok') worst = { status: s, note };
  }
  if (worst.status !== 'ok') return worst;

  // 3. standing in front of a doorway
  for (const o of l.openings) {
    if (o.kind === 'window') continue;
    const w = l.walls.find((x) => x.id === o.wallId);
    if (!w) continue;
    const a = wallPoint(w, o.offset - o.width / 2 + 40), b = wallPoint(w, o.offset + o.width / 2 - 40);
    const zone = segmentRect(a, b, w.thickness + 2 * Math.max(500, chair.width));
    if (polygonsOverlap(mine, zone)) return { status: 'tight', note: `In the way of a doorway` };
  }
  return { status: 'ok', note: '' };
};
