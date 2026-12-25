/**
 * Wave 7 AAa (W20 part 1, no migration): the ten AP/AR tables' actor columns (created_by, approved_by, cancelled_by,
 * processed_by, confirmed_by) are compared as text and written with an untyped bind, so AAb can turn them to TEXT with no
 * code change. The columns are still uuid here, so a non-UUID WRITE still fails 22P02 on the column: that test is AAb's.
 *
 *  1. Every one of the ten tables has at least one actor column, and `col::text = <non-UUID id>` on each returns no rows
 *     (the compare form the code uses), where the old `col = <id>::uuid` form raised 22P02 on a uuid column.
 *  2. On today's uuid columns and on AAb's TEXT ones (altered inside the test's rolled-back transaction), a canonical UUID
 *     actor writes through the real services (recurring journal, accounting adjustment, recurring invoice and its run),
 *     compares equal as text, and stays an author of what a run mints (the uuid[] author unions in
 *     manualJournalAuthors / customerInvoiceUpstreamAuthors).
 *  3. Actor ids are compared as given, never case-folded: on TEXT an upper-case id matches itself, not its lower-case form.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { als } from '@/lib/als';
import { sql } from '@/lib/neon';
import { createRecurringJournal } from '@/modules/accounting/services/gl/recurringJournalService';
import { templateAuthors } from '@/modules/accounting/services/gl/manualJournalAuthors';
import { cancelAdjustment, createAdjustment } from '@/modules/accounting/services/items/adjustmentService';
import { createRecurringInvoice } from '@/modules/accounting/services/ar/recurringInvoiceService';
import { runRecurringInvoice } from '@/modules/accounting/services/ar/recurringInvoiceRun';
import { clearSystemAccountCache } from '@/modules/accounting/services/gl/systemAccountResolver';
import { rig } from './brkr.helpers';
import { allowCapitalUserIds } from './caseTwinIndex.helpers';

allowCapitalUserIds();

const TABLES = ['supplier_invoices', 'supplier_payments', 'customer_payments', 'credit_notes', 'recurring_invoices',
  'customer_write_offs', 'accounting_adjustments', 'supplier_payment_batches', 'recurring_journals', 'vat_adjustments'];
const ACTOR = ['created_by', 'approved_by', 'cancelled_by', 'processed_by', 'confirmed_by'];
const NON_UUID = `sage-import-bot-w7aaa-${Date.now()}`;

let r: Awaited<ReturnType<typeof rig>>;
beforeAll(async () => { r = await rig('w7-aaa'); await r.setup(); }, 60000);
afterAll(async () => { await r.teardown(); }, 60000);

async function rolledBack<T>(user: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c: PoolClient = await r.pool.connect();
  await c.query('BEGIN');
  try {
    return await als.run({ client: c, userId: user, companyId: r.company, claims: { sub: user } } as never, () => fn(c));
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

/** AAb's schema, inside the test's rolled-back transaction: every uuid actor column of the ten tables turned to TEXT. */
async function asAAb(c: PoolClient): Promise<void> {
  const cols = (await c.query(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ANY($1) AND column_name = ANY($2) AND data_type = 'uuid'`,
    [TABLES, ACTOR])).rows as { table_name: string; column_name: string }[];
  // Empty once 1065 (AAb) is applied: the columns are TEXT already.
  for (const { table_name, column_name } of cols) await c.query(`ALTER TABLE ${table_name} ALTER COLUMN ${column_name} TYPE TEXT`);
  const left = await c.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1)
    AND column_name = ANY($2) AND data_type <> 'text'`, [TABLES, ACTOR]);
  expect(left.rows).toEqual([]);
}

async function seedUsers(c: PoolClient, ids: string[]): Promise<void> {
  for (const id of ids) {
    await c.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [id, `${id}@example.invalid`]);
    await c.query("INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,'admin')", [r.company, id]);
  }
}

async function seedArAccounts(c: PoolClient): Promise<void> {
  // Each test's accounts roll back with it; the resolver's per-company cache would otherwise hand the next test the last one's ids.
  clearSystemAccountCache(r.company);
  for (const [code, type, normal, sub] of [['1200', 'asset', 'debit', 'receivable'], ['4000', 'revenue', 'credit', 'default_revenue'], ['2200', 'liability', 'credit', 'vat_output']]) {
    await c.query(`INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, normal_balance, level, account_subtype, is_system_account)
      VALUES ($1,$2,$3,$4,$5,1,$6,true)`, [r.company, code, `AAa ${code}`, type, normal, sub]);
  }
}

const journalInput = () => ({
  templateName: 'AAa', frequency: 'monthly', nextRunDate: '2027-01-01',
  lines: [{ accountId: crypto.randomUUID(), debit: 10, credit: 0 }, { accountId: crypto.randomUUID(), debit: 0, credit: 10 }],
}) as never;
const invoiceInput = (clientId: string) => ({
  templateName: 'AAa', clientId, frequency: 'monthly', nextRunDate: '2026-01-01',
  lineItems: [{ description: 'Service', quantity: 1, unitPrice: 100 }],
}) as never;

describe('AP/AR actor ids are compared as text (AAa)', () => {
  it('each of the ten tables has actor columns, and a text compare with a non-UUID id returns no rows', async () => {
    const cols = (await r.pool.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ANY($1) AND column_name = ANY($2) AND data_type IN ('uuid', 'text')`,
      [TABLES, ACTOR])).rows as { table_name: string; column_name: string }[];
    expect([...new Set(cols.map((c) => c.table_name))].sort()).toEqual([...TABLES].sort());
    for (const { table_name, column_name } of cols) {
      const res = await r.pool.query(`SELECT count(*)::int AS n FROM ${table_name} WHERE company_id = $1 AND ${column_name}::text = $2`, [r.company, NON_UUID]);
      expect(res.rows[0].n, `${table_name}.${column_name}`).toBe(0);
    }
  });

  for (const schema of ['uuid', 'text'] as const) {
    it(`a canonical UUID actor writes through the services, compares equal as text, and stays an author (actor columns ${schema})`, async () => {
      const actor = crypto.randomUUID();
      const runner = crypto.randomUUID();
      await rolledBack(actor, async (c) => {
        if (schema === 'text') await asAAb(c);
        await seedUsers(c, [actor, runner]);
        await seedArAccounts(c);
        const journal = await createRecurringJournal(r.company, journalInput(), actor);
        const same = (await sql`SELECT id FROM recurring_journals WHERE company_id = ${r.company}::uuid AND created_by::text = ${actor}`) as unknown[];
        expect(same).toHaveLength(1);
        // recurring_journals.created_by unioned into the uuid[] author list: uuid[] || text[] has no operator once it is TEXT.
        expect(await templateAuthors(r.company, { kind: 'recurring_journal', id: journal.id })).toContain(actor);
        const customer = crypto.randomUUID();
        await c.query("INSERT INTO customers (id, company_id, name) VALUES ($1, $2, 'AAa customer')", [customer, r.company]);
        const adj = await createAdjustment(r.company, {
          entityType: 'customer', entityId: customer, adjustmentType: 'debit', amount: 5, reason: 'AAa',
        } as never, actor);
        const [a] = (await sql`SELECT count(*)::int AS n FROM accounting_adjustments WHERE company_id = ${r.company}::uuid AND id = ${adj.id}::uuid AND created_by::text = ${actor}`) as { n: number }[];
        expect(a!.n).toBe(1);
        await cancelAdjustment(r.company, adj.id);
        // The invoice a run mints from the actor's template carries the actor as an author (customerInvoiceUpstreamAuthors).
        const tpl = await createRecurringInvoice(r.company, invoiceInput(customer), actor);
        const run = await als.run({ client: c, userId: runner, companyId: r.company, claims: { sub: runner } } as never,
          () => runRecurringInvoice(r.company, tpl.id, runner));
        const [inv] = (await sql`SELECT content_authors::text[] AS authors FROM customer_invoices WHERE id = ${run.invoiceId}::uuid AND company_id = ${r.company}::uuid`) as { authors: string[] }[];
        expect(inv!.authors).toContain(actor);
      });
    });
  }

  it('actor ids are compared as given, with no case folding: an upper-case id in a TEXT column (AAb) matches itself only', async () => {
    // The defined behaviour: an actor column is compared as the exact text of the id the code was given. Auth's ids (users.id,
    // the GoTrue sub) are canonical lower-case UUIDs, so on a uuid column (which folds case when it stores) and on TEXT alike
    // the given id finds its row. A non-canonical id is not folded on TEXT; the uuid[] author list still gets its canonical form.
    const upper = crypto.randomUUID().toUpperCase();
    await rolledBack(upper, async (c) => {
      await asAAb(c);
      await seedUsers(c, [upper]);
      const journal = await createRecurringJournal(r.company, journalInput(), upper);
      const by = async (id: string) => ((await sql`SELECT id FROM recurring_journals WHERE company_id = ${r.company}::uuid AND created_by::text = ${id}`) as unknown[]).length;
      expect(await by(upper)).toBe(1);
      expect(await by(upper.toLowerCase())).toBe(0);
      expect(await templateAuthors(r.company, { kind: 'recurring_journal', id: journal.id })).toEqual([upper.toLowerCase()]);
    });
  });

  it('a non-UUID actor is stored as given in the varchar customer_invoices.created_by (only an untyped bind allows it)', async () => {
    // customer_invoices.created_by is varchar, recurring_invoices.created_by still uuid: the template is made by a UUID user and
    // RUN by a non-UUID one. `${userId}::UUID` in recurringInvoiceRun raised 22P02 here on master.
    const creator = crypto.randomUUID();
    await rolledBack(NON_UUID, async (c) => {
      await seedUsers(c, [creator, NON_UUID]);
      await seedArAccounts(c);
      const customer = crypto.randomUUID();
      await c.query("INSERT INTO customers (id, company_id, name) VALUES ($1, $2, 'AAa recurring customer')", [customer, r.company]);
      const tpl = await createRecurringInvoice(r.company, invoiceInput(customer), creator);
      const run = await runRecurringInvoice(r.company, tpl.id, NON_UUID);
      const [inv] = (await sql`SELECT created_by FROM customer_invoices WHERE id = ${run.invoiceId}::uuid AND company_id = ${r.company}::uuid`) as { created_by: string }[];
      expect(inv!.created_by).toBe(NON_UUID);
    });
  });
});
