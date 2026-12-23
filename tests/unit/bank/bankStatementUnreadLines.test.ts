import { describe, expect, it } from 'vitest';
import { parseStatement } from '@/modules/accounting/services/bank/bankStatementParseService';
import { totalLineNotes, unreadLineErrors } from '@/modules/accounting/services/bank/bankStatementUnreadLines';
import { parseABSAStatement } from '@/modules/accounting/utils/bankCsvParserAbsa';
import { parseGenericStatement } from '@/modules/accounting/utils/bankCsvParserGeneric';
import type { CsvRead } from '@/modules/accounting/types/bankParse.types';

const PLAIN = 'Date,Description,Amount';
const WITH_BALANCE = 'Date,Description,Amount,Balance';
const REF = 'Date,Description,Reference,Amount';
const REF_BALANCE = 'Date,Description,Reference,Amount,Balance';

/** Is this line reported, under its header and after the good lines given? */
const listed = (header: string, line: string, good: string[] = [], parse = parseGenericStatement) => {
  const read = parse([header, ...good, line].join('\n'));
  expect(read.transactions).toHaveLength(good.length);
  expect(read.errors).toHaveLength(1);
  return unreadLineErrors(read.errors, read.csvRead).length === 1;
};

describe('unreadLineErrors', () => {
  it.each([
    [WITH_BALANCE, '2026-11-01,Opening balance,,1000.00'],
    [WITH_BALANCE, '2026-11-04,b/f,,'],
    [WITH_BALANCE, 'Opening balance,,,1000.00'],
    [REF_BALANCE, ',,Closing balance,,970.00'],
    [REF_BALANCE, '2026-11-01,Opening balance,Brought over,,1000.00'],
    [PLAIN, ',Closing balance'],
    ['Date,Description1,Description2,Amount', ',,Closing balance,'],
  ])('keeps quiet: %s / %s', (header, line) => expect(listed(header, line)).toBe(false));
  it.each([
    ['a number as the description', REF_BALANCE, ',0821234567,Closing balance,,-5000.00'],
    ['a figure and no Balance column', 'Date,Description,Amount,Reference,Notes', ',Closing balance,,,-5000.00'],
    ['a figure where the reference stands', REF, ',Closing balance,-5000.00,'],
    ['a figure in a Fee column', 'Date,Description,Amount,Fee,Balance', '2026-11-01,Closing balance,,-5.00,970.00'],
    ['a figure where the date stands', PLAIN, '-5000.00,Closing balance'],
    ['a digit in the reference', REF_BALANCE, '2026-11-01,Opening balance,Statement 12,,1000.00'],
    ['other words in the description', REF, ',Pay Supplier,Closing balance,'],
    ['other words and no description', REF, '3 Desember 2026,,Closing balance,'],
    ['other words, no description and no figure', REF, ',,Closing balance,,Pay Supplier'],
    ['two description columns, not a label together', 'Date,Description1,Description2,Amount', ',Pay Supplier,Closing balance,'],
    ['the label in the first of two description columns only', 'Date,Description1,Description2,Amount', ',Closing balance,Pay Supplier,'],
    ['an amount without a digit', PLAIN, ',Closing balance,abc'],
    ['no label', PLAIN, ',Stray words,'],
  ])('lists the line with %s', (_why, header, line) => expect(listed(header, line)).toBe(true));
  const ABSA = 'Account Number,Transaction Date,Description,Amount,Balance';
  const ABSA_REF = 'Account Number,Transaction Date,Description,Reference,Amount,Balance';
  const PAID = ['4055123456,2026/10/08,Rent,-10.00,2990.00', '4055123456,2026/10/09,Fee,-10.00,2980.00'];
  const PAID_REF = ['4055123456,2026/10/08,Rent,a,-10.00,2990.00', '4055123456,2026/10/09,Fee,b,-10.00,2980.00'];
  const FEE = 'Date,Description,Amount,Fee,Balance';
  const VALUE = 'Date,Value Date,Description,Amount,Balance';
  it.each([
    ['the account number of every row', ABSA, '4055123456,2026/10/08,Opening balance,,3000.00', PAID, parseABSAStatement],
    ['the account number of the only row', ABSA, '4055123456,2026/10/08,Opening balance,,3000.00', [PAID[0]!], parseABSAStatement],
    ['a number under ACCOUNT NO', `ACCOUNT NO,${WITH_BALANCE}`, '4055123456,2026-10-08,Opening balance,,3000.00', ['4055123456,2026-10-08,Rent,-10.00,2990.00'], parseGenericStatement],
    ['a number under Account', `Account,${WITH_BALANCE}`, '4055123456,2026-10-08,Opening balance,,3000.00', ['4055123456,2026-10-08,Rent,-10.00,2990.00'], parseGenericStatement],
    ['a value date', VALUE, '2026-10-08,2026-10-08,Opening balance,,3000.00', [], parseGenericStatement],
    ['a day-first value date', VALUE, '2026-10-08,08/10/2026,Opening balance,,3000.00', [], parseGenericStatement],
    ['a zero fee', FEE, '2026-10-08,Opening balance,,0.00,3000.00', [], parseGenericStatement],
    ['a zero with a decimal comma', FEE, '2026-10-08,Opening balance,,"0,00",3000.00', [], parseGenericStatement],
    ['a zero in the amount column', PLAIN, ',Closing balance,0.00', [], parseGenericStatement],
  ])('keeps quiet beside %s', (_why, header, line, good, parse) => expect(listed(header, line, good, parse)).toBe(false));
  it.each([
    ['a number as the description', ABSA_REF, '4055123456,,0821234567,Closing balance,,-5000.00', PAID_REF],
    ['an amount and the label in the reference', ABSA_REF, '4055123456,,Pay Supplier,Closing balance,-5000.00,', PAID_REF],
    ['a number in the reference', ABSA_REF, '4055123456,2026/10/08,Opening balance,12,,3000.00', PAID_REF],
    ['another account number', ABSA, '4055999999,2026/10/08,Opening balance,,3000.00', PAID],
    ['one of two account numbers in the file', ABSA, '4055123456,2026/10/08,Opening balance,,3000.00', [PAID[0]!, '4055999999,2026/10/09,Fee,-10.00,2980.00']],
    ['an account number and no other row', ABSA, '4055123456,2026/10/08,Opening balance,,3000.00', []],
  ])('lists an ABSA line with %s', (_why, header, line, good) => expect(listed(header, line, good, parseABSAStatement)).toBe(true));
  const PHONE = '2026-10-08,Rent,0821234567,-10.00,2990.00';
  it.each([
    ['of the only row, repeated in the reference', REF_BALANCE, '2026-10-09,Closing balance,0821234567,,2990.00', [PHONE]],
    ['that every row holds in the reference', REF_BALANCE, '2026-10-09,Closing balance,0821234567,,2990.00', [PHONE, PHONE]],
    ['under a header that only starts with account', `Accounting code,${WITH_BALANCE}`, '7000,2026-10-09,Closing balance,,2990.00', ['7000,2026-10-08,Rent,-10.00,2990.00']],
    ['in a description column headed account', 'Date,Description,Description Account,Amount,Balance', '2026-10-09,Closing balance,0821234567,,2990.00', [PHONE, PHONE]],
  ])('lists the line with a number %s', (_why, header, line, good) => expect(listed(header, line, good)).toBe(true));
  it.each([
    ['a date with more after it', VALUE, '2026-10-08,08/10/2026 5000,Opening balance,,3000.00'],
    ['a date that does not exist', VALUE, '2026-10-08,40/40/2026,Opening balance,,3000.00'],
    ['a fee that is not zero', FEE, '2026-10-08,Opening balance,,0.50,3000.00'],
    ['a number that starts with zero', FEE, '2026-10-08,Opening balance,,0821234567,3000.00'],
    ['only zeros in a long number', FEE, '2026-10-08,Opening balance,,0000000,3000.00'],
  ])('lists the line with %s', (_why, header, line) => expect(listed(header, line)).toBe(true));
  const OPENING = (date: string) => `${date},Opening balance,,3000.00`;
  it.each(['09 Oct 2026', '9 October 2026', '9 Sept 2026', '2026/10/08 00:00', '08/10/2026 14:30:05', '2026-10-08T14:30', '08-10-2026', '20261008'])(
    'keeps quiet on a balance line dated %s, in the date column and beside it', (date) => {
      expect(listed(WITH_BALANCE, OPENING(date))).toBe(false);
      expect(listed(VALUE, `2026-10-08,${date},Opening balance,,3000.00`)).toBe(false);
    });
  it.each(['2026-10-09 5000.00', '09 Oct 2026 5000', '2026-10-09 24:00', '09 Marketing 2026', '9 Oct 5000', '9 Oct 50', '9 Oct-50',
    '09/10-5000', '5000/09/10', '5000 9 Oct 2026', '40 Oct 2026', '31 Feb 2026', '09-Oct-2026', '09 Oct 26', '2026-02-30', '08/10/1989', '2101-01-01',
    '2026-10-09 14:30 5000', '2026-10-09 14:305', '2026-10-0914:30', '2026-10-09-14:30', '2026-10-09 14.30', '9 14:30 Oct 2026', '09 Oct 14:30 2026', '９ Oct 2026', '2026-10-09 ５０００'])(
    'lists a balance line dated %s, in the date column and beside it', (date) => {
      expect(listed(WITH_BALANCE, OPENING(date))).toBe(true);
      expect(listed(VALUE, `2026-10-08,${date},Opening balance,,3000.00`)).toBe(true);
    });
  const HELD = (balance: string) => `2026-10-09,Closing balance,,${balance}`;
  it.each(['1080.00 -5000.00', 'Pay Smith -5000.00', '５０００', '1080.00 Cr', 'see statement'])(
    'lists a balance line with %s in the balance column', (balance) => expect(listed(WITH_BALANCE, HELD(balance))).toBe(true));
  it.each(['1 080.00', '"1,080.00"', '-5000.00', '-', ''])(
    'keeps quiet with %s in the balance column', (balance) => expect(listed(WITH_BALANCE, HELD(balance))).toBe(false));
  it.each([
    ['full-width digits in the reference', '2026-10-09,Closing balance,５０００,,1080.00'],
    ['a date outside the date column and the label in it', 'Opening balance,,2026-10-09,,1080.00'],
    ['a whole date as the only filled cell', '2026-10-09,,,,1080.00'],
    ['other words as the only filled cell', 'Stray words,,,,1080.00'],
    ['a label with a figure as the only filled cell', 'Closing balance 5000,,,,1080.00'],
  ])('lists the line with %s', (_why, line) => expect(listed(REF_BALANCE, line)).toBe(true));
  /** The line repeats what stands in the named column of every transaction line. */
  const repeated = (name: string, value: string) => listed(`Date,Description,Amount,${name},Balance`,
    `2026-10-09,Closing balance,,${value},2990.00`, [`2026-10-08,Rent,-10.00,${value},2990.00`, `2026-10-08,Fee,-10.00,${value},2980.00`]);
  it.each([
    ['Account', '4055123456'], ['account number', '4055 1234-56'], ['ACCOUNT NO', '405512'], ['Account No.', '4055123456'],
    ['Account Number', '******3456'], ['Account Number', 'XXXX3456'], ['Account', '40** **** 3456'], ['Account No', '••••-3456'],
  ])('keeps quiet beside the number under %s', (name, value) => expect(repeated(name, value)).toBe(false));
  it.each([
    ['Account Fee', '0.50'], ['Account Fee', '4055123456'], ['Amount in account currency', '4055123456'],
    ['Details Account', '4055123456'], ['Account Reference', '4055123456'], ['Account Number', '40551'],
    ['Account Number', 'ACC4055123456'], ['Account Number', '4055123456.00'], ['Account Number', 'R0.50'],
    ['Account Number', '*0.50'], ['Account Number', '**50'], ['Account Number', '-500000'], ['Account Number', '**5000,00'],
  ])('lists the line beside %s holding %s', (name, value) => expect(repeated(name, value)).toBe(true));
  it('lists an ABSA line that repeats the account number in the reference', () => expect(listed(ABSA_REF,
    '4055123456,2026/12/02,Closing balance,4055123456,,1080.00',
    ['4055123456,2026/12/01,Rent,a,-10.00,1090.00', '4055123456,2026/12/02,Fee,b,-10.00,1080.00'], parseABSAStatement)).toBe(true));
  const PAID_TOTAL = ['2026-10-07,Opening balance,0,3000.00', '2026-10-08,Rent,-10.00,2990.00', '2026-10-09,Fee,-10.00,2980.00'];
  // The check knows a total line by its label and its place; it never adds the lines up, so a wrong total passes too.
  it.each(['-20.00', '-500.00'])('notes a total line of %s instead of counting it as unread', async (total) => {
    const read = await parseStatement({ fileType: 'csv', bankFormat: 'generic', csvContent: [WITH_BALANCE, ...PAID_TOTAL, `,Total,${total},`].join('\n') });
    expect([read.unchecked, read.errors.length]).toEqual([undefined, 1]); // the error stays for what is stored
    expect(unreadLineErrors(read.errors, read.csvRead)).toEqual([]);
    expect(totalLineNotes(read.errors, read.csvRead)).toEqual(['This file has a total line whose figure was not checked.']);
  });
  it.each([
    [PLAIN, ',Total Energies,-5000.00'],
    [WITH_BALANCE, ',Total Energies,-5000.00,'],
    [WITH_BALANCE, '2026-10-09,Total Energies,x5000,'],
    [WITH_BALANCE, '2026-10-09,Total,x5000,'],
    [WITH_BALANCE, ',Total,-5000.00,2990.00'],
  ])('takes no transaction for a total line: %s / %s', (header, line) => {
    const read = parseGenericStatement(`${header}\n${line}`);
    expect([unreadLineErrors(read.errors, read.csvRead).length, totalLineNotes(read.errors, read.csvRead)]).toEqual([1, []]);
  });
  it('takes no line above the header for a total line', () => {
    const read = { lines: [['', 'Total', '-10.00', ''], ['Date', 'Description', 'Amount', 'Balance']], txLines: [], header: 1,
      dateColumn: 0, amountColumns: [2], descriptionColumns: [1], balanceColumn: 3, positional: false } as unknown as CsvRead;
    expect([unreadLineErrors([{ row: 1 }], read), totalLineNotes([{ row: 1 }], read)]).toEqual([[{ row: 1 }], []]);
  });
  it('reads the column names once per file, however many lines are unread', () => {
    /** How often the header and the description columns are read, for a file with that many unread lines. */
    const reads = (unread: number) => {
      const header = ['Date', 'Amount', ...Array.from({ length: 200 }, (_, i) => `Description${i}`)].join();
      const read = parseGenericStatement([header, ...Array.from({ length: unread }, () => ',,Closing balance')].join('\n'));
      expect(read.errors).toHaveLength(unread);
      let count = 0;
      const counted = <T extends object>(list: T) => new Proxy(list, { get: (target, key, self) => {
        if (typeof key === 'string' && /^\d+$/.test(key)) count++;
        return Reflect.get(target, key, self);
      } });
      const csvRead = read.csvRead!;
      csvRead.lines[csvRead.header] = counted(csvRead.lines[csvRead.header]!);
      csvRead.descriptionColumns = counted(csvRead.descriptionColumns);
      unreadLineErrors(read.errors, csvRead);
      return count;
    };
    expect(reads(100)).toBe(reads(1));
  });
  it('lists every error of a file that is not CSV', () => expect(unreadLineErrors([{ row: 1 }])).toHaveLength(1));
});

describe('unreadLineErrors, one cell of many shapes beside a balance label', () => {
  const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const DIGITS = '0123456789';
  const digits = (text: string, length: number) => text.length === length && [...text].every((c) => DIGITS.includes(c));
  const under = (text: string, limit: number) => digits(text, 2) && Number(text) < limit;
  /** The rule again, without the source's patterns: [year, month, day] of a date in an allowed form, or none. */
  const partsOf = (date: string): number[] | undefined => {
    const words = date.split(' ');
    if (words.length === 3) {
      const [day, name, year] = words as [string, string, string];
      const month = MONTHS.findIndex((m) => [m, m.slice(0, 3), m === 'september' ? 'sept' : m].includes(name.toLowerCase())) + 1;
      return (digits(day, 1) || digits(day, 2)) && digits(year, 4) ? [Number(year), month, Number(day)] : undefined;
    }
    if (digits(date, 8)) return [Number(date.slice(0, 4)), Number(date.slice(4, 6)), Number(date.slice(6))];
    for (const separator of ['-', '/']) {
      const [a = '', b = '', c = '', more] = date.split(separator);
      if (more !== undefined || !digits(b, 2)) continue;
      if (digits(a, 4) && digits(c, 2)) return [Number(a), Number(b), Number(c)];
      if (digits(a, 2) && digits(c, 4)) return [Number(c), Number(b), Number(a)];
    }
    return undefined;
  };
  const wholeDate = (cell: string) => {
    const cut = Math.max(cell.lastIndexOf(' '), cell.lastIndexOf('T'));
    const [hour = '', minute, second, more] = cell.slice(cut + 1).split(':');
    const timed = cut > 0 && minute !== undefined && more === undefined
      && under(hour, 24) && under(minute, 60) && (second === undefined || under(second, 60));
    const [year = 0, month = 0, day = 0] = partsOf(timed ? cell.slice(0, cut) : cell) ?? [];
    return year >= 1990 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
  };
  const quiet = (cell: string) => !/\p{N}/u.test(cell) || ['0', '-0', '0.00', '0,00'].includes(cell) || wholeDate(cell);
  const HEADER = ['Date', 'Description', 'Account Number', 'Other', 'Balance'];
  const read = (lines: string[][], txLines: number[]) =>
    ({ lines, txLines, header: 0, dateColumn: 0, amountColumns: [9], descriptionColumns: [1], balanceColumn: 4, positional: false }) as unknown as CsvRead;

  const cells = ['', 'Rent', 'Cr', 'Closing balance', '-', '½', 'Ⅻ', '٥٠٠', '0', '-0', '0.00', '0,00', '000', '10', '5000', '-5000.00', '20261008', '20261308'];
  const around = [['', ''], ['', ' 14:30'], ['', 'T14:30:05'], ['', ' 24:00'], ['', ' 14:305'], ['', '14:30'], ['', ' 5000'], ['5000 ', '']];
  for (const day of ['9', '09', '29', '31', '40', '00', '5000', '９']) {
    for (const month of ['Oct', 'SEPT', 'Feb', '10', '02', '13', 'Desember']) {
      for (const year of ['2026', '50', '1989', '2101']) {
        for (const a of [' ', '-', '/', '.', '']) {
          for (const b of [' ', '-', '/', '.', '']) {
            for (const [before, after] of around) cells.push(`${before}${day}${a}${month}${b}${year}${after}`, `${before}${year}${a}${month}${b}${day}${after}`);
          }
        }
      }
    }
  }

  it('lists every cell with a digit that is not a zero or a whole date, in the date column and beside it', () => {
    const lines = [HEADER, ...cells.flatMap((cell) => [[cell, 'Closing balance', '', '', '1080.00'], ['', 'Closing balance', '', cell, '1080.00']])];
    const errors = lines.slice(1).map((_, i) => ({ row: i + 2 }));
    const listedRows = new Set(unreadLineErrors(errors, read(lines, [])).map((e) => e.row));
    const wrong = errors.filter((e, i) => listedRows.has(e.row) === quiet(cells[Math.floor(i / 2)]!));
    expect(wrong.slice(0, 8).map((e) => [lines[e.row - 1], listedRows.has(e.row) ? 'listed' : 'hidden'])).toEqual([]);
    expect(cells.filter(quiet).length).toBeGreaterThan(90);
    expect(cells.length - cells.filter(quiet).length).toBeGreaterThan(10000);
  });

  it('takes a repeated account cell for an account number only when it is one, masked or not', () => {
    const account = (cell: string) => [...cell].every((c) => `${DIGITS}*xX• -`.includes(c)) && cell.length >= 6 && cell[0] !== '-'
      && [...cell].filter((c) => DIGITS.includes(c)).length >= ([...cell].some((c) => '*xX•'.includes(c)) ? 4 : 6);
    const edges = ['', '*', '**', 'x', 'XXXX', '••', 'R', '-', '.', ',', ' '];
    const shapes = new Set<string>();
    for (const a of edges) {
      for (const digit of ['', '5', '50', '3456', '405512']) {
        for (const b of edges) for (const more of ['', '5', '50', '3456', '40']) shapes.add(`${a}${digit}${b}${more}`.trim());
      }
    }
    const wrong = [...shapes].filter((cell) => {
      const lines = [HEADER, ['', 'Closing balance', cell, '', '1080.00'], ['2026-10-08', 'Rent', cell, '', '990.00']];
      return (unreadLineErrors([{ row: 2 }], read(lines, [2])).length === 0) !== (quiet(cell) || account(cell));
    });
    expect(wrong.slice(0, 8)).toEqual([]);
    expect([...shapes].filter((c) => !quiet(c) && account(c)).length).toBeGreaterThan(50);
  });
});
