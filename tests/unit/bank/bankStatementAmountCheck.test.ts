/** The amount check on CSV statements (bankStatementAmountCheck), every case through parseStatement. */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { parseStatement } from '@/modules/accounting/services/bank/bankStatementParseService';
import { StatementNotImportableError } from '@/modules/accounting/services/bank/bankStatementImportErrors';
import type { BankFormat } from '@/modules/accounting/types/bank.types';
import { CORRECT_FILES, MALFORMED_FILES, OTHER_LAYOUT_FILES, SHAPE_FILES, type Outcome } from './bankStatementAmountCheck.cases';
import { LAYOUTS } from './bankStatementAmountCheck.layouts';

async function outcome(csv: string, bankFormat?: BankFormat): Promise<Outcome> {
  try {
    const parsed = await parseStatement({ fileType: 'csv', csvContent: csv, bankFormat });
    return parsed.unchecked ? 'unchecked' : 'imports';
  } catch (err) {
    if (!(err instanceof StatementNotImportableError)) throw err;
    return /do not add up/.test(err.message) ? 'mismatch' : 'refused';
  }
}

describe.each([
  ['correct files', CORRECT_FILES, 25],
  ['malformed files', MALFORMED_FILES, 30],
  ['shapes with no verdict', SHAPE_FILES, 8],
  ['other layouts', OTHER_LAYOUT_FILES, 10],
])('%s', (_group, cases, size) => {
  it('holds every case', () => expect(cases).toHaveLength(size));
  it.each(cases)('%s: %s', async (want, _name, csv, format) => {
    expect(await outcome(csv, format)).toBe(want);
  });
});

describe('layout questions', () => {
  it.each(LAYOUTS)('%s: %s', async (want, _name, csv, format, amounts) => {
    expect(await outcome(csv, format)).toBe(want);
    if (amounts) expect((await parseStatement({ fileType: 'csv', csvContent: csv, bankFormat: format })).transactions.map((t) => t.amount)).toEqual(amounts);
  });
});

describe('every statement the repository tests already use', () => {
  const corpus = JSON.parse(readFileSync('tests/fixtures/bank/amount-check-corpus.json', 'utf8')) as Array<{ name: string; expect: Outcome; csv: string }>;
  it('holds every case', () => expect(corpus).toHaveLength(76));
  it.each(corpus)('$name', async ({ csv, expect: want }) => {
    expect(await outcome(csv)).toBe(want);
  });
});
