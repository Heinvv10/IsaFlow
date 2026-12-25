/**
 * The push body, judged strictly before anything is read or written (#1662): every key known, each of its type (a line's
 * `ordinary_day`, `day_fraction`, `day_hours`, `assumed_schedule` and `assumed_full_time` may be left out: unsaid), every
 * line inside the locked week, and every hour type one with a ruling. Pure; the route answers ExternalHoursRefused as
 * a 4xx. The sha256 is of the parsed push in a fixed order, so a retry of the same lock version matches whatever
 * order FibreFlow sends its lines in.
 */
import { normaliseIdentity } from './externalHoursIdentity';
import { createHash } from 'crypto';
import {
  ExternalHoursRefused, KNOWN_HOUR_TYPES, ORDINARY_DAY_ANSWERS, UNMAPPED_HOUR_TYPE_REASON,
  type ExternalHoursLine, type ExternalHoursPush, type HourType, type OrdinaryDay,
} from './externalHoursTypes';

export const MAX_LINES = 5000;
const MAX_PERIOD_DAYS = 31;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REF_RE = /^[A-Za-z0-9:._-]{1,100}$/;
const WORKER_REF_RE = /^[A-Za-z0-9:._-]{1,64}$/;
/** An ID number or a passport number, once separators and case are taken out. */
const ID_NUMBER_RE = /^[A-Z0-9]{5,30}$/;
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/;
const BODY_KEYS = ['company_id', 'ff_week_lock_id', 'version', 'period_start', 'period_end', 'lines'];
const LINE_KEYS = ['worker_ref', 'worker_name', 'payroll_code', 'id_number', 'work_date', 'hour_type', 'hours'];
const OPTIONAL_LINE_KEYS = ['id_kind', 'ordinary_day', 'day_fraction', 'day_hours', 'assumed_schedule', 'assumed_full_time'];

const invalid = (message: string) => new ExternalHoursRefused(400, 'INVALID_PAYLOAD', message);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function onlyKeys(v: Record<string, unknown>, allowed: string[], what: string, optional: string[] = []): void {
  const extra = Object.keys(v).filter((k) => !allowed.includes(k) && !optional.includes(k));
  if (extra.length > 0) throw invalid(`Unknown ${what} field: ${extra.join(', ')}`);
  const missing = allowed.filter((k) => !(k in v));
  if (missing.length > 0) throw invalid(`Missing ${what} field: ${missing.join(', ')}`);
}

/** A real calendar date, YYYY-MM-DD. */
function isoDate(v: unknown, what: string): string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw invalid(`${what} must be a date, YYYY-MM-DD`);
  const d = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) throw invalid(`${what} is not a calendar date`);
  return v;
}

const dayNumber = (iso: string) => Math.round(new Date(`${iso}T00:00:00Z`).getTime() / 86_400_000);

/** Text a payslip or banner can show: trimmed, no control characters, within its length. */
function text(v: unknown, what: string, max: number): string {
  if (typeof v !== 'string' || CONTROL_RE.test(v) || v.trim().length === 0 || v.trim().length > max) {
    throw invalid(`${what} must be text of 1 to ${max} characters`);
  }
  return v.trim();
}

function optionalText(v: unknown, what: string, max: number): string | null {
  return v === null || v === '' ? null : text(v, what, max);
}

/** Hours above 0, at most a day, to the hundredth. Returned as hundredths. */
function hundredthsOf(v: unknown, where: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > 24 || Math.abs(v * 100 - Math.round(v * 100)) > 1e-6) {
    throw invalid(`${where}: hours must be above 0 and at most 24, to two decimals`);
  }
  return Math.round(v * 100);
}

function ordinaryDayOf(v: unknown, where: string): OrdinaryDay {
  if (v === undefined || v === null) return 'unknown';
  if (!(ORDINARY_DAY_ANSWERS as readonly unknown[]).includes(v)) throw invalid(`${where}: ordinary_day must be ${ORDINARY_DAY_ANSWERS.join(', ')} or null`);
  return v as OrdinaryDay;
}

function dayFractionOf(v: unknown, where: string): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !(v >= 0 && v <= 1)) throw invalid(`${where}: day_fraction must be from 0 to 1, or null`);
  return v;
}

function dayHoursOf(v: unknown, where: string): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !(v > 0 && v <= 24)) throw invalid(`${where}: day_hours must be above 0 and at most 24, or null`);
  return v;
}

function flagOf(v: unknown, field: string, where: string): boolean {
  if (v === undefined) return false;
  if (typeof v !== 'boolean') throw invalid(`${where}: ${field} must be true or false`);
  return v;
}

function hourTypeOf(v: unknown, where: string): HourType {
  if (typeof v !== 'string') throw invalid(`${where}: hour_type must be text`);
  if ((KNOWN_HOUR_TYPES as readonly string[]).includes(v)) return v as HourType;
  const why = UNMAPPED_HOUR_TYPE_REASON[v] ?? 'IsaFlow has no pay ruling for it.';
  throw new ExternalHoursRefused(400, 'UNKNOWN_HOUR_TYPE',
    `${where} has hour type "${v.slice(0, 40)}". ${why} Nothing in this week was sent; fix the type in FibreFlow and lock again.`);
}

export function parseExternalHoursPush(body: unknown): ExternalHoursPush {
  if (!isObject(body)) throw invalid('The body must be a JSON object');
  onlyKeys(body, BODY_KEYS, 'push');
  if (typeof body.company_id !== 'string' || !UUID_RE.test(body.company_id)) throw invalid('company_id must be the IsaFlow company id');
  if (typeof body.ff_week_lock_id !== 'string' || !REF_RE.test(body.ff_week_lock_id)) {
    throw invalid('ff_week_lock_id must be 1 to 100 letters, digits or : . _ -');
  }
  if (typeof body.version !== 'number' || !Number.isInteger(body.version) || body.version < 1 || body.version > 1_000_000) {
    throw invalid('version must be a whole number from 1');
  }
  const periodStart = isoDate(body.period_start, 'period_start');
  const periodEnd = isoDate(body.period_end, 'period_end');
  const span = dayNumber(periodEnd) - dayNumber(periodStart);
  if (span < 0 || span >= MAX_PERIOD_DAYS) throw invalid(`period_end must be on or after period_start, at most ${MAX_PERIOD_DAYS} days`);
  if (!Array.isArray(body.lines) || body.lines.length > MAX_LINES) throw invalid(`lines must be a list of at most ${MAX_LINES}`);

  const lines: ExternalHoursLine[] = [];
  const seen = new Set<string>();
  const identity = new Map<string, string>();
  const dayTotals = new Map<string, number>();
  body.lines.forEach((raw: unknown, i: number) => {
    const at = `Line ${i + 1}`;
    if (!isObject(raw)) throw invalid(`${at} must be an object`);
    onlyKeys(raw, LINE_KEYS, `${at}`, OPTIONAL_LINE_KEYS);
    if (typeof raw.worker_ref !== 'string' || !WORKER_REF_RE.test(raw.worker_ref)) throw invalid(`${at}: worker_ref must be 1 to 64 letters, digits or : . _ -`);
    const workerRef = raw.worker_ref;
    const workerName = text(raw.worker_name, `${at}: worker_name`, 200);
    const payrollCode = optionalText(raw.payroll_code, `${at}: payroll_code`, 20);
    const idNumber = raw.id_number === null || raw.id_number === '' ? null : normaliseIdentity(raw.id_number);
    if (raw.id_number !== null && raw.id_number !== '' && (typeof raw.id_number !== 'string' || idNumber === null || !ID_NUMBER_RE.test(idNumber))) {
      throw invalid(`${at}: id_number must be an ID or passport number (5 to 30 letters and digits), or null`);
    }
    const said = raw.id_kind ?? null;
    if (said !== null && said !== 'id' && said !== 'passport') throw invalid(`${at}: id_kind must be "id" or "passport"`);
    if (idNumber !== null && said === null) throw invalid(`${at}: id_kind must say whether id_number is an "id" or a "passport" number`);
    const idKind = idNumber === null ? null : said;
    const workDate = isoDate(raw.work_date, `${at}: work_date`);
    if (workDate < periodStart || workDate > periodEnd) throw invalid(`${at}: work_date ${workDate} is outside ${periodStart} to ${periodEnd}`);
    const where = `${at} (${workerName}, ${workDate})`;
    const hourType = hourTypeOf(raw.hour_type, where);
    const hours = hundredthsOf(raw.hours, where);

    const key = `${workerRef}|${workDate}|${hourType}`;
    if (seen.has(key)) throw invalid(`${where}: ${hourType} hours appear twice`);
    seen.add(key);
    const who = JSON.stringify([workerName, payrollCode, idNumber, idKind]);
    if ((identity.get(workerRef) ?? who) !== who) throw invalid(`${at}: worker ${workerRef} has a different name, payroll code or ID number on another line`);
    identity.set(workerRef, who);
    const day = `${workerRef}|${workDate}`;
    const total = (dayTotals.get(day) ?? 0) + hours;
    if (total > 2400) throw invalid(`${where}: more than 24 hours on one day`);
    dayTotals.set(day, total);
    const ordinaryDay = ordinaryDayOf(raw.ordinary_day, where);
    const dayFraction = dayFractionOf(raw.day_fraction, where);
    const dayHours = dayHoursOf(raw.day_hours, where);
    const assumedSchedule = flagOf(raw.assumed_schedule, 'assumed_schedule', where);
    const assumedFullTime = flagOf(raw.assumed_full_time, 'assumed_full_time', where);
    lines.push({ workerRef, workerName, payrollCode, idNumber, idKind, workDate, hourType, hours: hours / 100, ordinaryDay, dayFraction, dayHours, assumedSchedule, assumedFullTime });
  });

  lines.sort((a, b) => a.workerRef.localeCompare(b.workerRef) || a.workDate.localeCompare(b.workDate) || a.hourType.localeCompare(b.hourType));
  const canonical = JSON.stringify({ c: body.company_id.toLowerCase(), l: body.ff_week_lock_id, v: body.version, s: periodStart, e: periodEnd, lines });
  return {
    companyId: body.company_id.toLowerCase(), lockId: body.ff_week_lock_id, version: body.version, periodStart, periodEnd, lines,
    sha256: createHash('sha256').update(canonical).digest('hex'),
  };
}
