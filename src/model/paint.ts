import { roomAt, roomsOf, wallFace } from './finishes';
import { nearestWall, wallNormal, wallPoint, wallLength } from './geometry';
import { isInside } from './ground';
import type { FloorFinish, Layout, Vec2 } from './types';

// The paint tool: click a wall to paint that side of it, click inside a room (or Shift-click) to paint
// all of that room's walls. For floors, a click does the room and Shift-click the whole house.
// Changes the layout in place and says what it did.

export const paintWalls = (l: Layout, p: Vec2, colour: string, wholeRoom: boolean): string => {
  const rooms = roomsOf(l);
  const nw = nearestWall(l, p);
  if (!wholeRoom && nw && nw.distance < nw.wall.thickness / 2 + 250) {
    const w = nw.wall, n = wallNormal(w);
    const side: 0 | 1 = (p.x - nw.point.x) * n.x + (p.y - nw.point.y) * n.y >= 0 ? 0 : 1;
    const paint: [string | null, string | null] = [...(w.paint ?? [null, null])] as [string | null, string | null];
    paint[side] = colour;
    w.paint = paint;
    return '';
  }
  const room = roomAt(rooms, p);
  if (room) {
    room.label.finish = { ...room.label.finish, wallColour: colour };
    // faces painted one by one in this room take the new colour too
    for (const w of l.walls) {
      if (!w.paint) continue;
      const mid = wallPoint(w, wallLength(w) / 2);
      for (const side of [0, 1] as const) if (w.paint[side] && wallFace(l, rooms, w, side, mid).room?.label.id === room.label.id) w.paint[side] = null;
    }
    return `Painted the walls of ${room.label.text}`;
  }
  if (isInside(l, p)) { l.wallColor = colour; return 'Painted the walls of the whole house'; }
  return 'Click on a wall, or inside a room';
};

export const paintFloor = (l: Layout, p: Vec2, floor: FloorFinish, colour: string | undefined, wholeHouse: boolean): string => {
  const set = (f: { floor?: FloorFinish; floorColour?: string } | undefined) => ({ ...f, floor, floorColour: colour });
  if (wholeHouse) {
    l.floor = floor;
    for (const lb of l.labels ?? []) if (lb.finish?.floor || lb.finish?.floorColour || colour) lb.finish = set(lb.finish);
    return 'Floor changed through the whole house';
  }
  const room = roomAt(roomsOf(l), p);
  if (room) { room.label.finish = set(room.label.finish); return ''; }
  if (isInside(l, p)) { l.floor = floor; return ''; }
  return 'Click inside a room';
};
