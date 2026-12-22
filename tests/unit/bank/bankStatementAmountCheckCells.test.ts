/**
 * The CSV amount check on extra cells, opening labels, label and tolerance boundaries. Invented statements.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { parseStatement } from '@/modules/accounting/services/bank/bankStatementParseService';
import type { BankFormat } from '@/modules/accounting/types/bank.types';
import { G, H, j } from './bankStatementAmountCheck.cases';

async function outcome(csv: string, bankFormat: BankFormat = 'generic') {
  try {
    const parsed = await parseStatement({ fileType: 'csv', csvContent: csv, bankFormat });
    return { is: parsed.unchecked ? 'unchecked' : 'checked', rows: parsed.transactions.map((t) => [t.amount, t.description]), parsed };
  } catch (err) {
    if ((err as Error).name !== 'StatementNotImportableError') throw err;
    return { is: 'refused', rows: [], parsed: undefined };
  }
}
const is = async (csv: string, format?: BankFormat) => (await outcome(csv, format)).is;

describe('cells after the last named column', () => {
  it.each<[BankFormat, string, string]>([
    ['generic', 'Date,Amount,Description', '2026-12-01,-10.00,PAYMENT, JOHN'],
    ['generic', 'Date,Description,Amount,Balance,Category', '2026-12-01,PAYMENT,-10.00,990.00,Food, drink'],
    ['standard_bank', `${H},Branch`, '01/12/2026,PAYMENT,10.00,,990.00,Sandton, GP'],
  ])('leaves a %s file unchecked when the last named column holds words: %s', async (format, header, row) => {
    const out = await outcome(j(header, row), format);
    expect([out.is, out.rows.map((r) => r[0])]).toEqual(['unchecked', [-10]]);
  });
  it('takes a long whole number in that column as words', async () => {
    const file = (cell: string) => j('Date, Amount, Balance, Description', `2026/12/01,-10.00,990.00,${cell}, CAPE TOWN`);
    for (const number of ['271155500', '27115550000']) {
      const out = await outcome(file(number), 'fnb');
      expect([out.is, out.rows]).toEqual(['unchecked', [[-10, number]]]);
    }
    for (const number of ['27115550', '271155500.00']) expect(await is(file(number), 'fnb'), number).toBe('refused');
  });
  it.each([
    j('Date,Amount,Description', '2026-12-01,-1,250.00,PAYMENT'),
    j('Date,Description,Amount', '2026-12-01,PAYMENT,-1,250.00'),
    j('Date,Description,Amount,Balance,Category', '2026-12-01,PAYMENT,-1,250.00,990.00,x'),
    j(`${H},Branch`, '01/12/2026,x,1,000.00,,990.00,250655'),
    j(H, '01/12/2026,x,1,000.00,,990.00'),
    j('Date,Description,Amount,Balance,Category', '2026-12-01,PAYMENT,-1,250.00,4000.00 Cr,food'),
  ])('refuses the file when that column holds a figure or nothing: %s', async (csv) => {
    expect(await is(csv, csv.startsWith(H) ? 'standard_bank' : 'generic')).toBe('refused');
  });
});

describe('a dated line without an amount that restates the balance', () => {
  const rate = 'DEBIT INTEREST RATE 10.5%';
  const a = '2026-12-01,A,-10,990';
  const b = '2026-12-03,B,-20,970';
  const note = (balance: string) => `2026-12-02,${rate},,${balance}`;
  it('leaves the file unchecked, oldest first and newest first', async () => {
    for (const lines of [[a, note('990.00'), b], [b, note('990.00'), a], ['Opening balance,,,1000', note('1000'), a, b], ['Opening balance,,,1000', note('1000'), a]]) {
      const out = await outcome(j(G, ...lines));
      expect([out.is, out.rows.length], lines.join(' ')).toEqual(['unchecked', lines.filter((l) => /,[AB],/.test(l)).length]);
    }
  });
  it('is stored as the bank layout reads it', async () => {
    const out = await outcome(j(H, '01/12/2026,A,10.00,,990.00', `02/12/2026,${rate},0.00,,990.00`, '03/12/2026,B,20.00,,970.00'), 'standard_bank');
    expect(out.rows.map((r) => r[1])).toEqual(['A', rate, 'B']);
  });
  it.each([
    ['another balance', [a, note('970'), b]],
    ['the balance of the other neighbour', [b, note('970'), a]],
    ['no balance', [a, note(''), b]],
    ['nothing before it', [note('990'), a, b]],
    ['dates that rise in a newest-first file', ['2026-12-01,B,-20,970', note('990'), '2026-12-03,A,-10,990']],
    ['both directions fitting', ['2026-12-01,In,500,1500', note('1000'), '2026-12-01,Out,-500,1000']],
    ['a transaction without a balance', ['Opening balance,,,1000', note('1000'), '2026-12-03,A,-10,']],
    ['no direction: one transaction', [a, note('990')]],
    ['no direction: dates against the amounts', ['2026-12-05,A,-10,990', note('990'), '2026-12-01,B,-20,970']],
  ])('refuses the file with %s', async (_why, lines) => {
    expect(await is(j(G, ...lines))).toBe('refused');
  });
  it('compares with the first of two opening lines at the same place', async () => {
    const openings = ['Opening balance,,,1000', 'Opening balance,,,900'];
    expect(await is(j(G, ...openings, note('1000'), a, b))).toBe('unchecked');
    expect(await is(j(G, ...openings, note('900'), a, b))).toBe('refused');
  });
  it('refuses the file when it is all there is', async () => {
    expect(await is(j(G, note('990')))).toBe('refused');
  });
});

describe('dates that only fall while the amounts fit as printed', () => {
  it('leaves the file unchecked', async () => {
    expect(await is(j(G, '2026-12-05,A,100.00,1100.00', '2026-12-04,B,-50.00,1050.00'))).toBe('unchecked');
    expect(await is(j(G, '2026-12-05,A,100,1100', '2026-12-05,B,-50,1050', '2026-12-04,C,100,1150', '2026-12-04,D,-50,1100'))).toBe('unchecked');
  });
  it('stays checked when the dates rise and one line is backdated', async () => {
    expect(await is(j(G, '2026-12-03,A,-10,990', '2026-12-04,B,-20,970', '2026-12-02,C,-30,940'))).toBe('checked');
  });
});

describe('the opening labels', () => {
  const labels = ['Statement opening balance', 'Opening bal', 'Previous balance', 'Bal brought forward', 'Balance b/f'];
  it.each(labels)('%s starts the chain, dated or not', async (label) => {
    for (const line of [`,${label},,100`, `2026-12-01,${label},,100`, `2026-12-01,${label},0.00,100`]) {
      const out = await outcome(j(G, line, '2026-12-01,A,-10,90'));
      expect([out.is, out.parsed!.transactions.some((t) => t.noAutoPost)], line).toEqual(['checked', false]);
    }
  });
  it.each(labels)('%s with 0.00 is stored as any other line is', async (label) => {
    const out = await outcome(j(G, `2026-12-01,${label},0.00,100`, '2026-12-01,A,-10,90'));
    expect(out.rows).toEqual([[0, label], [-10, 'A']]);
  });
  it.each(['Opening balance', 'Closing balance', 'Available balance', 'Brought forward'])(
    'a longer description ending in "%s" is not a label', async (label) => {
      expect(await is(j(G, `2026-12-01,Fee on ${label},,100`, '2026-12-01,A,-10,90'))).toBe('refused');
    });
});

describe('other lines and columns', () => {
  const body = [G, '2026-12-01,A,-10,90', '2026-12-02,B,-10,80'];
  it('needs a date and a figure to refuse a line above the header', async () => {
    expect(await is(j('2026-12-01,Rent,,100', ...body))).toBe('refused');
    for (const title of ['01/12/2026,to,31/12/2026', '2026-12-01,to,2026-12-31,,,,']) expect(await is(j(title, ...body)), title).toBe('checked');
  });
  it.each<[BankFormat, string, string]>([
    ['standard_bank', H, '01/12/2026,to,31/12/2026,,,,'],
    ['fnb', 'Date,Description,Amount,Balance,Reference', '2026/12/01,to,2026/12/31'],
  ])('keeps a period title above a %s header', async (format, header, title) => {
    const day = format === 'fnb' ? '2026/12/0' : '0';
    const row = (d: number, balance: number) => (format === 'fnb' ? `${day}${d},A,-10,${balance},r` : `0${d}/12/2026,A,10,,${balance}`);
    expect(await is(j(title, header, row(1, 90), row(2, 80)), format)).toBe('checked');
  });
  it('takes an available balance as a label only when it is the whole cell', async () => {
    expect(await is(j(...body, 'Fee on available balance,,,5.00'))).toBe('unchecked');
  });
  it('leaves a figure in a named column after the balance alone', async () => {
    expect(await is(j(`${G},Fee`, '2026-12-01,A,-10,90,0.00', '2026-12-02,B,-10,80,0.00'))).toBe('checked');
  });
  it('keeps a labelled line without a balance that the layout reads', async () => {
    const out = await outcome(j('Transaction Date,Value Date,Transaction Description,Debit Amount,Credit Amount,Balance',
      '2026-12-01,2026-12-01,Opening balance,,,', '2026-12-02,2026-12-02,A,10,,990'), 'nedbank');
    expect([out.is, out.rows.map((r) => r[1])]).toEqual(['unchecked', ['Opening balance', 'A']]);
  });
});

describe('the columns of an FNB file', () => {
  it.each([
    ['Balance,Description,Amount,Date', '990.00,A,-10.00,2026/12/01', '980.00,B,-10.00,2026/12/02'],
    ['Date,Balance,Amount,Description', '2026/12/01,990.00,-10.00,A', '2026/12/02,980.00,-10.00,B'],
    ['Date,Description,Balance,Amount', '2026/12/01,A,990.00,-10.00', '2026/12/02,B,980.00,-10.00'],
    ['Date,Description,Amount,Reference,Balance', '2026/12/01,A,-10.00,r,990.00', '2026/12/02,B,-10.00,s,980.00'],
  ])('finds them: %s', async (header, first, second) => {
    const out = await outcome(j(header, first, second), 'fnb');
    expect(out.rows).toEqual([[-10, 'A'], [-10, 'B']]);
    expect(out.parsed!.statementBalances).toMatchObject({ openingCents: 100000, closingCents: 98000 });
  });
  it.each(['Transaction Description', 'Narration', 'Transaction Type', 'Beneficiary'])(
    'takes the second column as the description when it is headed %s', async (second) => {
      const out = await outcome(j(`"Date","${second}","Amount","Balance","Reference","Details"`,
        '2026/12/01,A,-10.00,990.00,r1,card', '2026/12/02,B,-10.00,980.00,r2,card'), 'fnb');
      expect(out.rows).toEqual([[-10, 'A'], [-10, 'B']]);
    });
  it.each(['Reference', 'Balance', 'Account Balance', 'Value Date', 'Debit', 'Credit', 'Fee'])(
    'reads by name when the second column is headed %s', async (second) => {
      const out = await outcome(j(`Date,${second},Amount,Description`, '2026/12/01,990.00,-10.00,A', '2026/12/02,980.00,-10.00,B'), 'fnb');
      expect(out.rows).toEqual([[-10, 'A'], [-10, 'B']]);
    });
  it('reads no balance from the reference column', async () => {
    const out = await outcome(j('Date,Description,Amount,Reference', '2026/12/01,A,-10.00,10001', '2026/12/02,B,-10.00,10002'), 'fnb');
    expect(out.parsed!.statementBalances).toMatchObject({ source: 'not_in_file' });
  });
});

describe('tolerances', () => {
  it('refuses a chain that is one cent out', async () => {
    expect(await is(j(G, '2026-12-01,A,-10,90', '2026-12-02,B,-10,80.01', '2026-12-03,C,-10,70.01'))).toBe('refused');
  });
  it.each(['2026-12-02,B,-10.001,80', '2026-12-02,B,-10,80.001', '2026-12-02,B,-9.999,80'])(
    'does not round a third decimal away: %s', async (row) => {
      expect(await is(j(G, '2026-12-01,A,-10,90', row))).toBe('refused');
    });
});
