/**
 * IL-10 ruling 2 (Hein 2026-11-29): a recalculation never silently rewrites a run's stored SDL (payrollSdlRecalcGate).
 * Through the real calculate route (withAuth, its savepoint) and emp201FilingFor, on real PostgreSQL:
 *   1. A pre-957 run that was approved (so it fed the EMP201), then reopened, whose stored SDL differs from today's
 *      basis, in a month whose EMP201 is filed: refused 409 SDL_EMP201_FILED, naming both amounts and the filing;
 *      the lines and the header are unchanged. A never-approved draft in a filed month is calculated (it does not
 *      feed the EMP201).
 *   2. The same in a month not filed: calculated, the new SDL stored, SDL_CHANGED_ON_RECALC naming both amounts.
 *      Recalculating again (SDL unchanged): no warning.
 *   3. A filed month whose SDL does not move: calculated (no refusal), no warning.
 * The pre-957 state is written by hand (the columns NULL, a different stored levy), as migration 957 left such lines.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rig } from './brkr.helpers';

let a: Awaited<ReturnType<typeof rig>>;

beforeAll(async () => {
  a = await rig('il-10-sdl');
  await a.setup();
  await a.employee(100_000); // R1.2m a year: SDL-liable, R1 000 a month on today's basis (no para 2(4) deduction)
}, 120_000);

afterAll(async () => {
  const c = await a.pool.connect();
  try { // tax_return_versions refuses DELETE (969): its trigger off and back ON ALWAYS in one transaction
    await c.query('BEGIN');
    await c.query('ALTER TABLE tax_return_versions DISABLE TRIGGER trg_tax_return_versions_immutable');
    await c.query('DELETE FROM tax_return_versions WHERE company_id = $1', [a.company]);
    await c.query('ALTER TABLE tax_return_versions ENABLE ALWAYS TRIGGER trg_tax_return_versions_immutable');
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  } finally {
    c.release();
  }
  await a.pool.query('DELETE FROM audit_log WHERE company_id = $1', [a.company]).catch(() => undefined);
  await a.teardown();
}, 120_000);

const fileEmp201 = (month: number) => a.pool.query(
  `INSERT INTO tax_return_versions (company_id, form_type, period_start, period_end, version_no, status, figures,
     posted_through, finalised_by, filed_by, filed_at, filed_reference)
   VALUES ($1, 'EMP201', make_date(2026, $2, 1), (make_date(2026, $2, 1) + INTERVAL '1 month - 1 day')::date, 1, 'filed',
     '{}'::jsonb, now(), $3, $3, now(), '7000111222')`, [a.company, month, a.admin]);

/** As migration 957 left a line: no SDL-applicable / leviable / exempt record, levied R1 200 on the old basis. */
async function asPre957(run: string): Promise<void> {
  await a.pool.query('UPDATE payroll_run_lines SET sdl = 1200, sdl_applicable = NULL, sdl_leviable = NULL, sdl_exempt = NULL WHERE run_id = $1', [run]);
  await a.pool.query('UPDATE payroll_run_headers SET total_sdl = 1200 WHERE id = $1', [run]);
}

const snapshot = async (run: string) => ({
  head: (await a.pool.query('SELECT * FROM payroll_run_headers WHERE id = $1', [run])).rows[0],
  lines: (await a.pool.query('SELECT * FROM payroll_run_lines WHERE run_id = $1 ORDER BY id', [run])).rows,
});
const totalSdl = async (run: string) => Number((await a.pool.query('SELECT total_sdl::float8 AS t FROM payroll_run_headers WHERE id = $1', [run])).rows[0].t);
const warnings = async (run: string) => (await a.pool.query(
  `SELECT v->>'message' AS message FROM payroll_run_lines l, jsonb_array_elements(l.validation_results) v
    WHERE l.run_id = $1 AND v->>'code' = 'SDL_CHANGED_ON_RECALC'`, [run])).rows.map((r) => String(r.message));

describe('IL-10: recalculating moves stored SDL only in plain sight', () => {
  it('a filed month, run approved then reopened: the recalculation is refused 409 SDL_EMP201_FILED and nothing is written', async () => {
    const run = await a.calculatedRun(8);
    expect(await totalSdl(run)).toBe(1000);
    await asPre957(run);
    expect((await a.api.approve(run)).statusCode).toBe(200);
    expect((await a.api.reopen(run)).statusCode).toBe(200);
    await fileEmp201(8);
    const before = await snapshot(run);
    const res = await a.api.calculate(run);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(409);
    expect(JSON.stringify(res.body)).toContain('SDL_EMP201_FILED');
    expect(a.msg(res)).toMatch(/change this run's SDL from R\s?1[\s,]?200\.00 to R\s?1[\s,]?000\.00/);
    expect(a.msg(res)).toContain('EMP201 for 2026-08: that EMP201 is filed (reference 7000111222)');
    expect(await snapshot(run)).toEqual(before);
  });

  it('a filed month, never-approved draft: calculated, the new SDL stored and the change shown', async () => {
    const run = await a.calculatedRun(7);
    expect(await totalSdl(run)).toBe(1000);
    await asPre957(run);
    await fileEmp201(7);
    const res = await a.api.calculate(run);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(await totalSdl(run)).toBe(1000);
    const shown = await warnings(run);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatch(/from R\s?1[\s,]?200\.00 to R\s?1[\s,]?000\.00/);
  });

  it('a month not filed: calculated, the new SDL stored and the change shown; a second recalculation shows nothing', async () => {
    const run = await a.calculatedRun(9);
    await asPre957(run);
    const res = await a.api.calculate(run);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(await totalSdl(run)).toBe(1000);
    const shown = await warnings(run);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatch(/from R\s?1[\s,]?200\.00 to R\s?1[\s,]?000\.00/);
    const again = await a.api.calculate(run);
    expect(again.statusCode, JSON.stringify(again.body)).toBe(200);
    expect(await warnings(run)).toEqual([]);
  });

  it('a filed month whose SDL does not move: calculated, no refusal, no warning', async () => {
    const run = await a.calculatedRun(10);
    await fileEmp201(10);
    const res = await a.api.calculate(run);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(await totalSdl(run)).toBe(1000);
    expect(await warnings(run)).toEqual([]);
  });
});
