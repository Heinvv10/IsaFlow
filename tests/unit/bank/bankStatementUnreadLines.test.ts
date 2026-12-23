import { describe, expect, it } from 'vitest';
import { unreadLineErrors } from '@/modules/accounting/services/bank/bankStatementUnreadLines';
import type { CsvRead } from '@/modules/accounting/types/bankParse.types';

/** Is an error on this line reported? Columns: date, then as each case says. */
const listed = (line: string, amountColumns = [3], descriptionColumns = [1]) => unreadLineErrors(
  [{ row: 1 }], { lines: [line.split(',')], dateColumn: 0, amountColumns, descriptionColumns } as CsvRead).length === 1;

describe('unreadLineErrors', () => {
  it.each([
    ['2026-11-01,Opening balance,,', [3]],
    ['2026-11-04,b/f,,', [3]],
    ['2026-11-01,Opening balance,Statement 12,,1000.00', [3]],
    [',,Closing balance,,970.00', [3]],
    ['Opening balance,,,,1000.00', [3]],
    [',Closing balance', [3]],
    [',Closing balance,,,970.00', [2, 3]],
  ])('keeps quiet about the balance line %s', (line, amounts) => expect(listed(line, amounts)).toBe(false));
  it.each([
    ['the label is not the description', ',Pay Supplier,Closing balance,', [3]],
    ['the label stands beside other words and no description', '3 Desember 2026,,Closing balance,', [3]],
    ['there is an amount', ',Closing balance,,-5000.00', [3]],
    ['there is a debit', ',Closing balance,5.00,,', [2, 3]],
    ['there is a credit', ',Closing balance,,5.00,', [2, 3]],
    ['a short line holds a figure and no amount cell', ',Closing balance,-5000.00', [3]],
    ['there is no label', ',Stray words,,', [3]],
  ])('lists the line when %s', (_why, line, amounts) => expect(listed(line, amounts)).toBe(true));
  it('takes all the description columns together', () => {
    expect(listed(',Pay Supplier,Closing balance,', [3], [1, 2])).toBe(true);
    expect(listed(',,Closing balance,', [3], [1, 2])).toBe(false);
  });
  it('lists every error of a file that is not CSV', () => expect(unreadLineErrors([{ row: 1 }])).toHaveLength(1));
});
