/**
 * When the CSV amount check calls a file checked, unchecked or refused: direction, opening lines, lines that are not
 * transactions, running balances, the FNB header and the line held back from automatic posting. Invented statements.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { parseStatement } from '@/modules/accounting/services/bank/bankStatementParseService';
import { beforeImport } from '@/modules/accounting/services/bank/bankStatementAmountCheck';
import type { BankFormat } from '@/modules/accounting/types/bank.types';
import { F, G, H, S1, S2, S3, j } from './bankStatementAmountCheck.cases';

const N = 'Transaction Date,Value Date,Transaction Description,Debit Amount,Credit Amount,Balance';
const ADBD = 'Date,Amount,Balance,Description';
const NOTE = (line: number) => `Line ${line} could not be checked, because the file has no opening balance. This import does not post it automatically.`;

async function outcome(csv: string, bankFormat: BankFormat = 'generic') {
  try {
    const parsed = await parseStatement({ fileType: 'csv', csvContent: csv, bankFormat });
    const held = parsed.transactions.filter((t) => t.noAutoPost);
    return { is: parsed.unchecked ? 'unchecked' : 'checked', held: held.map((t) => t.description), note: parsed.checkNote, parsed, message: '' };
  } catch (err) {
    if ((err as Error).name !== 'StatementNotImportableError') throw err;
    return { is: 'refused', held: [] as string[], note: undefined, parsed: undefined, message: (err as Error).message };
  }
}
const is = async (csv: string, format?: BankFormat) => (await outcome(csv, format)).is;

describe('the direction of the file', () => {
  it('is checked when every amount fits in file order, whatever the dates say', async () => {
    const card = await outcome(j(G, '2026-12-03,SHOP,-10.00,1000.00', '2026-12-05,SALARY,100.00,1100.00', '2026-12-04,CARD PURCHASE,-50.00,1050.00'));
    expect([card.is, card.held, card.note]).toEqual(['checked', ['SHOP'], NOTE(2)]);
    expect(await is(j(G, 'Opening balance,,,1000', '2026-12-03,A,-100,900', '2026-12-04,B,-50,850', '2026-12-02,Backdated fee,-20,830', 'Closing balance,,,830'))).toBe('checked');
  });
  it('is unchecked when it fits only in reverse and the dates rise', async () => {
    expect(await is(j(G, '2026-12-01,A,-10,110', '2026-12-02,B,-10,120'))).toBe('unchecked');
  });
  it('is unchecked when both directions fit', async () => {
    expect(await is(j(G, '2026-12-01,In,500,1500', '2026-12-05,Out,-500,1000'))).toBe('unchecked');
    expect(await is(j(G, '2026-12-05,In,10,110', '2026-12-03,Out,-10,100', '2026-12-01,In,10,110'))).toBe('unchecked');
  });
});

describe('an opening line', () => {
  it('above every line fixes file order', async () => {
    expect(await is(j(H, '01/12/2026,Balance brought forward,,,1000', '01/12/2026,A,100,,1000', '01/12/2026,B,50,,1100'), 'standard_bank')).toBe('unchecked');
    const newest = j(H, 'Opening balance,,,,5000.00', S2, S1);
    expect(await is(newest, 'standard_bank')).toBe('unchecked');
  });
  it('below every line fixes reverse order', async () => {
    const reverse = await outcome(j(H, S2, S1, '01/12/2026,Opening balance,,,5000.00'), 'standard_bank');
    expect([reverse.is, reverse.held]).toEqual(['checked', []]);
    expect(await is(j(H, S1, S2, 'Opening balance,,,,5000.00'), 'standard_bank')).toBe('unchecked');
  });
  it('is what the first payment is compared with', async () => {
    const one = await outcome(j(G, '2026-12-01,Balance brought forward,,100', '2026-12-01,A,-10,90'));
    expect([one.is, one.held]).toEqual(['checked', []]);
    expect(await is(j(G, '2026-12-01,Balance brought forward,,100', '2026-12-01,A,-1,90'))).toBe('unchecked');
  });
  it('is a starting point when it is dated and reads 0.00', async () => {
    const out = await outcome(j(G, '2026-12-01,Opening balance,0.00,100', '2026-12-01,A,-10,90'));
    expect([out.is, out.held, out.note]).toEqual(['checked', [], undefined]);
  });
  it('leaves the file unchecked when its figure cannot be read', async () => {
    expect(await is(j('Opening balance:,R 1 000.00', G, '2026-12-01,Rent,-100,900', '2026-12-02,Fee,-10,890'))).toBe('unchecked');
  });
  it('counts above the header, with its figure in the balance column or on its own', async () => {
    for (const line of ['Opening balance,,,1000', 'Opening balance:,1000']) {
      expect(await is(j(line, G, '2026-12-01,Rent,-1,900', '2026-12-02,Fee,-10,890')), line).toBe('unchecked');
    }
    const matching = await outcome(j('Opening balance:,1000', G, '2026-12-01,Rent,-100,900', '2026-12-02,Fee,-10,890'));
    expect([matching.is, matching.held, matching.note]).toEqual(['checked', [], undefined]);
  });
});

describe('a dated line above the header', () => {
  const body = [G, '2026-12-02,A,-10,90', '2026-12-03,B,-20,70'];
  it('refuses the file when it carries a figure', async () => {
    for (const line of ['2026-12-01,Rent,,100', '31/12/2026,Closing balance,,70', '2026-13-01,Rent,,100']) {
      expect(await is(j(line, ...body)), line).toBe('refused');
    }
  });
  it('is the opening balance when it is an opening line', async () => {
    const out = await outcome(j('2026-12-01,Opening balance,,100', ...body));
    expect([out.is, out.held]).toEqual(['checked', []]);
    expect(await is(j('2026-12-01,Opening balance,,100', G, '2026-12-02,B,-20,70', '2026-12-01,A,-10,90'))).toBe('unchecked');
  });
  it('leaves a title or account line without a dated figure alone', async () => {
    for (const line of ['Statement 01/12/2026 to 31/12/2026', 'Statement date,31/12/2026', 'Account:, 62000000000, [Cheque]',
      'Period,01/12/2026,31/12/2026', '01/12/2026,31/12/2026']) {
      expect(await is(j(line, ...body)), line).toBe('checked');
    }
  });
});

describe('a dated line with no amount', () => {
  it.each<[BankFormat, string]>([
    ['generic', j(G, '2026-12-01,A,10,110', '2026-12-02,Rent,,105', '2026-12-03,B,-10,100')],
    ['standard_bank', j(H, S1, '02/12/2026,Rent,,,4000.00', S2)],
    ['capitec', j(H, S1, '02/12/2026,Rent,,,', S2)],
    ['nedbank', j(N, '2026-12-01,2026-12-01,A,100.00,,4900.00', '2026-12-02,2026-12-02,Rent,,,4000.00')],
    ['fnb', j(F, '2026/12/01,A,-100.00,4900.00,r', '2026/12/02,Rent,,4000.00,r')],
    ['absa', j('a,b,Description1,d,e,f', '1,2026-12-01,A,,-10.00,990.00', '1,2026-12-02,Rent,,,900.00')],
  ])('refuses the file when it has a description (%s)', async (format, csv) => {
    expect((await outcome(csv, format)).message).toContain('has a date and a description but no amount');
  });
  it('says what to do about the line', async () => {
    expect((await outcome(j(H, S1, '22/12/2026,Generated by Internet Banking', S2), 'standard_bank')).message).toBe(
      'Line 3 has a date and a description but no amount. If it is not a transaction, delete that line from the file and import it again.'
      + ' Otherwise export the statement from your bank again.');
  });
  it('refuses the file when it stands between two copies of a header', async () => {
    expect(await is(j(H, '01/12/2026,Rent', H, S1, S2), 'standard_bank')).toBe('refused');
  });
  it('refuses the file when it is described as an available balance', async () => {
    const nedbank = j(N, '2026-12-01,2026-12-01,Available balance,,,100', '2026-12-02,2026-12-02,A,10,,90', '2026-12-03,2026-12-03,B,20,,70');
    expect(await is(nedbank, 'nedbank')).toBe('refused');
    expect(await is(j(G, '2026-12-01,Available funds,,100', '2026-12-02,A,-10,90'))).toBe('refused');
  });
  it('is a starting point when its description is an opening or closing label', async () => {
    expect(await is(j(G, '2026-12-01,Opening Balance,,100', '2026-12-01,A,-10,90', '2026-12-01,Closing balance,,90'))).toBe('checked');
    expect(await is(j(G, '2026-12-01,b/f,,100', '2026-12-01,A,-10,90'))).toBe('unchecked');
  });
});

describe('a line that is not a transaction', () => {
  const file = (line: string) => j(G, 'Opening balance,,,1000', '2026-12-01,A,-10,990', '2026-12-02,B,-20,970', line);
  it.each([
    ',Total Energies,-70,900,ref', 'Current balance,,,970', 'Closing Bal,,,970', 'Grand total,,-30,',
    'Subtotal,,-30,', 'Number of transactions,,2,', 'Page,2,3', 'Pending,Uber,-50.00,', ',Total,-70,900', 'Total,x,-70,',
    'Closing balance,,-70,900', 'Closing balance,,970,-30',
  ])('with a figure and no known label leaves the file unchecked: %s', async (line) => {
    expect(await is(file(line))).toBe('unchecked');
  });
  it.each(['Total,,-30,', 'Totals:,,-30,', 'Total debits,,-30,', ',Total,-30,', 'Closing balance,,,970', 'Page 2 of 3,,,'])(
    'leaves the file checked: %s', async (line) => {
      expect(await is(file(line))).toBe('checked');
    },
  );
  it('leaves the file unchecked above the header of a fixed-position layout', async () => {
    expect(await is(j('Invented Bank,Statement', 'Account 9,period,2026,12', H, S1, S2), 'standard_bank')).toBe('unchecked');
  });
  it('refuses a dated line above the header that cannot be read', async () => {
    expect(await is(j('Invented Bank', 'x', '31/31/2026,a,1.00,,2.00', H, S1, S2), 'standard_bank')).toBe('refused');
  });
  it('refuses a line dated beyond the ledger dates', async () => {
    expect((await outcome(j(H, S1, '02/12/10000,B,,250.00,5150.00'), 'standard_bank')).message).toContain('Line 3');
  });
  it('refuses an unmatched quote', async () => {
    expect(await is(file('note,"open,1,'))).toBe('refused');
    expect(await is(file('2026-12-03,Closing balance,,"970'))).toBe('refused');
  });
  it('refuses a figure on a line that starts with a date that does not exist', async () => {
    expect(await is(j(G, '2026-12-01,A,-10,5150.00', '2026-13-03,TOTAL SEA POINT,-500.00,4650.00'))).toBe('refused');
    expect(await is(j(H, S1, S2, '2026-13-03,TOTAL,500.00,,4650.00'), 'standard_bank')).toBe('refused');
  });
});

describe('running balances', () => {
  it.each(['Available balance', 'Available funds', 'Opening Balance', 'Closing Balance', 'Current Balance'])(
    'does not read a column named %s', async (name) => {
      const header = `Date,Description,Amount,${name}`;
      expect(await is(j(header, '2026-12-01,Deposit,100.00,1100.00', '2026-12-02,ATM,-40.00,1010.00'))).toBe('unchecked');
      expect(await is(j(`Date,Description,Debit,Credit,${name}`, S1, S2), 'standard_bank')).toBe('unchecked');
    },
  );
  it.each(['Balance', 'Running  Balance', 'Balance (R)', 'Account Balance', 'Saldo'])('reads a column named %s', async (name) => {
    expect(await is(j(`Date,Description,Amount,${name}`, '2026-12-01,A,-100,4900', '2026-12-02,B,250,5150'))).toBe('checked');
  });
  it('reads a fixed-position running balance named with extra spaces', async () => {
    expect(await is(j('Date,Description,Debit,Credit,Running  Balance', S1, S2), 'standard_bank')).toBe('checked');
  });
  it('is unchecked when a transaction has no balance of its own', async () => {
    expect(await is(j(G, '2026-12-01,A,30,130', '2026-12-01,B,-10,120', '2026-12-02,D,-10,', '2026-12-02,C,20,140', '2026-12-03,E,5,135'))).toBe('unchecked');
    expect(await is(j(H, S1, '02/12/2026,B,50.00,,', '03/12/2026,C,,250.00,5100.00'), 'standard_bank')).toBe('unchecked');
  });
  it('looks for pending lines at both ends when the first and last line share a date', async () => {
    expect(await is(j(G, '2026-12-01,Pending,-5,0', '2026-12-02,X,-10,980', '2026-12-01,Y,-10,990'))).toBe('unchecked');
  });
});

describe('a figure a spreadsheet left a fraction off a cent', () => {
  it('is read as that cent', async () => {
    const out = await outcome(j(G, 'Opening balance,,,20', '2026-12-01,A,-19.990000000000002,0.010000000000000009', '2026-12-02,B,0.30000000000000004,0.31000000000000005'));
    expect([out.is, out.parsed!.transactions.map((t) => t.balance)]).toEqual(['checked', [0.01, 0.31]]);
  });
  it('is still refused with a real third decimal', async () => {
    expect(await is(j(G, '2026-12-01,A,-10.005,990.00', '2026-12-02,B,-10.00,980.00'))).toBe('refused');
  });
});

describe('an FNB header read by name', () => {
  const rows = ['2026/12/02,-200.00,900.00,Rent B', '2026/12/01,100.00,1100.00,Pay A'];
  const history = j('ACCOUNT TRANSACTION HISTORY', '', 'Name:, A Person, X', 'Account:, 62000000000, [Cheque]',
    'Balance:, 900.00, 900.00', '', 'Date, Amount, Balance, Description', ...rows);

  it.each<BankFormat>(['unknown', 'fnb'])('is found below the title, name, account and balance lines (%s)', async (format) => {
    const out = await outcome(history, format);
    expect([out.is, out.held, out.note]).toEqual(['checked', ['Pay A'], NOTE(9)]);
  });
  it('is read with quoted names and without a reference column', async () => {
    const out = await outcome(j('"Date","Amount","Balance","Description"', ...rows), 'fnb');
    expect(out.parsed!.transactions.map((t) => [t.amount, t.balance, t.description])).toEqual([[-200, 900, 'Rent B'], [100, 1100, 'Pay A']]);
  });
  it('takes a line with an unquoted comma in the last column, stores its own cells and leaves the file unchecked', async () => {
    const out = await outcome(j(ADBD, '2026/12/01,100.00,1100.00,Pay A', '2026/12/02,-200.00,900.00,Shop,Cape Town'), 'fnb');
    expect([out.is, out.parsed!.transactions[1]!.description]).toEqual(['unchecked', 'Shop']);
    const referenced = await outcome(j('Date,Description,Amount,Balance,Reference', '2026/12/02,Shop,-200.00,900.00,INV 7,Cape Town'), 'fnb');
    const [tx] = referenced.parsed!.transactions;
    expect([referenced.is, tx!.description, tx!.reference]).toEqual(['unchecked', 'Shop', 'INV 7']);
  });
  it.each<BankFormat>(['unknown', 'fnb'])('takes lines of only commas as blank when the header is searched for (%s)', async (format) => {
    const csv = j('ACCOUNT TRANSACTION HISTORY', ',,,', 'Name:, A Person, X', 'Account:, 62000000000, [Cheque]', 'Balance:, 900.00, 900.00',
      ',,,', 'Date, Amount, Balance, Description', ...rows);
    const out = await outcome(csv, format);
    expect([out.is, out.parsed!.transactions.map((t) => t.amount)]).toEqual(['checked', [-200, 100]]);
  });
  it('keeps the opening and closing balance of an Account Balance column', async () => {
    const out = await outcome(j('"Date","Description","Amount","Account Balance","Reference"',
      '2026/12/01,Pay,100.00,1100.00,A', '2026/12/02,Rent,-200.00,900.00,B'), 'fnb');
    expect(out.parsed!.statementBalances).toMatchObject({ source: 'running_balance', openingCents: 100000, closingCents: 90000 });
  });
  it('refuses extra cells when the file has no running balance', async () => {
    expect(await is(j('Date,Amount,Description', '2026/12/01,-1,243.50,Shop'), 'fnb')).toBe('refused');
  });
  it.each([
    '2026/12/01,-1,243.50,900.00,Shop', '2026/12/01,-1,243.50,900.00,', '2026/12/01,-1,243.50,900.00',
    '2026/12/01,-100.00,1,243.50,Shop', '2026/12/01,-100.00,1,243.50,', '2026/12/01,-1,234,900,',
  ])('never takes an unquoted thousands comma as checked, even alone on an opening line that fits: %s', async (row) => {
    for (const opening of ['244.50', '1', '1001']) {
      expect(await is(j(ADBD, `Opening balance,,${opening},`, row), 'fnb'), row).not.toBe('checked');
    }
  });
  it('does the same where the column after the balance is a reference', async () => {
    const header = 'Date,Description,Amount,Balance,Reference';
    for (const row of ['2026/12/02,Rent,-1,243.50,-999.00,', '2026/12/02,Rent,-1,243.50,-999.00']) {
      expect(await is(j(header, 'Opening balance,,,254.50,', '2026/12/01,A,-10.00,244.50,R1', row)), row).toBe('unchecked');
    }
    expect(await is(j(header, '2026/12/01,A,-10,990,10001,', '2026/12/02,B,-10,980,INV2,'))).toBe('unchecked');
    expect(await is(j(header, '2026/12/01,A,-10,990,10001', '2026/12/02,B,-10,980,INV2,'))).toBe('checked');
  });
  it('keeps refusing a fixed-position layout whose header is in another order', async () => {
    expect(await is(j('Date,Description,Credit,Debit,Balance', S1, S2), 'standard_bank')).toBe('refused');
  });
  it('looks for a fixed-position header in the same number of lines as detection', async () => {
    const titles = ['a', 'b', 'c', 'd', 'e'];
    expect(await is(j(...titles, '', H, S1, S2), 'standard_bank')).toBe('checked');
    expect(await is(j(...titles, 'f', H, S1, S2), 'standard_bank')).toBe('unchecked');
  });
});

describe('the oldest line without an opening line', () => {
  const HELD = (note: number, description: string) => ({ held: [description], note: NOTE(note) });
  it('is the last line of a newest-first file', async () => {
    expect(await outcome(j(H, S3, S2, S1), 'standard_bank')).toMatchObject(HELD(4, 'A'));
  });
  it('is the last line of a one-day file that joins in reverse, counting blank lines on top', async () => {
    expect(await outcome(j('', G, '2026-12-01,B,-20,970', '2026-12-01,A,-10,990'))).toMatchObject(HELD(4, 'A'));
  });
  it('is the first line of an oldest-first file', async () => {
    expect(await outcome(j(H, S1, S2), 'standard_bank')).toMatchObject(HELD(2, 'A'));
  });
  it('is held even when it reads 0.00', async () => {
    expect(await outcome(j(G, '2026-12-01,Zero,0,100', '2026-12-02,B,10,110'))).toMatchObject(HELD(2, 'Zero'));
  });
  it('is worded for before an import', () => {
    expect(beforeImport(NOTE(2))).toContain('This import will not post it automatically.');
  });
});
