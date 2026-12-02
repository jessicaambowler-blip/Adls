import { fillHeld, freePlacement } from './keys';
import { paintFloor, paintWalls } from '../model/paint';
import { applyBathroomTemplate, itemAt, openingAt } from '../model/place';
import { useStore } from '../model/store';
import type { Item, LayoutKey, Opening, Vec2 } from '../model/types';
import { notify } from './dialogs';

/** What the Place tool would put down at p (for the preview under the pointer). */
export const previewAt = (key: LayoutKey, p: Vec2): { item?: Item; opening?: Opening } => {
  const st = useStore.getState();
  const pl = st.placing;
  const l = st.project.layouts[key];
  if (!pl) return {};
  if (pl.what === 'item') return { item: itemAt(freePlacement() ? { ...l, walls: [] } : l, pl.kind, p, pl.over) };
  if (pl.what === 'opening') return { opening: openingAt(l, pl.kind, p, pl.width) ?? undefined };
  return {};
};

/** Put down whatever is waiting to be placed, at p (plan mm). */
export const placeAt = (key: LayoutKey, p: Vec2) => {
  const st = useStore.getState();
  const pl = st.placing;
  if (!pl) return;
  const g = freePlacement() ? 1 : Math.max(1, st.gridMm);
  const q = { x: Math.round(p.x / g) * g, y: Math.round(p.y / g) * g };
  if (pl.what === 'item') {
    const l0 = st.project.layouts[key];
    const it = itemAt(freePlacement() ? { ...l0, walls: [] } : l0, pl.kind, q, pl.over);
    st.updateLayout((l) => { l.items.push(it); }, { key });
    st.set({ tool: 'select', placing: undefined, selection: { type: 'item', id: it.id } });
  } else if (pl.what === 'opening') {
    const o = openingAt(st.project.layouts[key], pl.kind, p, pl.width);
    if (!o) { notify('Click on (or right next to) a wall to put it there.'); return; }
    st.updateLayout((l) => { l.openings.push(o); }, { key });
    st.set({ tool: 'select', placing: undefined, selection: { type: 'opening', id: o.id } });
  } else if (pl.what === 'paint') {
    // stays on the paint tool, so several walls or rooms can be done in a row
    let msg = '';
    st.updateLayout((l) => {
      msg = pl.target === 'wall' ? paintWalls(l, p, pl.colour ?? l.wallColor, fillHeld()) : paintFloor(l, p, pl.floor ?? l.floor, pl.colour, fillHeld());
    }, { key });
    if (msg.startsWith('Click')) notify(msg);
  } else {
    let msg = '';
    st.updateLayout((l) => { msg = applyBathroomTemplate(l, pl.id, p); }, { key });
    st.set({ tool: 'select', placing: undefined, selection: null });
    if (msg) notify(msg);
  }
};
