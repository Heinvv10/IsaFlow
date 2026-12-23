/**
 * Comparing the ID or passport number FibreFlow sends with an IsaFlow employee's (#1662): spaces and case do not count,
 * and a number is compared only with one of its own kind (13 digits is an ID number, anything else a passport). No copy
 * of a sent number is stored anywhere, and it is never written to a log, an audit row or an error message.
 */
export type IdentityKind = 'id' | 'passport';

export interface IdentityColumns { id_number?: unknown; passport_number?: unknown }

export function normaliseIdentity(value: unknown): string | null {
  const text = value == null ? '' : String(value).replace(/\s+/g, '').toUpperCase();
  return text === '' ? null : text;
}

export const identityKind = (normalised: string): IdentityKind => (/^\d{13}$/.test(normalised) ? 'id' : 'passport');

/** The employee's own numbers, normalised. */
export const identitiesOf = (e: IdentityColumns): string[] =>
  [normaliseIdentity(e.id_number), normaliseIdentity(e.passport_number)].filter((v): v is string => v !== null);

/** 'differs' only when the employee has a number of the sent one's kind and none is it; 'unknown' when nothing compares. */
export function compareIdentity(sent: string | null, employee: IdentityColumns): 'same' | 'differs' | 'unknown' {
  if (sent === null) return 'unknown';
  const held = identitiesOf(employee);
  if (held.includes(sent)) return 'same';
  return held.some((v) => identityKind(v) === identityKind(sent)) ? 'differs' : 'unknown';
}
