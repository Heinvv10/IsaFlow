/**
 * What a CSV import stores for a line must not depend on the amount check: the same date, amount, description and
 * reference as before it. The fixture holds the rows stored for each file without the check (master at 46c503a237).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { parseStatement } from '@/modules/accounting/services/bank/bankStatementParseService';
import { StatementNotImportableError } from '@/modules/accounting/services/bank/bankStatementImportErrors';
import { FILES } from './bankStatementStoredText.cases';

const stored = JSON.parse(readFileSync('tests/fixtures/bank/stored-by-master.json', 'utf8')) as Record<string, unknown[]>;

describe('the rows stored for a file', () => {
  it('covers every file in the fixture', () => {
    expect(Object.keys(stored).filter((key) => !FILES.some((f) => f.key === key))).toEqual([]);
  });
  it.each(FILES)('$key', async ({ key, csv, format }) => {
    let rows: unknown[] | undefined;
    try {
      const parsed = await parseStatement({ fileType: 'csv', csvContent: csv, bankFormat: format });
      rows = parsed.transactions.map((t) => [t.transactionDate, t.amount, t.description, t.reference ?? null]);
    } catch (err) {
      if (!(err instanceof StatementNotImportableError)) throw err;
    }
    expect(rows).toEqual(stored[key]); // both undefined: the file is refused, and nothing is stored
  });
});
