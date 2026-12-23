/**
 * FibreFlow's locked weekly hours, pushed into the matching draft pay run (#1662 Phase 1). The wire contract, the
 * result shapes and the one refusal class; no imports beyond types, so a test and the route share them.
 * Contract: docs/api/payroll-external-hours.md.
 */

/** The token scope the push needs (patScopes.ts); nothing else grants it, write:payroll included. */
export const PAYROLL_INPUTS_SCOPE = 'write:payroll-inputs' as const;

/** The only source Phase 1 accepts. Stored on every row, so a second source is a CHECK change, not a new table. */
export const EXTERNAL_HOURS_SOURCE = 'fibreflow' as const;

/**
 * The hour types with a BCEA ruling (Hein, plan ruling 5). Anything else, `night` and `public_holiday_off` included,
 * refuses the whole push with a named reason: nothing is guessed.
 */
export const KNOWN_HOUR_TYPES = ['ordinary', 'overtime', 'sunday', 'public_holiday', 'leave', 'sick', 'unpaid'] as const;
export type HourType = (typeof KNOWN_HOUR_TYPES)[number];

/** Why a type that FibreFlow may send has no mapping yet (the refusal names it). */
export const UNMAPPED_HOUR_TYPE_REASON: Readonly<Record<string, string>> = {
  night: 'Night hours have no pay ruling in IsaFlow yet (BCEA s17 night-work allowance is not set up).',
  public_holiday_off: 'A public holiday not worked has no pay ruling in IsaFlow yet.',
};

/** One worker's hours of one type on one day, as FibreFlow locked them. */
export interface ExternalHoursLine {
  workerRef: string;
  workerName: string;
  payrollCode: string | null;
  idNumber: string | null;
  workDate: string;
  hourType: HourType;
  hours: number;
}

export interface ExternalHoursPush {
  companyId: string;
  lockId: string;
  version: number;
  periodStart: string;
  periodEnd: string;
  lines: ExternalHoursLine[];
  /** sha256 of the canonical body: the same lock and version must always carry the same lines. */
  sha256: string;
}

/** The pay-run quantities one employee's hours become (plan ruling 5). */
export type ContributionKind = 'ordinary' | 'overtime_1_5' | 'overtime_2';
export const CONTRIBUTION_KINDS: readonly ContributionKind[] = ['ordinary', 'overtime_1_5', 'overtime_2'];

/** One worker's totals over the whole push, by FibreFlow's types, in hundredths of an hour. */
export type HourTotals = Record<HourType, number>;

/** One line that was not written while the rest of its worker was: entered by hand, with the reason. */
export interface HeldLine {
  workDate: string;
  hourType: HourType;
  hours: number;
  reason: string;
}

export interface WorkerResult {
  workerRef: string;
  workerName: string;
  payrollCode: string | null;
  employeeId: string | null;
  employeeNumber: string | null;
  /** 'held': nothing of theirs is on the run from this push (`reason`). 'sent': written, except `heldLines`. */
  status: 'sent' | 'held';
  reason: string | null;
  heldLines: HeldLine[];
}

export interface PushResult {
  pushId: string;
  lockId: string;
  version: number;
  replayed: boolean;
  sent: number;
  held: number;
  workers: WorkerResult[];
}

/** Codes FibreFlow acts on: `retryable` codes are tried again later, the rest stop and show the message. */
export type ExternalHoursRefusalCode =
  | 'INVALID_PAYLOAD' | 'UNKNOWN_HOUR_TYPE' | 'COMPANY_MISMATCH' | 'TOKEN_REQUIRED'
  | 'VERSION_CONFLICT' | 'STALE_VERSION' | 'LOCK_OVERLAP' | 'RUN_NOT_OPEN' | 'RUN_NOT_DRAFT' | 'RUN_AMBIGUOUS';

export const RETRYABLE_REFUSALS: ReadonlySet<ExternalHoursRefusalCode> = new Set(['RUN_NOT_OPEN']);

/** A whole-push refusal, thrown before the first write (a 4xx commits, so nothing may be written before it). */
export class ExternalHoursRefused extends Error {
  readonly status: 400 | 403 | 409;
  readonly code: ExternalHoursRefusalCode;
  constructor(status: 400 | 403 | 409, code: ExternalHoursRefusalCode, message: string) {
    super(message);
    this.name = 'ExternalHoursRefused';
    this.status = status;
    this.code = code;
  }
}
