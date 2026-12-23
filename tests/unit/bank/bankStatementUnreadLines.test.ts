import { describe, expect, it } from 'vitest';
import { unreadLineErrors } from '@/modules/accounting/services/bank/bankStatementUnreadLines';
import { parseGenericStatement } from '@/modules/accounting/utils/bankCsvParserGeneric';

const PLAIN = 'Date,Description,Amount';
const WITH_BALANCE = 'Date,Description,Amount,Balance';
const REF = 'Date,Description,Reference,Amount';
const REF_BALANCE = 'Date,Description,Reference,Amount,Balance';

/** Is this line, the only one under its header, reported? */
const listed = (header: string, line: string) => {
  const read = parseGenericStatement(`${header}\n${line}`);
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
    ['an amount without a digit', PLAIN, ',Closing balance,abc'],
    ['no label', PLAIN, ',Stray words,'],
  ])('lists the line with %s', (_why, header, line) => expect(listed(header, line)).toBe(true));
  it('lists every error of a file that is not CSV', () => expect(unreadLineErrors([{ row: 1 }])).toHaveLength(1));
});
