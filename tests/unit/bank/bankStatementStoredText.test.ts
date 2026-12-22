/** Expected stored values: the date, amount, description and reference a CSV import stores for each statement listed. */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { parseStatement } from '@/modules/accounting/services/bank/bankStatementParseService';
import { FILES } from './bankStatementStoredText.cases';

const stored = JSON.parse(readFileSync('tests/fixtures/bank/stored-values.json', 'utf8')) as Record<string, unknown[]>;
const listed = FILES.filter((f) => f.key in stored);

describe('the values stored for a statement', () => {
  it('finds every statement the values are listed for', () => {
    expect([listed.length, Object.keys(stored).length]).toEqual([117, 117]);
  });
  it.each(listed)('$key', async ({ key, csv, format }) => {
    const parsed = await parseStatement({ fileType: 'csv', csvContent: csv, bankFormat: format });
    expect(parsed.transactions.map((t) => [t.transactionDate, t.amount, t.description, t.reference ?? null])).toEqual(stored[key]);
  });
});
