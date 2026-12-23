import { describe, expect, it } from 'vitest';
import { unreadLineErrors } from '@/modules/accounting/services/bank/bankStatementUnreadLines';
import { parseABSAStatement } from '@/modules/accounting/utils/bankCsvParserAbsa';
import { parseGenericStatement } from '@/modules/accounting/utils/bankCsvParserGeneric';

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
  it('lists every error of a file that is not CSV', () => expect(unreadLineErrors([{ row: 1 }])).toHaveLength(1));
});
