/**
 * Every writer of stock_movements / stock_levels names company_id (migration 1005 gave both tables the column and RLS). A
 * BEFORE INSERT trigger fills a missing one from the product, so a writer that forgets it still works, but only for a product
 * that has a company: this census keeps new writers explicit (the old one, POST /stock-adjustments, and the demo seeder were
 * fixed to). Text census over the source tree on disk, migrations (which define the trigger) and tests excluded.
 */
import { describe, expect, it } from 'vitest';
import { sourceFiles } from '../../helpers/sourceCensus';
import { REVERSAL_OF } from '@/modules/accounting/services/items/stockLedgerService';
import { INBOUND_MOVEMENT_TYPES, NON_DELTA_MOVEMENT_TYPES, OUTBOUND_MOVEMENT_TYPES } from '@/modules/accounting/services/items/stockValuationService';

const INSERT = /INSERT\s+INTO\s+(?:public\.)?(stock_movements|stock_levels)\s*\(([^)]*)\)/gi;

const TYPES = /CONSTRAINT stock_movements_movement_type_check CHECK \(movement_type IN \(([^)]*)\)\)/g;

describe('movement types', () => {
  it('every type the newest CHECK allows is inbound, outbound or not a delta, in exactly one list', () => {
    const lists = sourceFiles().filter((f) => f.file.startsWith('scripts/migrations/sql/')).sort((a, b) => a.file.localeCompare(b.file, 'en', { numeric: true }))
      .flatMap((f) => [...f.text.split('\n').filter((l) => !l.startsWith('--')).join('\n').matchAll(TYPES)].map((m) => m[1]!.match(/[a-z_]+/g)!));
    const allowed = lists.at(-1)!;
    expect(allowed).toEqual(expect.arrayContaining(['grn', 'issue', 'grn_reversal', 'issue_reversal', 'count']));
    expect([...INBOUND_MOVEMENT_TYPES, ...OUTBOUND_MOVEMENT_TYPES, ...NON_DELTA_MOVEMENT_TYPES].sort()).toEqual([...allowed].sort());
  });
});

describe('the database\'s own sum (items_current_qty_is_stock)', () => {
  it('signs every movement type as the ledger does', () => {
    const newest = sourceFiles().filter((f) => f.file.startsWith('scripts/migrations/sql/') && f.text.includes('FUNCTION public.items_current_qty_is_stock()'))
      .sort((a, b) => a.file.localeCompare(b.file, 'en', { numeric: true })).at(-1)!;
    const signed = (then: string) => newest.text.match(new RegExp(`WHEN sm\\.movement_type IN \\(([^)]*)\\) THEN ${then}sm\\.quantity`))![1]!.match(/[a-z_]+/g)!.sort();
    expect(signed('')).toEqual([...INBOUND_MOVEMENT_TYPES].sort());
    expect(signed('-')).toEqual([...OUTBOUND_MOVEMENT_TYPES].sort());
  });
});

describe('the database\'s own reversal types (stock_movements.reverses_movement_type)', () => {
  it('are REVERSAL_OF turned round', () => {
    const newest = sourceFiles().filter((f) => f.file.startsWith('scripts/migrations/sql/') && f.text.includes('reverses_movement_type TEXT GENERATED ALWAYS AS'))
      .sort((a, b) => a.file.localeCompare(b.file, 'en', { numeric: true })).at(-1)!;
    const column = newest.text.match(/reverses_movement_type TEXT GENERATED ALWAYS AS \(([\s\S]*?)\) STORED/)![1]!;
    const pairs = [...column.matchAll(/WHEN '([a-z_]+)' THEN '([a-z_]+)'/g)].map((m) => [m[2], m[1]]);
    expect(Object.fromEntries(pairs)).toEqual(REVERSAL_OF);
    expect(pairs).toHaveLength(Object.keys(REVERSAL_OF).length);
  });
});

describe('the types an item row may have (stock_movements_item_row)', () => {
  it('are the ledger\'s own: every type REVERSAL_OF reverses, and what reverses it', () => {
    const newest = sourceFiles().filter((f) => f.file.startsWith('scripts/migrations/sql/') && f.text.includes('ADD CONSTRAINT stock_movements_item_row CHECK'))
      .sort((a, b) => a.file.localeCompare(b.file, 'en', { numeric: true })).at(-1)!;
    const check = newest.text.match(/ADD CONSTRAINT stock_movements_item_row CHECK \(([\s\S]*?)NOT VALID/)![1]!;
    const types = check.match(/movement_type IN \(([^)]*)\)/)![1]!.match(/[a-z_]+/g)!;
    expect(types.sort()).toEqual([...new Set([...Object.keys(REVERSAL_OF), ...Object.values(REVERSAL_OF)])].sort());
  });
});

describe('items.current_qty', () => {
  it('is written by the stock ledger, the items API service (which refuses it for a tracked item) and the clearing of a typed quantity only (rules 1 and 11)', () => {
    const writes = sourceFiles().filter((f) => !f.file.startsWith('scripts/migrations/')
      && (/\bcurrent_qty\s*=\s*(?!=)/.test(f.text) || /INSERT\s+INTO\s+items\s*\([^)]*\bcurrent_qty\b/i.test(f.text)));
    expect(writes.map((f) => f.file).filter((f) => !f.startsWith('pages/accounting/') && f !== 'pages/api/accounting/items.ts').sort()).toEqual([
      'src/modules/accounting/services/items/itemService.ts', 'src/modules/accounting/services/items/stockLedgerService.ts',
      'src/modules/accounting/services/items/typedQuantityClear.ts',
    ]);
  });
});

describe('stock writers name company_id', () => {
  it('has writers to judge (the census is not vacuous)', () => {
    const writers = sourceFiles().filter((f) => !f.file.startsWith('scripts/migrations/') && INSERT.test(f.text));
    INSERT.lastIndex = 0;
    expect(writers.map((f) => f.file)).toEqual(expect.arrayContaining([
      'pages/api/accounting/stock-adjustments.ts', 'scripts/seed-historical-data.mjs', 'src/modules/accounting/services/items/stockLedgerService.ts',
    ]));
  });

  it('every INSERT INTO stock_movements / stock_levels lists company_id', () => {
    const bad: string[] = [];
    for (const { file, text } of sourceFiles()) {
      if (file.startsWith('scripts/migrations/')) continue;
      for (const m of text.matchAll(INSERT)) if (!/\bcompany_id\b/.test(m[2]!)) bad.push(`${file}: INSERT INTO ${m[1]} (${m[2]!.trim().slice(0, 60)}…)`);
    }
    expect(bad).toEqual([]);
  });
});
