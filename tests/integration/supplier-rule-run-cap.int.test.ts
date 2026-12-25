/**
 * One rule run posts at most 100 lines that can pay a supplier bill, so another request waiting on one of those bills is
 * not kept past its lock wait. The lines left are counted and the next run takes them; none is dropped or posted twice.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { log } from '@/lib/logger';
import { sql } from '@/lib/neon';
import { createSupplierInvoice } from '@/modules/accounting/services/ap/supplierInvoiceService';
import { approveSupplierInvoice } from '@/modules/accounting/services/ap/supplierInvoiceWorkflowService';
import { applyRules } from '@/modules/accounting/services/bank/bankRulesService';
import { isDisposableDb } from '../helpers/assertDisposableDb';
import { dropFixtureMember, inTx, seedBankTx, seedFixture, seedFixtureMember, seedSupplier, type Fixture } from './helpers/l1FifoFixture';

const describeIfDisposable = describe.skipIf(!isDisposableDb());

type Row = Record<string, unknown>;
let fx: Fixture;
let seq = 0;
let expenseId = '';

const asUser = <T,>(run: () => Promise<T>): Promise<T> => inTx(fx, async () => {
  await sql`SELECT set_config('request.jwt.claims', ${JSON.stringify({ sub: fx.userId, role: 'authenticated', session_id: crypto.randomUUID() })}, true),
    set_config('app.current_company_id', ${fx.companyId}, true)`;
  return run();
});

/** A supplier with one large bill and a rule whose lines are the ones carrying `tag`. */
async function supplierRule(tag: string, autoApply: 'fifo' | 'none' = 'fifo') {
  const supplier = await seedSupplier(fx, `cap ${tag}`);
  const bill = await asUser(() => createSupplierInvoice(fx.companyId, { supplierId: supplier, invoiceNumber: `CAP${++seq}-${fx.tag}`.slice(0, 50),
    invoiceDate: '2026-06-01', taxRate: 15, items: [{ description: 'Line', quantity: 1, unitPrice: 100_000, taxRate: 15, glAccountId: expenseId }] }, fx.userId));
  await asUser(() => approveSupplierInvoice(fx.companyId, bill.id, fx.userId));
  await asUser(() => sql`INSERT INTO bank_categorisation_rules (company_id, rule_name, match_field, match_type, match_pattern, supplier_id, auto_create_entry, auto_apply, created_by)
    VALUES (${fx.companyId}::UUID, ${`rule ${tag}`}, 'description', 'contains', ${tag}, ${supplier}::UUID, true, ${autoApply}, ${fx.userId}::UUID)`);
  return bill.id;
}
const lines = (tag: string, count: number, date = '2026-06-15', first = '') => asUser(async () => {
  for (let i = 0; i < count; i += 1) {
    await seedBankTx(fx, { ...(first ? { id: `${first}${crypto.randomUUID().slice(first.length)}` } : {}), date, amount: -10, description: `${tag} ${i}x` });
  }
});
/** Lines of this account still to be posted, of one date or all. */
const waiting = (date?: string) => asUser(async () => Number(((await sql`SELECT count(*) AS n FROM bank_transactions
  WHERE company_id = ${fx.companyId}::UUID AND status = 'imported' AND (${date ?? null}::DATE IS NULL OR transaction_date = ${date ?? null}::DATE)`) as Row[])[0]!.n));
const sweep = () => asUser(() => applyRules(fx.companyId, fx.bankAccountId, fx.userId));
const paid = async (bill: string) => Number(((await asUser(() => sql`SELECT amount_paid FROM supplier_invoices WHERE id = ${bill}::UUID`)) as Row[])[0]!.amount_paid);

describeIfDisposable('a rule run posts at most 100 lines that can pay a supplier bill', () => {
  beforeAll(async () => {
    fx = await seedFixture('rulecap', process.env.DATABASE_URL!);
    await seedFixtureMember(fx);
    expenseId = String(((await sql`
      INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, normal_balance, is_active)
      VALUES (${fx.companyId}::UUID, '5999', ${`Own ${fx.tag}`}, 'expense', 'debit', true) RETURNING id`) as Row[])[0]!.id);
  });
  afterAll(async () => { if (fx) { await dropFixtureMember(fx).catch(() => undefined); await fx.pool.end(); } });

  // Each case on its own, a failed one too: no rule or waiting line is left for the next.
  afterEach(() => asUser(async () => {
    await sql`DELETE FROM bank_categorisation_rules WHERE company_id = ${fx.companyId}::UUID`;
    await sql`UPDATE bank_transactions SET status = 'excluded' WHERE company_id = ${fx.companyId}::UUID AND status = 'imported'`;
  }));

  it('posts 100 of 150, says how many are left, and the next run takes them once', async () => {
    const bill = await supplierRule('CAPA');
    await lines('CAPA', 150);
    const logged = vi.spyOn(log, 'info');
    expect(await sweep()).toMatchObject({ applied: 100, autoPostLeftForNextRun: 50 });
    expect(logged).toHaveBeenCalledWith('Applied bank rules', expect.objectContaining({ applied: 100, autoPostLeftForNextRun: 50 }), 'accounting');
    logged.mockRestore();
    expect(await waiting()).toBe(50); // no continuation of its own: they wait for the next run
    expect(await paid(bill)).toBe(1000);
    expect(await sweep()).toMatchObject({ applied: 50, autoPostLeftForNextRun: 0 });
    expect(await sweep()).toMatchObject({ applied: 0, autoPostLeftForNextRun: 0 });
    expect(await paid(bill)).toBe(1500);
  }, 120_000);

  it('does not count lines that are not applied to a bill', async () => {
    const keeps = await supplierRule('CAPKEEP', 'none');
    const pays = await supplierRule('CAPPAY');
    await lines('CAPKEEP', 20);
    await lines('CAPPAY', 101);
    await asUser(() => sql`INSERT INTO bank_categorisation_rules (company_id, rule_name, match_field, match_type, match_pattern, gl_account_id, auto_create_entry, created_by)
      VALUES (${fx.companyId}::UUID, 'rule CAPACC', 'description', 'contains', 'CAPACC', ${expenseId}::UUID, true, ${fx.userId}::UUID)`);
    await lines('CAPACC', 20);
    expect(await sweep()).toMatchObject({ applied: 140, autoPostLeftForNextRun: 1 });
    expect([await paid(keeps), await paid(pays)]).toEqual([0, 1000]);
  }, 120_000);

  it('does not count a line it cannot post, so such lines never hold the others back', async () => {
    const bill = await supplierRule('CAPSKIP');
    await lines('CAPSKIP', 1, '2001-06-15'); // no fiscal period, and the oldest: tried first
    await lines('CAPSKIP', 100);
    expect(await sweep()).toMatchObject({ applied: 100, autoPostSkippedNoPeriod: 1, autoPostLeftForNextRun: 0 });
    expect(await paid(bill)).toBe(1000);
  }, 120_000);

  it('takes the oldest lines first', async () => {
    await supplierRule('CAPOLD');
    await lines('CAPOLD', 100, '2026-06-15', 'aaaa');
    await lines('CAPOLD', 1, '2026-06-10', 'ffff'); // oldest, last in id order
    const out = await sweep();
    expect(out).toMatchObject({ applied: 100, autoPostLeftForNextRun: 1 });
    expect(await asUser(() => sql`SELECT transaction_date FROM bank_transactions WHERE company_id = ${fx.companyId}::UUID AND status = 'imported'
      AND transaction_date = '2026-06-10'`)).toHaveLength(0);
  }, 120_000);

  it('makes progress past 100 lines that fail, and counts them', async () => {
    const bill = await supplierRule('CAPFAIL');
    await lines('CAPFAIL', 100, '2001-06-15'); // no fiscal period, and the oldest
    await lines('CAPFAIL', 50, '2026-06-20', 'aaaa'); // the newest of the good ones, early in id order
    await lines('CAPFAIL', 100);
    expect(await sweep()).toMatchObject({ applied: 100, autoPostSkippedNoPeriod: 100, autoPostLeftForNextRun: 50 });
    expect(await waiting('2026-06-20')).toBe(50);
    expect(await waiting('2026-06-15')).toBe(0);
    expect(await sweep()).toMatchObject({ applied: 50, autoPostSkippedNoPeriod: 100, autoPostLeftForNextRun: 0 });
    expect(await paid(bill)).toBe(1500);
  }, 180_000);

  it('does not count a supplier with no open bill', async () => {
    const supplier = await seedSupplier(fx, 'cap no bill');
    await asUser(() => sql`INSERT INTO bank_categorisation_rules (company_id, rule_name, match_field, match_type, match_pattern, supplier_id, auto_create_entry, created_by)
      VALUES (${fx.companyId}::UUID, 'rule CAPNONE', 'description', 'contains', 'CAPNONE', ${supplier}::UUID, true, ${fx.userId}::UUID)`);
    await lines('CAPNONE', 101);
    expect(await sweep()).toMatchObject({ applied: 101, autoPostLeftForNextRun: 0 });
  }, 120_000);
});
