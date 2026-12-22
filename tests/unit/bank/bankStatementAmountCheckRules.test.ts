/** One rule of the CSV amount check per case (bankStatementAmountCheck). */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { parseStatement } from '@/modules/accounting/services/bank/bankStatementParseService';
import type { BankFormat } from '@/modules/accounting/types/bank.types';
import { F, G, H, S1, S2, j } from './bankStatementAmountCheck.cases';

const NOTE = (line: number) => `Line ${line} could not be checked, because the file has no opening balance. This import does not post it automatically.`;
const AGAIN = 'Export the full statement from the bank again and import that file unchanged, or import the OFX file from your bank instead.';
const UNCHECKED = 'The amounts could not be checked against balances, so nothing was posted automatically.';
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
  it('reports a dated line with no amount and no balance, stores the rest and posts nothing', async () => {
    const parsed = await parse(j(H, S1, '02/12/2026,', S2));
    expect([parsed.transactions.length, parsed.unchecked, parsed.errors.map((e) => e.row)]).toEqual([2, true, [3]]);
  });
  it('stores no line for a Nedbank line with no amount and no balance', async () => {
    const parsed = await parse(j('Transaction Date,Value Date,Transaction Description,Debit Amount,Credit Amount,Balance',
      '2026-12-01,2026-12-01,A,100.00,,4900.00', '2026-12-02,2026-12-02,,-,-,'), 'nedbank');
    expect([parsed.transactions.map((t) => t.amount), parsed.errors]).toEqual([[-100], [{ row: 3, error: 'No amount' }]]);
  });
  it('refuses a file in which no line has an amount', async () => {
    const err = await parse(j('Transaction Date,Value Date,Transaction Description,Debit Amount,Credit Amount,Balance', '2026-12-02,2026-12-02,,,,'), 'nedbank')
      .then(() => null, (e: Error) => e);
    expect(err?.message).toContain('No line in this file has an amount.');
  });
  it('counts the blank lines on top in the line it names', async () => {
    expect(await refusal(j('', '', H, '01/12/2026,Rent,1,234.50,,5000.00'))).toContain('Line 4');
  });
  it('names the line on the day that does not join, not a reordered day before it', async () => {
    const csv = j(G, '2026-12-01,A,-10,990', '2026-12-02,C,-30,940', '2026-12-02,B,-20,970', '2026-12-03,D,-10,500');
    expect(await refusal(csv, 'generic')).toContain('at line 5.');
  });
  it('says a file seems to hold more than one account', async () => {
    const csv = j('Account number,20111111', G, '2026-12-01,A,-10.00,990.00', '2026-12-02,B,-10.00,980.00',
      'Account number,20222222', G, '2026-12-01,C,-10.00,4990.00', '2026-12-02,D,-10.00,4980.00');
    const err = await parse(csv, 'generic').then(() => null, (e: Error) => e);
    expect(err?.name).toBe('StatementNotImportableError');
    expect(err!.message).toContain('more than one account');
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
      expect(parsed.transactions.some((t) => t.noAutoPost)).toBe(false);
    }
    expect((await parse(opening('6000.00'))).unchecked).toBe(true);
  });
  it('has nothing to say about the first line when an opening balance line holds it', async () => {
    const parsed = await parse(j(H, 'Opening balance,,,,5000.00', S1, S2));
    expect([parsed.unchecked, parsed.checkNote]).toEqual([undefined, undefined]);
  });
  it('says the first line was not checked when the file has no opening balance', async () => {
    expect((await parse(j(H, S1, S2))).checkNote).toBe(NOTE(2));
  });
  it('says nothing was posted, not which line, for a file it cannot check at all', async () => {
    const parsed = await parse(j(H, S1));
    expect([parsed.unchecked, parsed.checkNote]).toEqual([true, UNCHECKED]);
  });
  it('names the first line that does not follow', async () => {
    expect(await refusal(j(H, S1, '02/12/2026,B,,250.00,9000.00'))).toContain('do not add up at line 3.');
  });
  it('refuses lines that all start from one balance on different days', async () => {
    await refusal(j(G, '2026-12-01,A,100.00,1100.00', '2026-12-02,B,250.00,1250.00'), 'generic');
  });
  it('tries both orders when every line has the same date', async () => {
    const csv = j(G, '2026-12-01,C,-30.00,940.00', '2026-12-01,B,-20.00,970.00', '2026-12-01,A,-10.00,990.00');
    const parsed = await parse(csv, 'generic');
    expect([parsed.unchecked, parsed.checkNote]).toEqual([undefined, NOTE(4)]);
  });
  it.each<[string, string, BankFormat]>([
    ['a balance that cannot be read', j(H, S1, '02/12/2026,B,,250.00,5150.00 Cr', '03/12/2026,C,50.00,,5100.00'), 'standard_bank'],
    ['column names it does not know', j('Datum,Omskrywing,Debiet,Krediet,Saldo', S1, S2), 'standard_bank'],
    ['amount columns it does not know beside a balance it does', j('Date,Description,Out,Into,Balance', S1, S2), 'standard_bank'],
    ['a balance column that is not where the layout reads it',
      j('Date,Description,Debit,Credit,Charge,Balance', '01/12/2026,A,100.00,,0.00,4900.00', '02/12/2026,B,,250.00,0.00,5150.00'), 'standard_bank'],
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

describe('a cell longer than any figure is not read as one', () => {
  const long = `1.00${'0'.repeat(60)}`;
  it('refuses it as an amount', async () => {
    expect(await refusal(withAmount(long), 'generic')).toContain('Line 2');
  });
  it('gives no verdict when it is a balance', async () => {
    const parsed = await parse(j(G, `2026-12-01,A,-10.00,${long}`, '2026-12-02,B,-10.00,4990.00'), 'generic');
    expect([parsed.unchecked, parsed.transactions.map((t) => t.balance)]).toEqual([true, [undefined, 4990]]);
  });
  it('leaves a footer with long text in the figure columns a footer', async () => {
    const parsed = await parse(j(H, S1, S2, `End,of,${'x'.repeat(60)},${'1'.repeat(60)},`), 'standard_bank');
    expect([parsed.transactions.length, parsed.unchecked]).toEqual([2, undefined]);
  });
});

describe('what is reported once, and lines that print no balance', () => {
  it('reports a line with no amount once when the parser already reported it', async () => {
    const parsed = await parse(j(F, '2026/12/01,A,-10.00,990.00,r', '2026/12/02,,,,r'), 'fnb');
    expect(parsed.errors.map((e) => e.row)).toEqual([3]);
  });
  const later = (last: string) => j(G, '2026-12-01,A,-10,990', '2026-12-02,C,-30,940', '2026-12-02,B,-20,970', '2026-12-03,D,-5,', `2026-12-04,E,-10,${last}`);
  it('gives no verdict when a line prints no balance, whatever follows', async () => {
    for (const last of ['925', '920']) expect((await parse(later(last), 'generic')).unchecked).toBe(true);
  });
});
