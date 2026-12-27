/**
 * Why the review grid holds approval (useRunInputs): what a cell shows that is not what is stored, and what is said about it.
 */

/**
 * Why a cell holds approval: text it could not read; km with no rate a km; a rate with no km; a figure not sent; or one still
 * being typed.
 */
export type CellHold = 'refused' | 'rate' | 'km' | 'unsent' | 'typing';

export const HELD_REFUSED = 'An amount in the grid could not be read. Correct or clear it before you approve.';
export const HELD_FAILED = 'A save failed: see the row. The grid shows what is stored. Review & approve again to go on without it.';
export const HELD_STALE = 'This run could not be re-read after a failed save. Reload the page before you approve.';
export const HELD_RATE = 'A travel row has km and no rate a km. Enter the rate, or empty the km, before you approve.';
export const HELD_KM = 'A travel row has a rate a km and no km. Enter the km, or clear the rate, before you approve.';
export const HELD_TYPED = 'You typed while a figure was being saved. Check the grid, then press Review & approve again.';
export const HELD_UNSENT = 'A figure in the grid is not saved. Press Enter in its box, or put the stored figure back, before you approve.';

/** What holds approval, the most pressing first; null: neither a cell nor a failed re-read does. */
export function heldBecause(whys: CellHold[], refusedText: boolean, stale: boolean): string | null {
  if (refusedText || whys.includes('refused')) return HELD_REFUSED;
  if (stale) return HELD_STALE;
  if (whys.includes('rate')) return HELD_RATE;
  if (whys.includes('km')) return HELD_KM;
  return whys.length > 0 ? HELD_UNSENT : null;
}
