/**
 * Wave 7 AAb part 1 (W20, no migration): the author-array writes that could not survive AAb's migration 1064 (uuid[]
 * author arrays to text[]) are rewritten so the SAME SQL runs on both schemas. This is the code the old colour runs while
 * 1064 is applied, and the code a rollback returns to, so it must work on text[] before 1064 may be queued.
 *
 * The three shapes that failed on text[] (proved on a throwaway PG16, see the PR body):
 *  - `CASE WHEN repointed THEN ARRAY[$1::UUID] ELSE approval_add_author(setters, $1::UUID) END`: CASE cannot unify
 *    uuid[] with text[]. Now one approval_add_author call whose array is NULL when re-pointed.
 *  - `content_authors || ARRAY(SELECT … unnest($1::UUID[]) a WHERE a <> ALL(content_authors))`: no uuid <> text
 *    operator. Now one approval_add_author per author, in sorted order.
 *  - `unnest(t.content_authors || ARRAY[…::UUID])`: text[] || uuid[] has no operator. Now read as text.
 *
 * Each test runs on today's schema and on 1064's shape (the arrays text[] and approval_add_author's text overloads),
 * built inside the test's rolled-back transaction.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { als } from '@/lib/als';
import { sql } from '@/lib/neon';
import { recordBankDetailsSetter } from '@/modules/accounting/services/ap/supplierPaymentAuthors';
import { settleUnattendedJournal } from '@/modules/accounting/services/gl/manualJournalApproval';
import { templateAuthors } from '@/modules/accounting/services/gl/manualJournalAuthors';
import { createRecurringJournal } from '@/modules/accounting/services/gl/recurringJournalService';
import { rig } from './brkr.helpers';

let r: Awaited<ReturnType<typeof rig>>;
beforeAll(async () => { r = await rig('w7-aab-pre'); await r.setup(); }, 60000);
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

/** Migration 1064's shape for these writes: every uuid[] author array text[], and approval_add_author's text overloads. */
async function as1064(c: PoolClient): Promise<void> {
  const cols = (await c.query(`SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name IN ('content_authors', 'bank_details_setters') AND udt_name = '_uuid'`)).rows as
    { table_name: string; column_name: string }[];
  // After 1064 itself (AAb part 2) nothing is left to alter: the arrays are already text[].
  for (const { table_name: t, column_name: col } of cols) {
    await c.query(`ALTER TABLE ${t} ALTER COLUMN ${col} DROP DEFAULT, ALTER COLUMN ${col} TYPE text[] USING ${col}::text[],
      ALTER COLUMN ${col} SET DEFAULT '{}'::text[]`);
  }
  const left = await c.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
    AND column_name IN ('content_authors', 'bank_details_setters') AND udt_name <> '_text'`);
  expect(left.rows).toEqual([]);
  await c.query(`CREATE OR REPLACE FUNCTION public.approval_add_author(p_authors text[], p_user text) RETURNS text[] LANGUAGE sql IMMUTABLE
    AS $$ SELECT CASE WHEN p_user IS NULL OR p_user = ANY (COALESCE(p_authors, '{}')) THEN COALESCE(p_authors, '{}')
                      ELSE pg_catalog.array_append(COALESCE(p_authors, '{}'), p_user) END $$`);
  await c.query(`CREATE OR REPLACE FUNCTION public.approval_add_author(p_authors text[], p_user uuid) RETURNS text[] LANGUAGE sql IMMUTABLE
    AS $$ SELECT public.approval_add_author(p_authors, p_user::text) $$`);
}

const ids = () => [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()].sort();

describe.each(['uuid[]', 'text[] (1064)'] as const)('author arrays written by the old colour (%s; uuid[] is the schema as found)', (schema) => {
  it('a supplier bank-details setter: appended joins, re-pointed replaces', async () => {
    const [a, b] = ids();
    await rolledBack(a!, async (c) => {
      if (schema !== 'uuid[]') await as1064(c);
      const supplier = crypto.randomUUID();
      await c.query("INSERT INTO suppliers (id, company_id, name) VALUES ($1, $2, 'AAb pre supplier')", [supplier, r.company]);
      const setters = async () => ((await sql`SELECT bank_details_setters::text[] AS s FROM suppliers
        WHERE id = ${supplier}::uuid AND company_id = ${r.company}::uuid`) as { s: string[] }[])[0]!.s;
      await recordBankDetailsSetter(r.company, supplier, a!, 'repointed');
      expect(await setters()).toEqual([a]);
      await recordBankDetailsSetter(r.company, supplier, b!, 'appended');
      await recordBankDetailsSetter(r.company, supplier, b!, 'appended');
      expect(await setters()).toEqual([a, b]);
      await recordBankDetailsSetter(r.company, supplier, b!, 'repointed');
      expect(await setters()).toEqual([b]);
    });
  });

  it("a generated journal gains its template's authors once each, in order, after its own", async () => {
    const [own, x, y] = ids();
    await rolledBack(own!, async (c) => {
      if (schema !== 'uuid[]') await as1064(c);
      const je = (await c.query(`INSERT INTO gl_journal_entries (company_id, entry_number, entry_date, description, status, created_by, content_authors)
        VALUES ($1, $2, '2026-06-15', 'AAb pre', 'draft', $3, ARRAY[$3::uuid]) RETURNING id`, [r.company, `AABPRE-${Date.now()}`, own])).rows[0].id as string;
      await settleUnattendedJournal(r.company, je, own!, { enforced: false, held: false } as never, [y!, x!, y!, own!]);
      const [row] = (await sql`SELECT content_authors::text[] AS a FROM gl_journal_entries WHERE id = ${je}::uuid AND company_id = ${r.company}::uuid`) as { a: string[] }[];
      expect(row!.a).toEqual([own, x, y]);
    });
  });

  it("a template's authors read as text: the creator and every stamped editor, lower case (a non-UUID one too since 1064)", async () => {
    const [creator, editor] = ids();
    await rolledBack(creator!, async (c) => {
      if (schema !== 'uuid[]') await as1064(c);
      await c.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [creator, `${creator}@example.invalid`]);
      const journal = await createRecurringJournal(r.company, {
        templateName: 'AAb pre', frequency: 'monthly', nextRunDate: '2027-01-01',
        lines: [{ accountId: crypto.randomUUID(), debit: 10, credit: 0 }, { accountId: crypto.randomUUID(), debit: 0, credit: 10 }],
      } as never, creator!);
      await c.query('UPDATE recurring_journals SET content_authors = approval_add_author(content_authors, $1::uuid) WHERE id = $2',
        [editor!.toUpperCase(), journal.id]);
      expect((await templateAuthors(r.company, { kind: 'recurring_journal', id: journal.id })).sort()).toEqual([creator, editor].sort());
      if (schema !== 'uuid[]') {
        // On text[] a non-UUID author is an author (AAb part 2); part 1 skipped it rather than failing 22P02.
        await c.query("UPDATE recurring_journals SET content_authors = content_authors || ARRAY['Import-Bot'] WHERE id = $1", [journal.id]);
        expect((await templateAuthors(r.company, { kind: 'recurring_journal', id: journal.id })).sort()).toEqual([creator, editor, 'import-bot'].sort());
      }
    });
  });
});
