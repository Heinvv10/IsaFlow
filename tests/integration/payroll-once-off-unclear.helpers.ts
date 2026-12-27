/** A monthly run that paid one of two equal once-offs without saying which, then weekly or fortnightly runs. */
import { acknowledgeShares, approveShared, month, refused, wednesdayWeeks, world, type Frequency } from './payroll-once-off.helpers';
import { expect } from 'vitest';

export const plain = (text: string) => text.replace(/\u00a0/g, ' ').replace(/R\s?120[.,]00/g, 'R120');
/** The question about the pair, word for word. */
export const PAIR = 'Brk BRK-1 has two once-offs of R120 (3 Feb 2026 and 10 Feb 2026), but only one was paid. '
  + 'If the other is no longer owed, cancel one of them. If it is still owed, cancel one of them and enter it again with a new date.';
export const ONE_LEFT = 'After this, one payment of R120 counts for the remaining once-off. Nothing more is paid unless you enter it again.';
export const CANCEL = { effectiveTo: '2026-02-28', cancel: true };
export const CONFIRMED = { ...CANCEL, confirmUnclear: true };
export const FEBRUARY: [string, number] = ['2026-02-01', 120];
export const FROM = '2026-02-25';

/** A package once-off applied twice, then the line turned recurring: February pays one of the two, beside the new amount. */
export async function februaryPaid(
  label: string, frequency: Frequency, recordsId = false,
  /** Called with the two once-offs entered and February not yet run. */
  beforeFebruary?: (pool: Awaited<ReturnType<typeof world>>['r']['pool'], employee: string) => Promise<unknown>,
) {
  const w = await world(`${label}-${frequency}`, 'monthly');
  await wednesdayWeeks(w);
  const { apply, reline, extra } = await w.packaged();
  await apply('2026-02-03');
  await apply('2026-02-10');
  await reline(700, true);
  await apply('2026-02-26');
  await beforeFebruary?.(w.r.pool, w.employee);
  const february = await month(w, 2);
  await approveShared(w, february);
  if (!recordsId) await w.asVersion23(february);
  expect((await w.setFrequency(frequency)).statusCode).toBe(200);
  const run = await w.create(FROM, frequency);
  await w.calculateAcross(run);
  await acknowledgeShares(w, run);
  const onceOffs = async () => (await w.paidBy('Allowance')).filter(([, amount]) => amount === 120);
  /** The once-off row dated `from`. */
  const rowOf = async (from: string) => String((await w.r.pool.query(
    'SELECT id FROM payroll_employee_components WHERE employee_id = $1 AND effective_from = $2 AND is_recurring = FALSE', [w.employee, from])).rows[0]!.id);
  const stored = async (id: string) => (await w.r.pool.query(
    `SELECT effective_to::text AS "to", cancelled_after::text AS after, cancelled_by AS by, cancelled_at IS NOT NULL AS at
       FROM payroll_employee_components WHERE id = $1`, [id])).rows[0]!;
  const again = async (id: string) => { await w.calculate(id); await acknowledgeShares(w, id); };
  const writerWithoutApprove = async () => {
    await w.r.pool.query("INSERT INTO permission_modules (module_key, module_name, display_order) VALUES ('payroll', 'Payroll', 40) ON CONFLICT (module_key) DO NOTHING");
    const writer = await w.r.addUser('manager');
    await w.r.pool.query(`INSERT INTO company_user_permissions (company_id, user_id, module_key, can_read, can_write, can_approve)
      VALUES ($1, $2, 'payroll', true, true, false)`, [w.r.company, writer]);
    return writer;
  };
  const dropPermissions = () => w.r.pool.query('DELETE FROM company_user_permissions WHERE company_id = $1', [w.r.company]);
  return { w, extra, run, february, onceOffs, rowOf, stored, again, writerWithoutApprove, dropPermissions };
}
