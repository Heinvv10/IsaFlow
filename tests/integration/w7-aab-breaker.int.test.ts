/**
 * AAb breaker (#1970 @ 8ee2cedeb6, ported into AAb part 2). Every attack runs on the pre-1065 uuid[] shape (reproduced
 * here: the author columns put back to uuid[] inside a rolled-back transaction) and on 1065's text[] schema as
 * migrated. The writers bind each author untyped, so the column's own type picks approval_add_author's overload.
 *
 *  A1 a recurring-transaction template's authors (gl templateAuthors, and the shared core reader): an UPPER-case
 *     creator and an UPPER-case stamped editor come back lower-cased and de-duplicated; another tenant reads nobody.
 *  A2 settleUnattendedJournal lowers the upstream ids before de-duplicating them; another tenant's id writes nothing.
 *  A3 stampUpstreamAuthors, from a recurring invoice and from a recurring-transaction template: union in, the minter
 *     kept first, no duplicate; on text[] an UPPER-case uuid comes back lowered and a non-UUID author (an import bot)
 *     is an author too.
 *  A4 a supplier's bank-details setter re-pointed by B (B's id UPPER-case) resets to [B]; isBankDetailsSetter and
 *     suppliersWithBankDetailsSetBy find B in any case; another company is not stamped.
 *  A5 a paying account re-pointed: the setters become [editor]; a branch-only edit appends.
 *  A6 a practice entry duplicated by another user: the copy keeps the source's authors and adds the copier.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { als } from '@/lib/als';
import { sql } from '@/lib/neon';
import {
  isBankDetailsSetter, recordBankDetailsSetter, suppliersWithBankDetailsSetBy,
} from '@/modules/accounting/services/ap/supplierPaymentAuthors';
import { recordPayingAccountEdit } from '@/modules/accounting/services/ap/payingAccountAuthors';
import { stampUpstreamAuthors } from '@/modules/accounting/services/ar/customerInvoiceUpstreamAuthors';
import { settleUnattendedJournal } from '@/modules/accounting/services/gl/manualJournalApproval';
import { templateAuthors } from '@/modules/accounting/services/gl/manualJournalAuthors';
import { duplicatePracticeEntry } from '@/modules/accounting/services/practice/practiceTimeEntryWorkflow';
import { updatePracticeEntry } from '@/modules/accounting/services/practice/practiceTimeEntryService';
import { updateTimeEntry } from '@/modules/accounting/services/core/timeTrackingService';
import { rig } from './brkr.helpers';
import { allowCapitalUserIds } from './caseTwinIndex.helpers';

allowCapitalUserIds();

let r: Awaited<ReturnType<typeof rig>>;
beforeAll(async () => { r = await rig('w7-aab-breaker'); await r.setup(); }, 60000);
afterAll(async () => { await r.teardown(); }, 60000);

async function rolledBack(user: string, fn: (c: PoolClient) => Promise<void>): Promise<void> {
  const c: PoolClient = await r.pool.connect();
  await c.query('BEGIN');
  try {
    await als.run({ client: c, userId: user, companyId: r.company, claims: { sub: user } } as never, () => fn(c));
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

const AUTHOR_COLUMNS: [string, string][] = [
  ['recurring_transaction_templates', 'content_authors'], ['recurring_invoices', 'content_authors'],
  ['customer_invoices', 'content_authors'], ['gl_journal_entries', 'content_authors'], ['time_entries', 'content_authors'],
  ['suppliers', 'bank_details_setters'], ['gl_accounts', 'bank_details_setters'],
];

/** The pre-1065 shape of every column the breaker writes: uuid[], with its '{}' default where it had one. */
async function asPre1065(c: PoolClient): Promise<void> {
  for (const [t, col] of AUTHOR_COLUMNS) {
    const { rows: [d] } = await c.query(`SELECT column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`, [t, col]);
    await c.query(`ALTER TABLE ${t} ALTER COLUMN ${col} DROP DEFAULT, ALTER COLUMN ${col} TYPE uuid[] USING ${col}::uuid[]`);
    if (d?.column_default != null) await c.query(`ALTER TABLE ${t} ALTER COLUMN ${col} SET DEFAULT '{}'::uuid[]`);
  }
}

const uid = () => crypto.randomUUID();
const SCHEMAS = ['uuid[] (pre-1065)', 'text[] (1065)'] as const;
const authorsOf = async (table: string, id: string): Promise<string[]> => ((await sql`
  SELECT content_authors::text[] AS a FROM ${sql.unsafe(table)} WHERE id = ${id}::uuid AND company_id = ${r.company}::uuid
`) as { a: string[] }[])[0]!.a;

describe.each(SCHEMAS)('AAb breaker (%s)', (schema) => {
  const text = schema !== SCHEMAS[0];
  const shape = (c: PoolClient) => (text ? Promise.resolve() : asPre1065(c));

  it('A1 template author: an UPPER-case creator and editor come back lower-cased, deduped; another tenant reads nobody', async () => {
    const creator = uid(); const editor = uid();
    await rolledBack(creator, async (c) => {
      await shape(c);
      await c.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [creator.toUpperCase(), `${creator}@example.invalid`]);
      const t = (await c.query(`INSERT INTO recurring_transaction_templates (company_id, name, entity_type, frequency, created_by, content_authors)
        VALUES ($1, 'brk', 'journal_entry', 'monthly', $2, ARRAY[$3, $4, $5]::${text ? 'text' : 'uuid'}[]) RETURNING id`,
        [r.company, creator.toUpperCase(), creator, editor, editor.toUpperCase()])).rows[0].id as string;
      const got = await templateAuthors(r.company, { kind: 'recurring_transaction_template', id: t });
      expect([...got].sort()).toEqual([creator, editor].sort());
      expect(await templateAuthors(uid(), { kind: 'recurring_transaction_template', id: t })).toEqual([]);
    });
  });

  it('A2 generated journal: the upstream ids are lowered before the de-duplication; another tenant writes nothing', async () => {
    const runner = uid(); const creator = uid();
    await rolledBack(runner, async (c) => {
      await shape(c);
      const je = (await c.query(`INSERT INTO gl_journal_entries (company_id, entry_number, entry_date, description, status, created_by, content_authors)
        VALUES ($1, $2, '2026-06-15', 'brk', 'draft', $3, ARRAY[$3::uuid]) RETURNING id`, [r.company, `BRK-${Date.now()}`, runner])).rows[0].id as string;
      await settleUnattendedJournal(r.company, je, runner, { enforced: false, held: false }, [creator.toUpperCase(), creator]);
      expect(await authorsOf('gl_journal_entries', je)).toEqual([runner, creator]);
      await settleUnattendedJournal(uid(), je, runner, { enforced: false, held: false }, [uid()]);
      expect(await authorsOf('gl_journal_entries', je)).toEqual([runner, creator]);
    });
  });

  it.each(['recurring_invoice', 'recurring_transaction_template'] as const)(
    'A3 %s -> customer invoice: the source creator + editors union in, the minter kept first, no duplicate', async (kind) => {
      const minter = uid(); const creator = uid(); const editor = uid();
      await rolledBack(minter, async (c) => {
        await shape(c);
        const cust = uid();
        await c.query("INSERT INTO customers (id, company_id, name) VALUES ($1, $2, 'brk cust')", [cust, r.company]);
        await c.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [creator, `${creator}@example.invalid`]);
        const src = kind === 'recurring_invoice'
          ? (await c.query(`INSERT INTO recurring_invoices (company_id, template_name, client_id, frequency, next_run_date, created_by, content_authors)
              VALUES ($1, 'brk', $2, 'monthly', '2027-01-01', $3, ARRAY[$4::uuid, $5::uuid]) RETURNING id`,
            [r.company, cust, creator, editor, minter])).rows[0].id as string
          : (await c.query(`INSERT INTO recurring_transaction_templates (company_id, name, entity_type, frequency, created_by, content_authors)
              VALUES ($1, 'brk', 'customer_invoice', 'monthly', $2, ARRAY[$3::uuid, $4::uuid]) RETURNING id`,
            [r.company, creator, editor, minter])).rows[0].id as string;
        const table = kind === 'recurring_invoice' ? 'recurring_invoices' : 'recurring_transaction_templates';
        // On text[] any spelling can be stored: an UPPER-case uuid is the same author; a non-UUID bot is one too.
        if (text) await c.query(`UPDATE ${table} SET content_authors = content_authors || ARRAY['Import-Bot', NULL, $2] WHERE id = $1`, [src, editor.toUpperCase()]);
        const inv = (await c.query(`INSERT INTO customer_invoices (company_id, invoice_number, customer_id, created_by, content_authors)
          VALUES ($1, $2, $3, $4, ARRAY[$5::uuid]) RETURNING id`, [r.company, `BRK-${Date.now()}`, cust, minter, minter])).rows[0].id as string;
        await stampUpstreamAuthors(r.company, inv, { kind, id: src });
        const got = await authorsOf('customer_invoices', inv);
        expect(got[0]).toBe(minter);
        expect([...got].sort()).toEqual([minter, creator, editor, ...(text ? ['import-bot'] : [])].sort());
      });
    });

  it('A4 supplier bank-details setter: re-pointed by B (UPPER-case) resets to [B]; B is found in any case', async () => {
    const a = uid(); const b = uid();
    await rolledBack(a, async (c) => {
      await shape(c);
      const s = uid();
      await c.query("INSERT INTO suppliers (id, company_id, name) VALUES ($1, $2, 'brk sup')", [s, r.company]);
      await recordBankDetailsSetter(r.company, s, a, 'appended');
      await recordBankDetailsSetter(r.company, s, b.toUpperCase(), 'repointed');
      expect(await isBankDetailsSetter(r.company, s, b)).toBe(true);
      expect(await isBankDetailsSetter(r.company, s, b.toUpperCase())).toBe(true);
      expect(await isBankDetailsSetter(r.company, s, a)).toBe(false);
      expect(await suppliersWithBankDetailsSetBy(r.company, b)).toEqual([s]);
      await recordBankDetailsSetter(uid(), s, a, 'appended');
      expect(await isBankDetailsSetter(r.company, s, a)).toBe(false);
    });
  });

  it('A5 paying account re-pointed: setters become [editor]; branch-only edit appends', async () => {
    const a = uid(); const b = uid();
    await rolledBack(a, async (c) => {
      await shape(c);
      const acct = (await c.query(`INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, normal_balance, bank_account_number, bank_branch_code, bank_details_setters)
        VALUES ($1, $2, 'brk bank', 'asset', 'debit', '111', '250655', ARRAY[$3::uuid]) RETURNING id`, [r.company, `9${Date.now() % 100000}`, a])).rows[0].id as string;
      const setters = async () => ((await sql`SELECT bank_details_setters::text[] AS s FROM gl_accounts
        WHERE id = ${acct}::uuid AND company_id = ${r.company}::uuid`) as { s: string[] }[])[0]!.s;
      await c.query("UPDATE gl_accounts SET bank_branch_code = '632005' WHERE id = $1", [acct]);
      await recordPayingAccountEdit(r.company, acct, b, { batchIds: [], paymentIds: [], before: { bank_account_number: '111', bank_branch_code: '250655' } } as never);
      expect(await setters()).toEqual([a, b]);
      await c.query("UPDATE gl_accounts SET bank_account_number = '222' WHERE id = $1", [acct]);
      await recordPayingAccountEdit(r.company, acct, b, { batchIds: [], paymentIds: [], before: { bank_account_number: '111', bank_branch_code: '632005' } } as never);
      expect(await setters()).toEqual([b]);
    });
  });

  it("A6 practice duplicate: another user's copy keeps the source's authors and adds the copier", async () => {
    const logger = uid(); const editor = uid(); const copier = uid();
    await rolledBack(copier, async (c) => {
      await shape(c);
      for (const id of [logger, editor, copier]) {
        await c.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [id, `${id}@example.invalid`]);
      }
      const [client, category, item] = [uid(), uid(), uid()];
      await c.query("INSERT INTO practice_clients(id,company_id,legal_name,billing_model,status) VALUES($1,$2,'brk','hourly','active')", [client, r.company]);
      await c.query("INSERT INTO practice_job_categories(id,company_id,name) VALUES($1,$2,'brk cat')", [category, r.company]);
      await c.query("INSERT INTO practice_work_items(id,company_id,category_id,name) VALUES($1,$2,$3,'brk item')", [item, r.company, category]);
      await c.query("INSERT INTO practice_staff_rates(company_id,user_id,rate,effective_from) VALUES($1,$2,850,'2020-01-01')", [r.company, logger]);
      const src = (await c.query(`INSERT INTO time_entries (company_id, user_id, entry_date, hours, practice_client_id, job_category_id,
          work_item_id, task_description, billable, applied_rate, line_total, rate, amount, origin, status, content_authors)
        VALUES ($1, $2, '2026-01-05', 2, $3, $4, $5, 'brk', true, 850, 1700, 850, 1700, 'manual', 'draft', ARRAY[$6::uuid]) RETURNING id`,
      [r.company, logger, client, category, item, editor])).rows[0].id as string;
      const copy = await duplicatePracticeEntry(r.company, src, '2026-01-06', copier);
      expect(await authorsOf('time_entries', copy.id)).toEqual([editor, copier]);
      const own = await duplicatePracticeEntry(r.company, src, '2026-01-07', logger);
      expect(await authorsOf('time_entries', own.id)).toEqual([editor]);
      if (!text) return;
      // A copier whose id is not UUID-shaped may decide nothing, so the list leaves them out: the previous release casts
      // it to uuid[] when anyone copies the entry again (its statement, run on each entry below).
      const oldCopy = async (entry: string) => (await c.query(`SELECT CASE WHEN $1::UUID IS DISTINCT FROM $2::UUID
        THEN approval_add_author($3::UUID[], $1::UUID) ELSE $3::UUID[] END::text[] AS s`,
      [logger, logger, await authorsOf('time_entries', entry)])).rows[0].s;
      const bot = `import-bot-${copier}`;
      await c.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [bot, `${copier}-bot@example.invalid`]);
      const botCopy = await duplicatePracticeEntry(r.company, src, '2026-01-08', bot);
      expect(await authorsOf('time_entries', botCopy.id)).toEqual([editor]);
      expect(await oldCopy(botCopy.id)).toEqual([editor]);
      // The same account changing the hours of someone else's entry.
      await updatePracticeEntry(r.company, src, { hours: 3 }, bot);
      expect(await oldCopy(src)).toEqual([editor]);
      // And through the time-tracking service, on an entry that is not a practice one.
      const plain = (await c.query(`INSERT INTO time_entries (company_id, user_id, entry_date, hours, status, task_description)
        VALUES ($1, $2, '2026-01-09', 2, 'draft', 'brk') RETURNING id`, [r.company, logger])).rows[0].id as string;
      await updateTimeEntry(r.company, plain, { hours: 3 }, bot);
      expect(await oldCopy(plain)).toEqual([]);
    });
  });
});
