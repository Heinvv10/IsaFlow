/** Which of a parser's errors a person should hear of. Pure. */
import type { CsvRead } from '../../types/bankParse.types';
import { bare, labelOf, SHORT_FORWARD } from './bankStatementAmountCheck';

const namesBalance = (text: string) => SHORT_FORWARD.test(text) || labelOf(text) === 'opening' || labelOf(text) === 'closing';

/**
 * A balance line with no amount: the label is the description, or the line's only words, AND no amount stands beside
 * it. Anything else may be a transaction, so in doubt the answer is no.
 */
function isBalanceLine(fields: string[], { amountColumns, descriptionColumns, dateColumn }: CsvRead): boolean {
  if (amountColumns.some((c) => bare(fields[c]) !== '')) return false;
  // A line too short to have the amount cell may have moved a figure into another one.
  if (fields.length <= Math.max(...amountColumns) && fields.some((f, c) => c !== dateColumn && /\d/.test(f))) return false;
  const words = fields.filter((f) => /\p{L}/u.test(f));
  const described = descriptionColumns.map((c) => fields[c] ?? '').filter((f) => f !== '').join(' ');
  return namesBalance(described) || (words.length === 1 && namesBalance(words[0]!));
}

/**
 * The errors without those on a balance line: a parser finds no transaction on one because there is none. For what is
 * reported only: what is stored is decided on every error.
 */
export const unreadLineErrors = <E extends { row: number }>(errors: E[], read?: CsvRead): E[] =>
  errors.filter((error) => !read || !isBalanceLine(read.lines[error.row - 1] ?? [], read));
