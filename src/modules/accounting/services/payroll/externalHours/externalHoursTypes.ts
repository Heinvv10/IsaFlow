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
 * The hour types with a BCEA ruling (Hein, plan ruling 5). Anything else, `night` included, refuses the whole push with a
 * named reason: nothing is guessed.
 */
export const KNOWN_HOUR_TYPES = ['ordinary', 'overtime', 'sunday', 'public_holiday', 'public_holiday_off', 'leave', 'sick', 'unpaid'] as const;
export type HourType = (typeof KNOWN_HOUR_TYPES)[number];

/** Why a type that FibreFlow may send has no mapping yet (the refusal names it). */
export const UNMAPPED_HOUR_TYPE_REASON: Readonly<Record<string, string>> = {
  night: 'Night hours have no pay ruling in IsaFlow yet (BCEA s17 night-work allowance is not set up).',
};

/**
 * Whether the date is one of the worker's ordinary working days, as FibreFlow read it when the week was locked: the company
 * schedule, weekdays only (the owner's ruling of 23 Dec). Anything but 'yes' holds a line that needs it. Never inferred
 * from attendance.
 */
export const ORDINARY_DAY_ANSWERS = ['yes', 'saturday', 'sunday', 'part_time', 'short_hours', 'hours_unknown', 'contract_unknown', 'not_employed', 'unknown'] as const;
export type OrdinaryDay = (typeof ORDINARY_DAY_ANSWERS)[number];

/** One worker's hours of one type on one day, as FibreFlow locked them. */
export interface ExternalHoursLine {
  workerRef: string;
  workerName: string;
  payrollCode: string | null;
  idNumber: string | null;
  /** Which of the two FibreFlow sent: null only with no number. */
  idKind: 'id' | 'passport' | null;
  workDate: string;
  hourType: HourType;
  hours: number;
  ordinaryDay: OrdinaryDay;
  /** How much of the day was approved: 1 is a full day (the approved hours reach the scheduled ones); null unsaid. */
  dayFraction: number | null;
  /** The company schedule's ordinary paid hours in a weekday, sent with a public holiday worked; null unsaid. */
  dayHours: number | null;
  /** A shift or flexible worker: the company schedule stands in for their own working days. */
  assumedSchedule: boolean;
  /** A permanent worker with no weekly hours recorded, taken as full-time: the run banner names them. */
  assumedFullTime: boolean;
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
export type ContributionKind = 'ordinary' | 'day' | 'overtime_1_5' | 'overtime_2';
export const CONTRIBUTION_KINDS: readonly ContributionKind[] = ['ordinary', 'day', 'overtime_1_5', 'overtime_2'];

/** One worker's totals over the whole push, by FibreFlow's types, in hundredths of an hour. */
export type HourTotals = Record<HourType, number>;

/** One line that was not written while the rest of its worker was: entered by hand, with the reason. */
export interface HeldLine {
  workDate: string;
  hourType: HourType;
  hours: number;
  reason: string;
  /** Kept for a holiday worked on a fixed salary, to work out the proposal (externalHoursProposal). */
  ordinaryDay?: OrdinaryDay;
  /** Held because its month has no open run while the week's other month has (externalHoursMonthEnd): kept until added or dismissed. */
  monthEnd?: true;
  /** What adding a month-end day writes, as the push would have. */
  kind?: ContributionKind;
  /** Banner only, a month-end day of an hourly or daily worker: the rate on the employee record, which adding it uses. */
  currentRate?: { amount: number; unit: 'hour' | 'day' };
  /** Banner only: hours of this day already added to a run, where FibreFlow now sends other hours for it. */
  addedHours?: number;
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
