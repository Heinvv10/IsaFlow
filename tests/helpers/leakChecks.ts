/**
 * Leak checks over stringified JSON / log text for SHORT numbers (a 3-4 digit figure or postal code). A bare substring
 * also matches a hex run of a random uuid or a timestamp digit and flakes CI, so uuids and ISO timestamps are blanked
 * and the number must stand alone (no word character, dot, colon or hyphen either side).
 */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO_TIME = /\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g;
const blank = (text: string) => text.replace(UUID, '').replace(ISO_TIME, '');

/** Whether `text` shows the numeric `figure` as a number (the lookbehind keeps 14321.97 from matching 4321.97). */
export function showsFigure(text: string, figure: number): boolean {
  return new RegExp(`(?<![\\d.])${String(figure).replace('.', '\\.')}(?![\\d])`).test(blank(text));
}

/** Whether `text` shows `code` standing alone anywhere: in a value, a sentence or an escaped string. */
export function showsCode(text: string, code: string): boolean {
  return new RegExp(`(?<![\\w.:-])${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.:-])`).test(blank(text));
}
