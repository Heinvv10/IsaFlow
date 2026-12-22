/** One rule of the CSV amount check per case (bankStatementAmountCheck). */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { parseStatement } from '@/modules/accounting/services/bank/bankStatementParseService';
import type { BankFormat } from '@/modules/accounting/types/bank.types';
import { F, G, H, S1, S2, j } from './bankStatementAmountCheck.cases';

const NOTE = 'The first line could not be checked, because the file has no opening balance.';
const AGAIN = 'Export the full statement from the bank again and import that file unchanged.';
const parse = (csv: string, bankFormat: BankFormat = 'standard_bank') => parseStatement({ fileType: 'csv', csvContent: csv, bankFormat });
const refusal = async (csv: string, format?: BankFormat) => {
  const err = await parse(csv, format).then(() => null, (e: Error) => e);
  expect(err?.name).toBe('StatementNotImportableError');
  expect(err!.message.endsWith(AGAIN), err!.message).toBe(true);
  return err!.message;
};
/** Two lines whose balances join, so a wrong amount cell is the only thing to object to. */
const withAmount = (cell: string) => j(G, `2026-12-01,A,"${cell}",5000.00`, '2026-12-02,B,-100.00,4900.00');

describe('an amount cell is read in full or refused', () => {
  it.each([['1 234,50', 1234.5], ['1,234.50', 1234.5], ['1\u00A0234,50', 1234.5], ['+.50', 0.5], ['-1,234', -1234]])('reads %s', async (cell, amount) => {
    const parsed = await parse(withAmount(cell as string), 'generic');
    expect(parsed.transactions[0]!.amount).toBe(amount);
    expect(parsed.unchecked).toBeFalsy();
  });
  it.each(['100.00-', 'R100.00', '(100.00)', '-1.234,50', '12abc', '1.234.50'])('refuses %s', async (cell) => {
    expect(await refusal(withAmount(cell), 'generic')).toContain('Line 2');
  });
  it('quotes no more than the start of a long cell', async () => {
    expect((await refusal(withAmount(`1${'x'.repeat(100000)}`), 'generic')).length).toBeLessThan(250);
  });
});

describe('lines', () => {
  it('refuses a transaction above the header of a header-mapped file', async () => {
    expect(await refusal(j('2026-11-30,Early,-10.00,5010.00', G, '2026-12-01,A,-10.00,5000.00', '2026-12-02,B,-10.00,4990.00'), 'generic')).toContain('Line 1');
  });
  it('refuses a transaction on the first line of a layout that skips it', async () => {
    expect(await refusal(S1)).toContain('Line 1');
  });
  it('refuses a dated line that would be skipped as a total', async () => {
    const csv = j('Account,Date,Description,Amount,Balance', 'x,2026-12-01,A,-10.00,5000.00', 'Total,2026-12-02,B,-10.00,4990.00');
    expect(await refusal(csv, 'generic')).toContain('Line 3');
  });
  it('refuses a line dated outside the ledger dates', async () => {
    expect(await refusal(j(G, '2026-12-01,A,-10.00,5000.00', '0001-06-01,B,-10.00,4990.00'), 'generic')).toContain('Line 3');
  });
  it('refuses a line outside the ledger dates that carries a time', async () => {
    expect(await refusal(j(G, '2026-12-01,A,-10.00,5000.00', '0001-06-01T00:00:00,B,-10.00,4990.00'), 'generic')).toContain('Line 3');
  });
  it('refuses a short dated line after the header', async () => {
    expect(await refusal(j(H, S1, '02/12/2026,B', S2))).toContain('Line 3');
  });
  it('refuses a money line it cannot date', async () => {
    expect(await refusal(j(G, '2026-12-01,A,100.00,1100.00', '31/31/2026,B,100.00,1200.00'), 'generic')).toContain('Line 3');
  });
});

describe('balances', () => {
  const opening = (balance: string) => j(H, `30/11/2026,Balance brought forward,,,${balance}`, S1, S2);
  it('checks the oldest line against an opening balance line, newest-first too', async () => {
    for (const csv of [opening('5000.00'), j(H, S2, S1, '30/11/2026,Balance brought forward,,,5000.00')]) {
      const parsed = await parse(csv);
      expect([parsed.unchecked, parsed.checkNote, parsed.transactions.length]).toEqual([undefined, undefined, 2]);
    }
    await refusal(opening('6000.00'));
  });
  it('says the first line was not checked when the file has no opening balance', async () => {
    expect((await parse(j(H, S1, S2))).checkNote).toBe(NOTE);
  });
  it('says nothing about the first line of a file it cannot check at all', async () => {
    const parsed = await parse(j(H, S1));
    expect([parsed.unchecked, parsed.checkNote]).toEqual([true, undefined]);
  });
  it('names the two lines that do not join', async () => {
    expect(await refusal(j(H, S1, '02/12/2026,B,,250.00,9000.00'))).toContain('between line 2 and line 3');
  });
  it('refuses balances that close two separate loops', async () => {
    await refusal(j(G, '2026-12-01,A,100.00,1100.00', '2026-12-01,B,-100.00,1000.00', '2026-12-01,C,5.00,505.00', '2026-12-01,D,-5.00,500.00'), 'generic');
  });
  it('refuses lines that all start from one balance: joined, but not one path', async () => {
    await refusal(j(G, '2026-12-01,A,100.00,1100.00', '2026-12-02,B,250.00,1250.00'), 'generic');
  });
  it('refuses a balance column that is not where the layout reads it', async () => {
    const csv = j('Date,Description,Debit,Credit,Charge,Balance', '01/12/2026,A,100.00,,0.00,4900.00', '02/12/2026,B,,250.00,0.00,5150.00');
    expect(await refusal(csv)).toContain('columns in this file');
  });
  it('tries both orders when every line has the same date', async () => {
    const csv = j(G, '2026-12-01,C,-30.00,940.00', '2026-12-01,B,-20.00,', '2026-12-01,A,-10.00,990.00');
    expect((await parse(csv, 'generic')).unchecked).toBeFalsy();
  });
  it.each<[string, string, BankFormat]>([
    ['a balance that cannot be read', j(H, S1, '02/12/2026,B,,250.00,5150.00 Cr', '03/12/2026,C,50.00,,5100.00'), 'standard_bank'],
    ['column names it does not know', j('Datum,Omskrywing,Debiet,Krediet,Saldo', S1, S2), 'standard_bank'],
    ['unknown names in the legacy ABSA positions', j('a,b,Description1,d,e,f', '1,2026-12-01,A,,-10.00,990.00', '1,2026-12-02,B,,-10.00,980.00'), 'absa'],
    ['FNB without a header', j('x,y', '2026/12/01,A,-10.00,990.00', '2026/12/02,B,-10.00,980.00'), 'fnb'],
  ])('imports but never auto-posts %s', async (_name, csv, format) => {
    expect((await parse(csv, format)).unchecked).toBe(true);
  });
  it('refuses an amount column under another name in the legacy ABSA positions', async () => {
    await refusal(j('a,b,Description1,Amount,e,f', '1,2026-12-01,A,,-10.00,990.00', '1,2026-12-02,B,,-10.00,980.00'), 'absa');
  });
  it('leaves a header-only file as an empty period', async () => {
    expect((await parse(F, 'fnb')).transactions).toEqual([]);
  });
});

describe('other formats', () => {
  it('leaves a QIF statement as it was', async () => {
    const parsed = await parseStatement({ fileType: 'qif', csvContent: '!Type:Bank\nD01/12/2026\nT-10.00\nPX\n^\n' });
    expect([parsed.transactions.length, parsed.unchecked, parsed.checkNote]).toEqual([1, undefined, undefined]);
  });
});
