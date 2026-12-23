/** Which of a parser's errors a person should hear of. Pure. */
import type { CsvRead } from '../../types/bankParse.types';
import { balanceColumn, bare, labelOf, SHORT_FORWARD } from './bankStatementAmountCheck';

const namesBalance = (text: string) => SHORT_FORWARD.test(text) || labelOf(text) === 'opening' || labelOf(text) === 'closing';

const ZERO = /^[+-]?0(?:[.,]0{1,2})?$/;
const WHOLE_DATE = /^(?:\d{4}[/-]\d\d?[/-]\d\d?|\d\d?[/-]\d\d?[/-]\d{4}|\d{8})$/;

/**
 * The account number of a column whose header says "account": the cell every transaction line holds there. '' for any
 * other column, or where the lines differ. The parsers name no account column.
 */
function accountCells({ lines, txLines, header }: CsvRead): string[] {
  const first = lines[txLines[0] ?? -1] ?? [];
  return (lines[header] ?? []).map((name, c) => (
    /\baccount\b/i.test(name) && txLines.every((i) => lines[i]![c] === first[c]) ? first[c] ?? '' : ''));
}

/** A digit that may be money: not the account number of its column, not a complete date, not zero. */
const isFigure = (cell: string, account: string | undefined, read: CsvRead) => /\d/.test(cell) && cell !== account
  && !(WHOLE_DATE.test(cell) && read.date(cell) !== null) && !ZERO.test(bare(cell));

/**
 * A balance line, told strictly: the description is exactly a balance label, or is empty and the label is the only
 * filled cell besides the date and the balance; the amount is empty or zero; and no figure (isFigure) stands outside
 * the date and the balance. Anything else may be a transaction, so in doubt the answer is no.
 */
function isBalanceLine(fields: string[], read: CsvRead, accounts: string[]): boolean {
  const balance = balanceColumn(read);
  const beside = (f: string, c: number) => c !== balance && !(c === read.dateColumn && read.date(f) !== null);
  if (read.amountColumns.some((c) => bare(fields[c]) !== '' && !ZERO.test(bare(fields[c])))) return false;
  if (fields.some((f, c) => beside(f, c) && isFigure(f, accounts[c], read))) return false;
  const others = fields.filter(beside);
  const described = read.descriptionColumns.map((c) => fields[c] ?? '').filter((f) => f !== '').join(' ');
  if (described !== '') return namesBalance(described);
  const filled = others.filter((f) => bare(f) !== '');
  return filled.length === 1 && namesBalance(filled[0]!);
}

/**
 * The errors without those on a balance line: a parser finds no transaction on one because there is none. For what is
 * reported only: what is stored is decided on every error.
 */
export function unreadLineErrors<E extends { row: number }>(errors: E[], read?: CsvRead): E[] {
  if (!read) return errors;
  const accounts = accountCells(read);
  return errors.filter((error) => !isBalanceLine(read.lines[error.row - 1] ?? [], read, accounts));
}
