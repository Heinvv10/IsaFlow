/**
 * Wave 7 AAb (W20 part 2, migration 1065): the AP/AR census (actorIdTextCensus.test.ts, AAa) moves from "an untyped
 * bind on a uuid column" to "a TEXT column". Fail-closed: every table the census watches has a row here, each listed
 * column is one the census reads, and the migration that turned it to TEXT (1065; vat_adjustments 999w) says so in
 * an ALTER of that table. The author arrays are text[] in 1065 too. The real schema is proved by
 * tests/integration/w7-aab-actor-columns-text.int.test.ts (information_schema).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AP_AR_COLUMN, AP_AR_TABLE } from './apArCensusData';

const SQL = resolve(__dirname, '../../../scripts/migrations/sql');
const MIG_1065 = '1065_ap_ar_actor_columns_text.sql';
const MIG_999W = '999w_actor_ids_text.sql';
/** table -> [migration, actor columns turned to TEXT, author arrays turned to text[]]. */
const TEXT_COLUMNS: Readonly<Record<string, readonly [string, readonly string[], readonly string[]]>> = {
  supplier_invoices: [MIG_1065, ['created_by', 'approved_by'], ['content_authors']],
  supplier_payments: [MIG_1065, ['created_by', 'approved_by'], ['content_authors']],
  customer_payments: [MIG_1065, ['created_by', 'confirmed_by'], []],
  credit_notes: [MIG_1065, ['created_by', 'approved_by', 'cancelled_by'], ['content_authors']],
  recurring_invoices: [MIG_1065, ['created_by'], ['content_authors']],
  customer_write_offs: [MIG_1065, ['created_by', 'approved_by'], []],
  accounting_adjustments: [MIG_1065, ['created_by', 'approved_by'], []],
  supplier_payment_batches: [MIG_1065, ['created_by', 'processed_by'], ['content_authors']],
  recurring_journals: [MIG_1065, ['created_by'], ['content_authors']],
  vat_adjustments: [MIG_999W, ['created_by', 'approved_by'], []],
};
/** Tables outside the census whose author arrays (or actor columns) 1065 also turns to text. */
const ALSO_1065: Readonly<Record<string, readonly string[]>> = {
  approval_requests: ['requested_by', 'decided_by', 'past_requesters', 'content_authors'],
  customer_invoices: ['content_authors'], customer_quotes: ['content_authors'], customer_sales_orders: ['content_authors'],
  gl_journal_entries: ['content_authors'], recurring_transaction_templates: ['content_authors'], time_entries: ['content_authors'],
  suppliers: ['bank_details_setters'], gl_accounts: ['bank_details_setters'],
};

/** The ALTER TABLE statement of `table` in `file` (up to its semicolon), or ''. */
function alterOf(file: string, table: string): string {
  const text = readFileSync(resolve(SQL, file), 'utf8');
  const m = text.match(new RegExp(`^ALTER TABLE public\\.${table}\\b[^;]*;`, 'm'));
  return m ? m[0] : '';
}
const turns = (alter: string, col: string, type: 'TEXT' | 'TEXT[]') =>
  new RegExp(`ALTER COLUMN ${col} TYPE ${type === 'TEXT' ? 'TEXT(?!\\[)' : 'TEXT\\[\\]'} USING ${col}::text${type === 'TEXT' ? '(?!\\[)' : '\\[\\]'}`).test(alter);

describe('the AP/AR actor columns are TEXT (AAb, 1065)', () => {
  it('every table the AAa census watches has a row, and only those', () => {
    const watched = AP_AR_TABLE.source.replace(/^\\b\(|\)\\b$/g, '').split('|').sort();
    expect(Object.keys(TEXT_COLUMNS).sort()).toEqual(watched);
  });

  it.each(Object.entries(TEXT_COLUMNS))('%s: its migration turns each actor column to TEXT and each author array to text[]', (table, [file, cols, arrays]) => {
    const alter = alterOf(file, table);
    expect(alter, `${file} has no ALTER TABLE public.${table}`).not.toBe('');
    for (const col of cols) {
      expect(AP_AR_COLUMN.test(col), `${col} is not a census column`).toBe(true);
      expect(turns(alter, col, 'TEXT'), `${table}.${col}`).toBe(true);
    }
    for (const col of arrays) expect(turns(alter, col, 'TEXT[]'), `${table}.${col}`).toBe(true);
  });

  it.each(Object.entries(ALSO_1065))('%s: 1065 turns %s to text', (table, cols) => {
    const alter = alterOf(MIG_1065, table);
    for (const col of cols) expect(turns(alter, col, 'TEXT') || turns(alter, col, 'TEXT[]'), `${table}.${col}`).toBe(true);
  });

  it('the detector is not dead', () => {
    expect(turns('ALTER COLUMN created_by TYPE TEXT USING created_by::text,', 'created_by', 'TEXT')).toBe(true);
    expect(turns('ALTER COLUMN created_by TYPE UUID USING created_by::uuid,', 'created_by', 'TEXT')).toBe(false);
    expect(turns('ALTER COLUMN content_authors TYPE TEXT[] USING content_authors::text[],', 'content_authors', 'TEXT')).toBe(false);
    expect(turns('ALTER COLUMN content_authors TYPE TEXT[] USING content_authors::text[],', 'content_authors', 'TEXT[]')).toBe(true);
  });
});
