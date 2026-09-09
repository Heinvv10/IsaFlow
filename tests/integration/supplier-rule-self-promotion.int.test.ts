/**
 * K-078 real-DB proof — a supplier coding rule may not promote itself.
 *
 * capture/[id]/post.ts replays the rule's own defaults back into recordCoding.
 * Those postings are stamped 'rule:<id>' and must leave learned_sample_count and
 * auto_publish exactly where they were, while a genuine human confirmation still
 * counts. Every rule/history write below is real SQL.
 */
import crypto from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { recordCoding } from '@/modules/accounting/services/capture/supplierRulesService';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

assertDisposable();

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const company = crypto.randomUUID();
const otherCompany = crypto.randomUUID();
const companies = [company, otherCompany];
const supplier = crypto.randomUUID();
const otherSupplier = crypto.randomUUID();
const glAccount = crypto.randomUUID();
const otherGlAccount = crypto.randomUUID();
const userId = crypto.randomUUID();
let ruleId = '';

async function seedTenant(c: string, s: string, gl: string): Promise<string> {
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [c, `Rules fixture ${c.slice(0, 8)}`]);
  await pool.query('INSERT INTO suppliers(id,company_id,name) VALUES($1,$2,$3)', [s, c, 'Acme Supplies']);
  await pool.query(
    `INSERT INTO gl_accounts(id,company_id,account_code,account_name,account_type,normal_balance)
     VALUES($1,$2,'5000','Consumables','expense','debit')`, [gl, c]);
  const { rows } = await pool.query(
    `INSERT INTO supplier_coding_rules
       (company_id,supplier_id,default_gl_account_id,default_vat_code,learned_sample_count,auto_publish)
     VALUES($1,$2,$3,'S',4,false) RETURNING id`, [c, s, gl]);
  return rows[0].id as string;
}

async function ruleState(c: string, s: string): Promise<{ count: number; auto: boolean }> {
  const { rows } = await pool.query(
    'SELECT learned_sample_count, auto_publish FROM supplier_coding_rules WHERE company_id=$1 AND supplier_id=$2',
    [c, s]);
  return { count: Number(rows[0].learned_sample_count), auto: rows[0].auto_publish as boolean };
}

function entry(postedBy: string): Parameters<typeof recordCoding>[1] {
  return {
    supplierId: supplier, supplierInvoiceId: null, glAccountId: glAccount,
    vatCode: 'S', costCentreId: null, projectId: null, postedBy,
  };
}

beforeAll(async () => {
  ruleId = await seedTenant(company, supplier, glAccount);
  await seedTenant(otherCompany, otherSupplier, otherGlAccount);
});

afterAll(async () => {
  try {
    await pool.query('DELETE FROM supplier_coding_history WHERE company_id=ANY($1::uuid[])', [companies]);
    await pool.query('DELETE FROM supplier_coding_rules WHERE company_id=ANY($1::uuid[])', [companies]);
    await pool.query('DELETE FROM suppliers WHERE company_id=ANY($1::uuid[])', [companies]);
    await pool.query('DELETE FROM gl_accounts WHERE company_id=ANY($1::uuid[])', [companies]);
    await pool.query('DELETE FROM companies WHERE id=ANY($1::uuid[])', [companies]);
  } finally {
    await pool.end();
  }
});

it('leaves the counter and auto_publish untouched across five rule-sourced postings', async () => {
  for (let i = 0; i < 5; i += 1) {
    const result = await recordCoding(company, entry(`rule:${ruleId}`));
    expect(result).toEqual({ promoted: false, sampleCount: 4 });
  }

  expect(await ruleState(company, supplier)).toEqual({ count: 4, auto: false });
});

it('still writes the history row for every rule-sourced posting', async () => {
  const { rows } = await pool.query(
    `SELECT posted_by, count(*)::int AS n FROM supplier_coding_history
     WHERE company_id=$1 AND supplier_id=$2 GROUP BY posted_by`, [company, supplier]);
  expect(rows).toEqual([{ posted_by: `rule:${ruleId}`, n: 5 }]);
});

it('promotes on a genuine human confirmation at the threshold', async () => {
  const result = await recordCoding(company, entry(`human:${userId}`));

  expect(result).toEqual({ promoted: true, sampleCount: 5 });
  expect(await ruleState(company, supplier)).toEqual({ count: 5, auto: true });
});

it('leaves the second company\'s rule and history untouched throughout', async () => {
  expect(await ruleState(otherCompany, otherSupplier)).toEqual({ count: 4, auto: false });
  const { rows } = await pool.query(
    'SELECT count(*)::int AS n FROM supplier_coding_history WHERE company_id=$1', [otherCompany]);
  expect(rows[0].n).toBe(0);
});
