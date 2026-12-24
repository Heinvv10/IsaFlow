/**
 * Comparing the ID or passport number FibreFlow sends with an IsaFlow employee's (#1662): spaces, hyphens, other separators
 * and case do not count. FibreFlow says which kind it sends and IsaFlow's column says which kind it holds: a number's shape
 * decides neither, except that a long run of digits is an ID number typed wrong, never a passport. One verdict serves the
 * push and "Link again". No copy of a sent number is stored anywhere, and it is never written to a log, an audit row or an
 * error message.
 */
export type IdentityKind = 'id' | 'passport';

export interface IdentityColumns { id_number?: unknown; passport_number?: unknown }

export function normaliseIdentity(value: unknown): string | null {
  const text = value == null ? '' : String(value).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return text === '' ? null : text;
}

/** All digits and too long for a passport (9 characters): an ID number, whatever it was called. */
const NEARLY_ID_RE = /^\d{11,}$/;
export const kindSent = (sent: string, said: IdentityKind): IdentityKind => (NEARLY_ID_RE.test(sent) ? 'id' : said);
export const isMalformedId = (sent: string): boolean => NEARLY_ID_RE.test(sent) && sent.length !== 13;

/** The employee's own numbers, normalised. */
export const identitiesOf = (e: IdentityColumns): string[] =>
  [normaliseIdentity(e.id_number), normaliseIdentity(e.passport_number)].filter((v): v is string => v !== null);

/**
 * Free text that goes into the audit log must not carry an ID or passport number in. Spaces only are joined for the digit
 * run: a date written with hyphens is not an ID number.
 */
export const hasNumberRun = (text: string): boolean => /\d{6,}/.test(text.replace(/\s+/g, ''));

export const BELONGS_TO_ANOTHER = 'The ID or passport number FibreFlow sent for this worker belongs to another employee.';

/**
 * `matches` are the company's employees who have the sent number. 'same': this employee is one of them. 'differs': they
 * have a number of the sent kind and it is not that one. 'another': only someone else has it. 'unknown': nothing compares.
 */
export function identityVerdict(
  kind: IdentityKind | null, matches: readonly string[], employeeId: string, employee: IdentityColumns,
): 'same' | 'differs' | 'another' | 'unknown' {
  if (kind === null) return 'unknown';
  if (matches.includes(employeeId)) return 'same';
  if (normaliseIdentity(kind === 'id' ? employee.id_number : employee.passport_number) !== null) return 'differs';
  return matches.length > 0 ? 'another' : 'unknown';
}
