/**
 * Wave 7 AD1 (migration 1063) integration helpers: a definer call as app_user under the session withAuth sets, a
 * refusal that must leave the header untouched, and fixture rows forged around the app (session_replication_role =
 * replica: no trigger and no foreign key fires, so one clause can be faulted alone). The fixture's pool logs in as
 * `postgres`, a superuser there.
 */
import { Client } from 'pg';
import { expect } from 'vitest';
import type { R } from './payroll-bank-file.helpers';

export type Session = { company?: string | null; user?: string | null };

/** As app_user under RLS, with the session withAuth sets (a company and a user), unless `s` says otherwise. */
export async function asApp<T>(r: R, fn: (c: Client) => Promise<T>, s: Session = {}): Promise<T> {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE app_user');
    const user = s.user === undefined ? r.admin : s.user;
    const company = s.company === undefined ? r.company : s.company;
    if (user) await c.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user, role: 'authenticated' })]);
    if (company) await c.query("SELECT set_config('app.current_company_id', $1, true)", [company]);
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  } finally { await c.end(); }
}

export const row = async (r: R, id: string) => (await r.pool.query('SELECT * FROM payroll_run_headers WHERE id = $1', [id])).rows[0] ?? null;

/** Refused in SQL with `code`; the header is exactly as before (or still absent). */
export async function refused(r: R, id: string, text: string, params: unknown[], code: string, s: Session = {}): Promise<void> {
  const before = await row(r, id);
  const err = await asApp(r, (c) => c.query(text, params), s).then(() => null, (e: { code?: string; message?: string }) => e);
  expect(err?.code, `${text}: ${err?.message ?? 'not refused'}`).toBe(code);
  expect(await row(r, id)).toEqual(before);
}

/** An off-cycle bonus header for (month), straight in (the off-cycle route needs a 3605 earning; the header is enough). */
export async function offCycle(r: R, month: number, status = 'draft', year = 2026): Promise<string> {
  const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  return String((await r.pool.query(
    `INSERT INTO payroll_run_headers (company_id, period_month, period_year, pay_frequency, run_kind, off_cycle_reason,
       period_start, period_end, run_date, status, created_by)
     VALUES ($1, $2, $3, 'monthly', 'off_cycle', 'bonus', $4::date, $5::date, $5::date, $6, $7) RETURNING id`,
    [r.company, month, year, `${year}-${String(month).padStart(2, '0')}-01`, end, status, r.admin])).rows[0]!.id);
}

/**
 * Statements run with every trigger and foreign key off (replica), in one committed transaction, as r.admin (the few
 * ENABLE ALWAYS guards still fire and want a session user).
 */
export async function forge(r: R, statements: Array<[string, unknown[]]>): Promise<void> {
  const c = await r.pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL session_replication_role = replica');
    await c.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: r.admin, role: 'authenticated' })]);
    for (const [text, params] of statements) await c.query(text, params);
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  } finally { c.release(); }
}

let period = 0;
/** A regular monthly header in a month of its own (2031 on), forged with `status` and nothing else set. */
export async function regular(r: R, status: 'draft' | 'calculated' | 'approved'): Promise<string> {
  const n = period++;
  const year = 2031 + Math.floor(n / 12);
  const month = (n % 12) + 1;
  const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  const id = crypto.randomUUID();
  await forge(r, [[
    `INSERT INTO payroll_run_headers (id, company_id, period_month, period_year, pay_frequency, run_kind, period_start, period_end,
       run_date, status, created_by)
     VALUES ($1, $2, $3, $4, 'monthly', 'regular', $5::date, $6::date, $6::date, $7, $8)`,
    [id, r.company, month, year, `${year}-${String(month).padStart(2, '0')}-01`, end, status, r.admin]]]);
  return id;
}

/** Every row forged for `runs` (any table naming the run), then the headers, with triggers off. */
export async function unforge(r: R, runs: string[]): Promise<void> {
  if (runs.length === 0) return;
  await forge(r, [
    ...['payroll_run_lines', 'payroll_run_directive_uses', 'payroll_loan_payments', 'payroll_garnishee_deductions',
      'payroll_bank_files', 'payslip_deliveries'].map((t): [string, unknown[]] => [`DELETE FROM ${t} WHERE run_id = ANY($1::uuid[])`, [runs]]),
    ['DELETE FROM tax_directive_payments WHERE payroll_run_id = ANY($1::uuid[])', [runs]],
    ['DELETE FROM approval_requests WHERE document_id = ANY($1::uuid[])', [runs]],
    ['DELETE FROM payroll_run_headers WHERE id = ANY($1::uuid[])', [runs]],
  ]);
}
