// Alt (Option on a Mac) held = free placement: moving and placing ignore the grid and wall snapping.
let alt = false, shift = false;
if (typeof window !== 'undefined') {
  const on = (e: KeyboardEvent | PointerEvent) => { alt = e.altKey; shift = e.shiftKey; };
  window.addEventListener('keydown', on, true);
  window.addEventListener('keyup', on, true);
  window.addEventListener('pointermove', on, true);
  window.addEventListener('pointerdown', on, true);
  window.addEventListener('blur', () => { alt = false; shift = false; });
}
export const freePlacement = () => alt;
/** Shift held: the paint tool does the whole room (walls) or the whole house (floor). */
export const fillHeld = () => shift;

/** Step a rotation by `by` degrees, keeping it in 0–359. */
export const turn = (deg: number, by: number) => (((Math.round(deg + by) % 360) + 360) % 360);
