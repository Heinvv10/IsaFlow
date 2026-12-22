/**
 * Bank statement CSV: a file with misaligned rows (values past the header's last column, or both a debit and a
 * credit on one line) is refused whole. Every value below is invented.
 */
import { describe, it, expect } from 'vitest';
import { parseStatement } from '@/modules/accounting/services/bank/bankStatementParseService';
import { parseCsvLines, refuseMisalignedRows } from '@/modules/accounting/utils/bankCsvParserUtils';
import { StatementNotImportableError } from '@/modules/accounting/services/bank/bankStatementImportErrors';
import type { BankFormat } from '@/modules/accounting/types/bank.types';

const parse = (lines: string[], bankFormat?: BankFormat) =>
  parseStatement({ fileType: 'csv', csvContent: lines.join('\n'), bankFormat });

const refusal = async (lines: string[], bankFormat?: BankFormat): Promise<string> => {
  const err = await parse(lines, bankFormat).then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(StatementNotImportableError);
  return (err as Error).message;
};

const amounts = async (lines: string[], bankFormat?: BankFormat) => {
  const result = await parse(lines, bankFormat);
  expect(result.errors).toEqual([]);
  return result.transactions.map((t) => t.amount);
};

interface Layout {
  name: string;
  format: BankFormat;
  header: string;
  /** A line with the given money cell(s); `value` is already CSV text. */
  debit: (value: string) => string;
  credit: (value: string) => string;
}

const debitCredit = (name: string, format: BankFormat, header: string, lead: string): Layout => ({
  name, format, header,
  debit: (v) => `${lead},${v},,5000.00`,
  credit: (v) => `${lead},,${v},5000.00`,
});

const signed = (name: string, format: BankFormat, header: string, lead: string, tail = '5000.00'): Layout => ({
  name, format, header,
  debit: (v) => `${lead},${v.startsWith('"') ? `"-${v.slice(1)}` : `-${v}`},${tail}`,
  credit: (v) => `${lead},${v},${tail}`,
});

const DEBIT_CREDIT_LAYOUTS: Layout[] = [
  debitCredit('Standard Bank', 'standard_bank', 'Date,Description,Debit,Credit,Balance', '01/12/2026,Rent'),
  debitCredit('Capitec', 'capitec', 'Date,Description,Debit,Credit,Balance', '01/12/2026,Rent'),
  debitCredit('Nedbank', 'nedbank',
    'Transaction Date,Value Date,Transaction Description,Debit Amount,Credit Amount,Balance', '2026-12-01,2026-12-01,Rent'),
];

const LAYOUTS: Layout[] = [
  ...DEBIT_CREDIT_LAYOUTS,
  signed('FNB', 'fnb', 'Date,Description,Amount,Balance,Reference', '2026/12/01,Rent', '5000.00,R1'),
  signed('generic', 'generic', 'Date,Description,Amount,Balance', '2026-12-01,Rent'),
  signed('ABSA current', 'absa', 'Account Number,Transaction Date,Description,Amount,Balance', '40550000,20261201,Rent'),
  signed('ABSA legacy', 'absa', 'Account Number,Date,Description1,Description2,Amount,Balance', '40550000,20261201,Rent,Unit 4'),
  signed('ABSA positional', 'absa', 'Acc,When,What,More,Value,Running', '40550000,20261201,Rent,Unit 4'),
];

describe.each(LAYOUTS)('$name', ({ format, header, debit, credit }) => {
  it('refuses an unquoted thousands comma on money out', async () => {
    const message = await refusal([header, debit('100.00'), debit('1,234.50')], format);
    expect(message).toMatch(/nothing was imported/i);
    expect(message).toMatch(/row 3\b/i);
  });

  it('refuses an unquoted thousands comma on money in', async () => {
    expect(await refusal([header, credit('1,234.50')], format)).toMatch(/row 2\b/i);
  });

  it('reads quoted amounts in full', async () => {
    expect(await amounts([header, debit('"1,234.50"'), credit('"1,234.50"')], format)).toEqual([-1234.5, 1234.5]);
  });

  it('allows blank cells past the last column', async () => {
    expect(await amounts([header, `${debit('100.00')},,,`], format)).toEqual([-100]);
  });

  it('allows a header with trailing empty columns', async () => {
    expect(await amounts([`${header},,`, `${debit('100.00')},,`, credit('200.00')], format)).toEqual([-100, 200]);
  });

  it('refuses a value under a trailing empty header column', async () => {
    await refusal([`${header},,`, debit('1,234.50')], format);
  });

  it('refuses a misaligned line even when another fault would have rejected it alone', async () => {
    await refusal([header, debit('100.00'), `${debit('100.00').replace('Rent', 'Smith, J, abc')}`], format);
  });
});

describe.each(DEBIT_CREDIT_LAYOUTS)('$name, separate debit and credit', ({ format, header, debit }) => {
  it('refuses a line carrying both amounts', async () => {
    const both = debit('100.00').replace(',,5000.00', ',50.00,5000.00');
    expect(await refusal([header, both], format)).toMatch(/row 2\b.*both a debit and a credit/i);
  });

  it('refuses a shifted line that fits the header because the balance is missing', async () => {
    const short = debit('1,234.50').replace(',,5000.00', ',');
    expect(await refusal([header, short], format)).toMatch(/both a debit and a credit/i);
  });

  it('allows a zero or blank other side', async () => {
    const zero = debit('100.00').replace(',,5000.00', ',0.00,5000.00');
    expect(await amounts([header, zero, debit('100.00')], format)).toEqual([-100, -100]);
  });
});

describe('the refusal message', () => {
  const header = 'Date,Description,Debit,Credit,Balance';
  const bad = '01/12/2026,Rent,1,234.50,,5000.00';
  const both = '01/12/2026,Rent,10.00,20.00,5000.00';

  it('names every bad row under its fault and says what to do', async () => {
    const message = await refusal([header, bad, '02/12/2026,Fee,5.00,,4995.00', both, bad], 'standard_bank');
    expect(message).toMatch(/rows 2, 5 have values past the last column/i);
    expect(message).toMatch(/row 4 has both a debit and a credit/i);
    expect(message).toContain('"1,234.50"');
  });

  it('caps a long list', async () => {
    const message = await refusal([header, ...Array<string>(50).fill(bad)], 'standard_bank');
    expect(message).toContain('and 30 more');
    expect(message).not.toMatch(/\b22\b/);
  });

  it('is raised on auto-detected formats too', async () => {
    await refusal([header, bad]);
    await refusal(['Date,Description,Amount,Balance', '2026-12-01,Rent,-1,234.50,5000.00']);
  });
});

describe('long files', () => {
  const headerLike = Array<string>(5000).fill('Date,Amount,,,');
  const row = '01/12/2026,Rent,1.00,,9.00';

  it('many header-like lines and no dated row: nothing to refuse', () => {
    expect(() => refuseMisalignedRows(parseCsvLines(headerLike.join('\n')), 5)).not.toThrow();
  });

  it('many header-like lines with a dated row after them: the first one is the header', () => {
    const lines = ['Date,Description,Debit,Credit,Balance,Branch', ...headerLike];
    expect(() => refuseMisalignedRows(parseCsvLines([...lines, `${row},Sandton`].join('\n')), 5)).not.toThrow();
    expect(() => refuseMisalignedRows(parseCsvLines([...lines, `${row},Sandton,x`].join('\n')), 5))
      .toThrow(/row 5002 has values past/i);
  });

  it('a very long run of lines above the first dated row is still checked', () => {
    const lines = parseCsvLines(`${'note\n'.repeat(300_000)}${row},extra`);
    expect(() => refuseMisalignedRows(lines, 5)).toThrow(StatementNotImportableError);
  });
});

describe('lines that are not data rows stay allowed', () => {
  const header = 'Date,Description,Amount,Balance';
  const row = '2026-12-01,Rent,-100.00,5000.00';

  it('preamble wider than the header, and a footer', async () => {
    const lines = ['Invented Bank,Statement,Export,Version,2,Page,1', header, row, '', 'End,of,export,no,more,lines'];
    const result = await parse(lines, 'generic');
    expect(result.transactions.map((t) => t.amount)).toEqual([-100]);
  });

  it('a preamble carrying dates above the header', async () => {
    const lines = ['Statement period,01/12/2026,31/12/2026', 'Date,31/12/2026', header, row];
    expect((await parse(lines, 'generic')).transactions.map((t) => t.amount)).toEqual([-100]);
  });

  it.each(['standard_bank', 'capitec', 'nedbank', 'fnb'] as const)(
    '%s: title lines above the header do not narrow the file', async (format) => {
      const cells = {
        standard_bank: ['Date,Description,Debit,Credit,Balance,Branch', '01/12/2026,Rent,100.00,,5000.00,Sandton'],
        capitec: ['Date,Description,Debit,Credit,Balance,Branch', '01/12/2026,Rent,100.00,,5000.00,Sandton'],
        nedbank: ['Transaction Date,Value Date,Description,Debit,Credit,Balance,Branch',
          '2026-12-01,2026-12-01,Rent,100.00,,5000.00,Sandton'],
        fnb: ['Date,Description,Amount,Balance,Reference,Branch', '2026/12/01,Rent,-100.00,5000.00,R1,Sandton'],
      }[format];
      const result = await parse(['Invented Bank', 'Statement date,31/12/2026', ...cells], format);
      expect(result.transactions.map((t) => t.amount)).toEqual([-100]);
      expect(result.errors).toHaveLength(2); // the second title line and the header, as before
    });

  it('a Total row and a closing balance row wider than the header', async () => {
    const lines = [header, row, 'Total,,,,,-100.00', 'Closing balance,31/12/2026,,,,5000.00'];
    expect(await amounts(lines, 'generic')).toEqual([-100]);
  });

  it.each([
    ['standard_bank', '01/12/2026,Rent,100.00,,5000.00'],
    ['capitec', '01/12/2026,Rent,100.00,,5000.00'],
    ['nedbank', '2026-12-01,2026-12-01,Rent,100.00,,5000.00'],
    ['fnb', '2026/12/01,Rent,-100.00,5000.00,R1'],
    ['absa', '40550000,20261201,Rent,Unit 4,-100.00,5000.00'],
  ] as const)('%s without a header line: the first line is skipped as before', async (format, line) => {
    const result = await parse([line.replace('Rent', 'First').replace(',5000.00', ''), line, line], format);
    expect(result.transactions.map((t) => t.amount)).toEqual([-100, -100]);
  });

  it('refuses a misaligned line in a file without a header line', async () => {
    await refusal(['01/12/2026,A,1.00,,9.00', '01/12/2026,Rent,1,234.50,,5000.00'], 'standard_bank');
  });

  it('a header may leave a column the layout reads unnamed', async () => {
    const result = await parse(['Date,Description,Amount,Balance,', '2026/12/01,Rent,-100.00,5000.00,R1'], 'fnb');
    expect(result.transactions.map((t) => [t.amount, t.reference])).toEqual([[-100, 'R1']]);
  });

  it('a footer that looks like column names is not taken for the header', async () => {
    await refusal(['Datum,Omskrywing,Debiet,Krediet,Saldo', '01/12/2026,Rent,1,234.50,,5000.00', 'Date,Total debits'],
      'standard_bank');
  });

  it('a date written with a leading apostrophe still marks a data row', async () => {
    await refusal(['Date,Description,Debit,Credit,Balance', "'01/12/2026,Rent,1,234.50,,5000.00"], 'standard_bank');
  });

  it('a date with a time still marks a data row', async () => {
    await refusal([header, '2026-12-01 00:00,Rent,-1,234.50,5000.00'], 'generic');
  });

  it('a wrong bank hint whose date layout differs is still reported as nothing read', async () => {
    const message = await refusal([header, row], 'capitec');
    expect(message).toMatch(/no transactions/i);
    expect(message).not.toMatch(/both a debit and a credit/i);
  });

  it('keeps reporting other row faults one by one', async () => {
    const result = await parse([header, row, 'not-a-date,Fee,-1.00,4999.00', '2026-12-02,Fee,abc,4999.00'], 'generic');
    expect(result.transactions).toHaveLength(1);
    expect(result.errors.map((e) => e.row)).toEqual([3, 4]);
  });
});
