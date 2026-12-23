/** Which of a parser's errors a person should hear of. Pure. */
import type { CsvRead } from '../../types/bankParse.types';
import { balanceColumn, bare, labelOf, SHORT_FORWARD } from './bankStatementAmountCheck';

const namesBalance = (text: string) => SHORT_FORWARD.test(text) || labelOf(text) === 'opening' || labelOf(text) === 'closing';

/**
 * A balance line, told strictly: the description is exactly a balance label, or is empty and the label is the only
 * filled cell besides the date and the balance; the amount is empty; and no figure stands outside the date and the
 * balance. Anything else may be a transaction, so in doubt the answer is no.
 */
function isBalanceLine(fields: string[], read: CsvRead): boolean {
  const balance = balanceColumn(read);
  const others = fields.filter((f, c) => c !== balance && !(c === read.dateColumn && read.date(f) !== null));
  if (others.some((f) => /\d/.test(f)) || read.amountColumns.some((c) => bare(fields[c]) !== '')) return false;
  const described = read.descriptionColumns.map((c) => fields[c] ?? '').filter((f) => f !== '').join(' ');
  if (described !== '') return namesBalance(described);
  const filled = others.filter((f) => bare(f) !== '');
  return filled.length === 1 && namesBalance(filled[0]!);
}

/**
 * The errors without those on a balance line: a parser finds no transaction on one because there is none. For what is
 * reported only: what is stored is decided on every error.
 */
export const unreadLineErrors = <E extends { row: number }>(errors: E[], read?: CsvRead): E[] =>
  errors.filter((error) => !read || !isBalanceLine(read.lines[error.row - 1] ?? [], read));
