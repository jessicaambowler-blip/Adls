import { useEffect, useRef, useState } from 'react';
import { chairOf } from '../model/catalogue';
import { placementCheck, type PlacementCheck } from '../model/placement';
import { useStore } from '../model/store';
import type { Item, Layout } from '../model/types';

/**
 * Live fit check for an item being placed or moved (see model/placement). Worked out just after the
 * pointer moves, at most one at a time, so dragging stays smooth.
 */
export const usePlacementCheck = (layout: Layout | undefined, item: Item | undefined): PlacementCheck | null => {
  const act = useStore((s) => s.project.activity);
  const [res, setRes] = useState<{ key: string; r: PlacementCheck } | null>(null);
  const timer = useRef<number>();
  const key = item && layout ? `${item.id}|${item.kind}|${item.x}|${item.y}|${item.rotation}|${item.w}|${item.d}|${item.h}|${item.elevation ?? 0}` : '';
  useEffect(() => {
    if (!item || !layout) return;
    window.clearTimeout(timer.current);
    const C = chairOf(act);
    timer.current = window.setTimeout(() => setRes({ key, r: placementCheck(layout, item, C) }), 25);
    return () => window.clearTimeout(timer.current);
  }, [key, layout?.walls, layout?.openings, layout?.items.length, act]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!item) return null;
  // keep showing the last answer while the next one is worked out
  return res && res.key.split('|')[0] === item.id ? res.r : null;
};
