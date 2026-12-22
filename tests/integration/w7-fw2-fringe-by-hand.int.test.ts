/**
 * Wave 7 FW2 (review round 2): one weekly and one fortnightly line with fringe benefits, each worked out by hand from the
 * SARS 2027 tables (rates of tax for individuals; PAYE-GEN-01-G21 (2027) Rev 1) before the engine was asked. First line of
 * the tax year, under 65; bracket R530 201 to R695 800: 125 599 + 36% above 530 200; primary rebate 17 820.
 *
 * WEEKLY, 6 to 12 June 2026, paid 12 June (103 days after 1 March: slot 15 of 52). Salary 9 500; vehicle R317 450 without
 * a maintenance plan, 80% business use; employer medical (3810) 450; main member and one dependant.
 *   vehicle a month 317 450 x 3.5% = 11 110.75; slot 15: 133 329 x 15/52 - 133 329 x 14/52 = 38 460.29 - 35 896.27 = 2 564.02
 *   taxed at 20% = 512.80; remuneration 9 500 + 512.80 + 450 = 10 462.80; x 52 = 544 065.60
 *   tax 125 599 + 36% x 13 865.60 = 130 590.616; less 17 820 and credits 752 x 12 = 9 024: 103 746.616; / 52 = 1 995.13
 *   UIF 1% x 10 462.80 = 104.63; net 9 500 - 1 995.13 - 104.63 = 7 400.24
 * FORTNIGHTLY, 1 to 14 June 2026, paid 14 June (105 days: slot 8 of 26). Salary 21 000; travel allowance 2 000 (80% taxed);
 * vehicle R301 000 without a maintenance plan, business use under 80%.
 *   vehicle a month 10 535; slot 8: 126 420 x 8/26 - 126 420 x 7/26 = 38 898.46 - 34 036.15 = 4 862.31; at 80% = 3 889.85
 *   remuneration 21 000 + 3 889.85 + 1 600 = 26 489.85; x 26 = 688 736.10
 *   tax 125 599 + 36% x 158 536.10 = 182 671.996; less 17 820 = 164 851.996; / 26 = 6 340.46
 *   UIF at the R17 712 ceiling 177.12; net 23 000 - 6 340.46 - 177.12 = 16 482.42
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { dropTenants, seedTenant, type Tenant } from './w6-fqb1.helpers';
import { irp3cRig } from './w7-fw2-irp3c.helpers';
import { createFringeBenefit } from '@/modules/accounting/services/payroll/fringeBenefitService';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
let A: Tenant;
beforeAll(async () => { A = await seedTenant(pool, 'W7 FW2 fringe by hand'); });
afterAll(async () => { try { await dropTenants(pool, [A]); } finally { await pool.end(); } });
const { inCase, run, calc, paidAt, db } = irp3cRig(pool, () => A);

const component = async (employee: string, code: string, amount: number) => {
  const id = String((await db().query(
    `INSERT INTO payroll_components (company_id, name, sars_source_code, component_type) VALUES ($1, $2, $3, 'earning') RETURNING id`, [A.company, `Component ${code}`, code])).rows[0].id);
  await db().query(`INSERT INTO payroll_employee_components (employee_id, component_id, amount, effective_from) VALUES ($1, $2, $3, '2026-01-01')`, [employee, id, amount]);
};
const vehicle = async (employee: string, value: number, business: boolean) => {
  await db().query(`INSERT INTO payroll_components (company_id, name, sars_source_code, component_type) VALUES ($1, 'Company car', '3802', 'earning')`, [A.company]);
  await createFringeBenefit(A.company, employee, { kind: 'company_vehicle', determinedValue: value, maintenancePlan: false, businessUseAtLeast80: business,
    effectiveFrom: '2026-01-01', effectiveTo: null }, { userId: A.user, channel: 'rest' });
};
const salary = (employee: string, amount: number) => db().query('UPDATE payroll_employee_components SET amount = $2 WHERE employee_id = $1', [employee, amount]);
const line = async (id: string, employee: string) => {
  const r = (await db().query(
    `SELECT paye::float8 AS paye, uif_employee::float8 AS uif, net_pay::float8 AS net, taxable_income::float8 AS taxable, component_breakdown AS items
       FROM payroll_run_lines WHERE run_id = $1 AND employee_id = $2`, [id, employee])).rows[0];
  const items = r.items as Array<{ sarsSourceCode: string; amount: number }>;
  return { paye: r.paye, uif: r.uif, net: r.net, taxable: r.taxable, vehicle: items.find((i) => i.sarsSourceCode === '3802')?.amount };
};

it('a weekly line with a vehicle and an employer medical contribution', async () => {
  const got = await inCase(async ({ big }) => {
    await salary(big, 9500);
    await db().query('UPDATE payroll_employees SET medical_aid_main_member = true, medical_aid_dependants_count = 1 WHERE id = $1', [big]);
    await component(big, '3810', 450);
    await vehicle(big, 317450, true);
    return line(await calc(await run('weekly', '2026-06-12')), big);
  });
  expect(got).toEqual({ paye: 1995.13, uif: 104.63, net: 7400.24, taxable: 10462.8, vehicle: 2564.02 });
}, 120_000);

it('a fortnightly line with a vehicle and a travel allowance', async () => {
  const got = await inCase(async ({ big }) => {
    await paidAt(big, 'fortnightly');
    await salary(big, 21000);
    await component(big, '3701', 2000);
    await vehicle(big, 301000, false);
    return line(await calc(await run('fortnightly', '2026-06-14')), big);
  });
  expect(got).toEqual({ paye: 6340.46, uif: 177.12, net: 16482.42, taxable: 26489.85, vehicle: 4862.31 });
}, 120_000);
